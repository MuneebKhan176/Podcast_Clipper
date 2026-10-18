# Upload hardening release — what changed and how to apply it


Copy `backend/` and `frontend/` over your project (same relative paths; every file here is a complete file).
Then, in this order:

```bash
cd backend
npm install                  # no new packages, safe to run
npm run migrate              # applies 004_upload_hardening.sql (existing users/uploads are kept)
npm run check:storage        # verifies CORS + the P0 size enforcement against YOUR real bucket (read below)
npm run storage:lifecycle    # optional: installs the lifecycle safety net (needs a token allowed to edit bucket settings)
cd ../frontend && npm install
```

## 0. Your screenshot: why uploads kept "retrying"
The browser console showed `blocked by CORS policy ... No 'Access-Control-Allow-Origin' header`. The bucket has no
CORS rule for `http://localhost:5173`, so the browser blocks every part and the old uploader mistook that for a network
drop. Fix it in Cloudflare (R2 > bucket > Settings > CORS policy):

```json
[{ "AllowedOrigins": ["http://localhost:5173"], "AllowedMethods": ["PUT", "GET", "HEAD"],
   "AllowedHeaders": ["*"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600 }]
```
`npm run check:storage` tells you whether it worked. The uploader now also reports this case itself within seconds.

## 1. Retry policy (frontend)
* A lost connection is **never** given up on by counting attempts. It waits (backoff capped at 15 s, woken instantly by
  the browser's `online` event) and carries on, for as long as it takes. Progress is kept; the UI says "Connection lost.
  Reconnecting automatically".
* Only these end a run: a SETUP problem (nothing has ever worked + storage host reachable + request never started =
  CORS-style; fails in ~4 tries with the cause), a permanent rejection (4xx), persistent 403s (bad token permissions),
  or 6 h of continuous outage with zero progress (then **Resume** continues from the checkpoint).

## 2. Fix-list items
| Item | What was done |
|---|---|
| **P0 part-size limits** | Every presigned URL now signs the part's exact `Content-Length` (`SignedHeaders = content-length;host`). A URL for an 8 MiB part cannot store 5 GB. The code refuses to create a URL without a length. Layers behind it: exact-size verification at completion, final-size HEAD check, background byte audit that aborts any session holding an oversized part, optional signed SHA-256. |
| **P0 hard byte quotas** | Per session (exact declared size), per user (`UPLOAD_USER_QUOTA_BYTES`, default 50 GiB) and service-wide (`UPLOAD_GLOBAL_QUOTA_BYTES`, default 1 TiB), counting in-flight AND retained bytes. |
| **P1 stuck `completing`** | `recoverStuckCompleting` asks storage first: final object present+right size -> recorded; wrong size -> deleted and expired; parts still held -> handed back (or expired past the idle limit); nothing -> expired. Atomic takeover, so a sweeper and a live client can't both act. |
| **P1 source retention** | `sourceRetentionService` (for your future pipeline): `setProcessingState`, `recordProcessingSuccess(id, outputs)` (verifies outputs exist in storage first), `deleteProcessedSources()` (retries with exponential backoff, verifies the object is gone, records `source_deleted_at`). The database CHECK constraint forbids deleting a source whose job isn't `succeeded` with verified outputs. Lifecycle net only targets `uploads/`, never `outputs/`. |
| **P1 atomic quotas** | Slots and bytes are reserved in one transaction under advisory locks *before* anything is created in storage; 12 parallel starts yield exactly 3 sessions. Reservation released if storage fails; abandoned reservations are reaped. |
| **P1 upload identity** | Fingerprint is now content-based (SHA-256 of size + head + tail + 32 middle windows; reads 4 MiB). On resume every stored part is re-hashed and compared with the SHA-256 the server recorded; mismatches are re-sent, so a different video can't inherit a checkpoint. The file's `contentDigest` is stored on completion. |
| **P2 real failure/abuse tests** | `tests/uploadLimits`, `uploadQuotas`, `uploadRecovery`, `sourceRetention`, `storageCheck`, plus `tests/r2.live.test.js` (see below). |

## 3. Pipeline hook (later phases)
```js
const retention = require('./services/sourceRetentionService');
await retention.setProcessingState(uploadId, 'processing');           // or 'queued' / 'failed': source is kept
await retention.recordProcessingSuccess(uploadId, [{ key: 'outputs/<uploadId>/clip1.mp4', sizeBytes }]);
// the background sweep (every UPLOAD_SWEEP_INTERVAL_SECONDS) deletes the source, retrying failures
```
Outputs must live under `outputs/`. The lifecycle safety net expires `uploads/` after `SOURCE_SAFETY_EXPIRY_DAYS`
(default 30): keep it longer than your longest job.

## 4. New / changed config (all optional)
`UPLOAD_PART_SIZE_MB` (default now **8**: smaller parts waste less on a bad connection), `UPLOAD_USER_QUOTA_BYTES`,
`UPLOAD_GLOBAL_QUOTA_BYTES`, `UPLOAD_SWEEP_INTERVAL_SECONDS`, `UPLOAD_BYTE_CHECK_INTERVAL_SECONDS`,
`UPLOAD_INITIATING_STALE_SECONDS`, `UPLOAD_SIGN_PART_CHECKSUM` (leave `false` until `check:storage` says storage verifies it),
`SOURCE_DELETE_BATCH`, `SOURCE_DELETE_MAX_BACKOFF_SECONDS`, `SOURCE_SAFETY_EXPIRY_DAYS`, `UPLOAD_ABORT_INCOMPLETE_DAYS`.

## 5. API change
`POST /api/uploads/:id/parts/sign` now takes `{ "parts": [{ "partNumber": 1, "sha256": "<64 hex>" }] }` (was `partNumbers`).
Responses from initiate/get now include `partHashes`; completed uploads include `contentDigest` and `sourceDeleted`.
(The frontend files in this package already use the new shape.)

## 6. Tests
```bash
cd backend  && TEST_DATABASE_URL=postgres://user:pass@localhost:5432/podcast_clipper_test npm test     # 145 tests
cd frontend && npm test                                                                                 # 100 tests

# the same abuse/failure cases against YOUR REAL bucket (use a dedicated TEST bucket; it creates and deletes objects):
R2_LIVE_TEST=1 TEST_DATABASE_URL=postgres://.../podcast_clipper_test npm run test:r2
```

## 7. What is NOT proven yet (read before accepting public uploads)
* **Real R2 behavior.** All tests ran against an in-memory S3 that verifies real SigV4 signatures. Whether *R2* enforces
  the signed `Content-Length`, expiry and (optionally) the signed SHA-256 is verified only by `npm run check:storage` and
  `npm run test:r2` on your bucket. **If `check:storage` reports the oversize check as FAIL, do not go public**: put a
  validating upload gateway in front of storage (the byte audit would then be your only guard, with a delay of up to
  `UPLOAD_BYTE_CHECK_INTERVAL_SECONDS`).
* Part hashes are **client-attested** unless `UPLOAD_SIGN_PART_CHECKSUM=true` and R2 enforces it. They reliably detect a
  changed/different file on resume, but a malicious client can lie about its own hashes (it only affects its own upload).
* A crash between creating the multipart upload in R2 and saving its id leaves an orphan; the lifecycle rule cleans it.
* Real-browser behavior (XHR, CORS preflight) is still untested here; do one manual upload after the CORS fix.
