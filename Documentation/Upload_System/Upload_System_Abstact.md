# Podcast Clipper — Upload System Overview

> A map of the complete upload system: which files participate, what each layer owns, and how a video moves from the browser to cloud storage. Detailed function explanations are in `Upload_System_File_by_File.md`. Test explanations are in `Upload_System_Tests.md`.

## 1. The idea in one minute

Podcast Clipper uses **resumable multipart uploads** for large podcast videos. The browser does not send the entire video through the Node.js server. The server creates an upload session in Cloudflare R2 and returns short-lived presigned URLs. The browser splits the file into parts and uploads those parts directly to R2.

PostgreSQL stores the session, ownership, quota reservation, and a SHA-256 hash for each announced part. R2 is the source of truth for which parts have actually arrived. When a user refreshes the page or loses connection, the browser asks the server for the current checkpoint and sends only missing or changed parts.

After the parts arrive, the server checks them and asks R2 to assemble the final object. **Completed is not the same as verified.** In the default read-back mode, a background worker reads the stored object back, compares every part against its saved hash, and calculates the real whole-file SHA-256. A mismatch causes the stored object to be deleted and the upload to be marked failed.

The system also reserves quotas before creating storage sessions, recovers work after crashes, expires idle uploads, and protects the original video until downstream processing has succeeded and its output files have been checked.

## 2. The complete pipeline

~~~
User selects a video
        |
        v
VideoUploader.jsx
  File checks + UI state
        |
        v
ChunkedUploader.js
  Fingerprint -> Initiate -> Resume checkpoint
        |
        +---- Sign part hashes ----> Node / Express API
        |                                |
        |                                v
        |                         uploadService.js
        |                                |
        |                         uploadRepository.js
        |                                |
        |                           PostgreSQL
        |                                |
        |                         storageService.js
        |                                |
        v                                v
  PUT parts using signed URLs ------> Cloudflare R2
        |
        v
  Complete request
        |
        v
  Server checks parts -> R2 assembles final object
        |
        v
  Integrity verification (read-back by default)
        |
        +---- Verified source -> downstream processing allowed
        |
        v
  Verify generated outputs -> delete original source safely
~~~

### Stage 1 — Select and validate

`frontend/src/components/VideoUploader.jsx` accepts supported video extensions, checks the MIME type when available, and rejects empty files. This is a quick frontend check; the backend validates the request again.

### Stage 2 — Identify the file

`frontend/src/upload/fingerprint.js` creates a content-based fingerprint. For large files it samples the first MiB, last MiB, and 32 middle windows instead of reading the entire video. This makes session lookup fast. It is an identity hint, not proof of every byte.

### Stage 3 — Initiate or resume

The browser sends filename, size, content type, and fingerprint to `POST /api/uploads`. The backend validates the metadata, calculates part sizes, and asks the repository to reserve a session and quota atomically. It then creates the multipart upload in R2.

If the same user already has the same file in progress, the existing session is returned. If the same file has already completed and its source still exists, the existing completed record is returned.

### Stage 4 — Verify the resume checkpoint

The backend asks R2 which parts it actually stores. The browser receives the completed part numbers and saved hashes. Before skipping any part, the browser hashes that part of the currently selected file and compares it with the saved hash. If the bytes differ or the hash is missing, that part is sent again.

This is important because the quick fingerprint samples the file and could miss an edit in an unsampled area.

### Stage 5 — Sign and upload parts

The browser hashes pending parts and sends batches to `POST /api/uploads/:id/parts/sign`. The server records the hashes and creates short-lived presigned PUT URLs. Each URL is signed for the exact expected byte length. In optional strict mode, the SHA-256 is also signed.

`frontend/src/upload/putPart.js` sends each Blob directly to R2 using XMLHttpRequest. It reports progress, detects a stalled connection, and supports abort. `ChunkedUploader.js` runs a limited number of workers in parallel and retries transient network failures.

### Stage 6 — Complete the upload

The browser calls `POST /api/uploads/:id/complete`. The server obtains an exclusive completion claim, lists the real parts in R2, checks sizes and hashes, and refuses to assemble if any part is missing, damaged, oversized, or unannounced. It then asks R2 to assemble the object and checks the final object size.

### Stage 7 — Prove integrity

By default, integrity starts as `pending`. `src/services/integrityService.js` reads the final object back in byte ranges, hashes each part, and compares it with the manifest. If every part matches, the upload becomes `verified` and the actual whole-file hash is stored in `fileSha256`.

The optional `storage-checksum` mode can mark a file verified during completion, but only when the actual storage provider has been tested and proven to enforce and report signed SHA-256 checksums. The server refuses to start in this mode without a recent matching storage-verification record.

### Stage 8 — Processing and source retention

The downstream processing pipeline must call the verification gate before using the source. The source-retention service checks that generated output objects exist and have the expected sizes. Only after processing succeeds and outputs are verified does it schedule the original object under `uploads/` for deletion. Generated objects under `outputs/` are kept.

## 3. Upload API endpoints

Every endpoint is mounted under `/api/uploads` and protected by authentication and the upload rate limiter.

| Method and path | Responsibility |
|---|---|
| `POST /api/uploads` | Start a session or return an existing session for the same user and fingerprint. |
| `GET /api/uploads` | List the current user's uploads. |
| `GET /api/uploads/:id` | Read one owned upload and refresh its checkpoint from R2. |
| `POST /api/uploads/:id/parts/sign` | Save part hashes and return signed PUT URLs. |
| `POST /api/uploads/:id/complete` | Verify stored parts and assemble the final object. |
| `POST /api/uploads/:id/abort` | Cancel an unfinished upload and free its multipart parts. |

The backend checks ownership on every upload ID. A user cannot read, sign, complete, or cancel another user's upload.

## 4. Main design decisions

### Direct-to-storage transfer

The browser sends video bytes directly to R2. Express handles small JSON requests, signing, database operations, and verification. A multi-gigabyte video does not have to pass through the application server.

### R2 is the live checkpoint

The database stores the session and part-hash manifest, but does not maintain a separate authoritative list of completed parts. The backend asks R2's ListParts API what is really stored. This prevents a database flag from claiming that bytes arrived when they did not.

### Safe resume and idempotency

The fingerprint lets the server find a previous session. Atomic database locks prevent duplicate sessions and quota races. The browser then re-hashes every previously stored part before trusting it. Re-sending the same part is safe because multipart storage replaces that part number rather than appending another copy.

### Exact byte-length signing

Each URL is bound to the exact expected part length. The server also checks the actual sizes returned by R2. This second layer matters because the application must not blindly trust a storage provider's enforcement.

### Integrity is separate from completion

A client-provided part hash is initially a claim. Read-back verification independently checks the stored bytes. The `partManifestDigest` is a digest of the ordered part-hash strings; it is **not** the SHA-256 of the video. `fileSha256` is the real hash of the complete stored file.

### Recovery and cleanup

Background maintenance:
- removes abandoned `initiating` reservations;
- recovers stale `completing` sessions;
- audits actual part sizes;
- expires idle multipart sessions;
- verifies completed objects;
- retries safe source deletion.

A separate R2 lifecycle policy aborts incomplete multipart uploads and provides an expiry safety net for `uploads/`. It must never expire `outputs/`.

## 5. Files at a glance

Paths are relative to the repository root.

### Frontend

| File | Responsibility |
|---|---|
| `frontend/src/components/VideoUploader.jsx` | File selection, validation, drag-and-drop, progress, status, pause/resume/cancel. |
| `frontend/src/components/VideoUploader.css` | Uploader and upload-list styling. |
| `frontend/src/api/uploadApi.js` | Wrapper for the upload HTTP endpoints. |
| `frontend/src/api/httpClient.js` | Shared cookie-based HTTP client and API errors. |
| `frontend/src/upload/ChunkedUploader.js` | Main browser upload state machine, worker pool, resume, retries, completion, and integrity polling. |
| `frontend/src/upload/fingerprint.js` | Fast content-based file identity. |
| `frontend/src/upload/sha256.js` | Browser SHA-256 and pure-JavaScript fallback. |
| `frontend/src/upload/putPart.js` | One-part XHR PUT with progress, stall detection, and abort. |
| `frontend/src/utils/format.js` | Human-readable byte formatting. |
| `frontend/src/pages/DashboardPage.jsx` | Upload list, integrity labels, and uploader integration. |

### Backend HTTP and shared infrastructure

| File | Responsibility |
|---|---|
| `src/app.js` | Mounts upload routes and common Express middleware. |
| `src/routes/uploadRoutes.js` | Declares upload endpoints and attaches authentication, rate limiting, and validation. |
| `src/controllers/uploadController.js` | Converts HTTP requests into service calls and JSON responses. |
| `src/validators/uploadValidators.js` | Validates file metadata and part-signing requests. |
| `src/middleware/authenticate.js` | Protects upload routes using the signed-in user's session. |
| `src/middleware/validate.js` | Runs Zod validation and normalizes request bodies. |
| `src/middleware/rateLimiters.js` | Provides the upload API rate limiter. |
| `src/middleware/errorHandler.js` | Formats application and unexpected errors. |
| `src/config/env.js` | Validates storage, upload, quota, integrity, and retention settings. |
| `src/config/db.js` | PostgreSQL pool and transaction helper. |

### Backend upload, storage, integrity, and retention

| File | Responsibility |
|---|---|
| `src/services/uploadService.js` | Main upload business logic: initiate, resume, sign, inspect, complete, abort, and recover. |
| `src/repositories/uploadRepository.js` | SQL for sessions, quotas, part hashes, state transitions, verification, and retention. |
| `src/services/storageService.js` | AWS S3 SDK wrapper used with Cloudflare R2. |
| `src/utils/uploadMath.js` | Multipart size/count calculations. |
| `src/utils/storageLayout.js` | Source/output prefixes and lifecycle rule builder. |
| `src/services/integrityService.js` | Read-back verification, whole-file hash, and processing gate. |
| `src/services/sourceRetentionService.js` | Output checks and safe source deletion. |
| `src/services/uploadMaintenance.js` | Runs background cleanup and recovery steps. |
| `src/server.js` | Startup integrity gate, housekeeping schedule, and graceful shutdown. |
| `scripts/check-storage.js` | Tests the configured bucket's CORS, signed length, expiry, and checksum behavior. |
| `scripts/configure-lifecycle.js` | Installs the R2 lifecycle safety net. |
| `scripts/migrate.js` | Applies SQL migrations. |
| `migrations/003_create_uploads.sql` | Initial upload session table and indexes. |
| `migrations/004_upload_hardening.sql` | Reservations, part hashes, quotas, and retention fields. |
| `migrations/005_integrity_verification.sql` | Integrity states, real file hash, processing gate, and storage checks. |
| `.env.example` | Environment variable reference. |
| `package.json` | Backend scripts and dependencies. |

### Upload tests

| File | Responsibility |
|---|---|
| `tests/uploads.test.js` | Backend API, access, idempotency, signing, completion, resume, abort, and isolation. |
| `tests/uploadLimits.test.js` | Exact signed lengths and second-layer byte audit. |
| `tests/uploadMath.test.js` | Part-size arithmetic and boundaries. |
| `tests/uploadQuotas.test.js` | Atomic user and service quotas. |
| `tests/uploadRecovery.test.js` | Stuck completion recovery and maintenance orchestration. |
| `tests/uploadIntegrity.test.js` | Read-back proof, corruption, and processing gate. |
| `tests/uploadIntegrityStrict.test.js` | Strict storage-checksum mode. |
| `tests/storageCheck.test.js` | Bucket self-check and lifecycle rules. |
| `tests/sourceRetention.test.js` | Safe source deletion and retry behavior. |
| `tests/r2.live.test.js` | Opt-in tests against real R2 or FakeS3. |
| `tests/helpers/uploadHarness.js` | Shared backend upload test setup and helpers. |
| `tests/helpers/fakeS3.js` | In-memory S3-compatible test server. |
| `frontend/src/test/ChunkedUploader.test.js` | Browser upload engine, resume, retry, fingerprint, and integrity behavior. |
| `frontend/src/test/putPart.test.js` | Single-part XHR transport behavior. |
| `frontend/src/test/VideoUploader.test.jsx` | Uploader UI and dashboard upload list. |

## 6. Upload and integrity states

| State | Meaning |
|---|---|
| `initiating` | Quota/session reserved; R2 multipart session is not yet fully created. |
| `uploading` | Session accepts parts. |
| `completing` | One request owns finalization. |
| `completed` | Final object exists; integrity may still be pending. |
| `aborted` | User cancelled or the session was stopped for a safety violation. |
| `expired` | Session became stale, disappeared from storage, or failed verification. |

Integrity is a separate state:
- `pending` — waiting for independent proof.
- `verifying` — a background worker is checking the object.
- `verified` — stored bytes match the manifest.
- `failed` — stored bytes mismatch or the object is missing.
- `unverifiable` — the system lacks a complete manifest, often for an older upload.

Processing state and source-retention state are also separate. They describe whether downstream work has started/succeeded and whether the source is retained or being deleted.

## 7. Configuration and operational checks

Important current defaults from `src/config/env.js`:

| Setting | Default / meaning |
|---|---|
| `UPLOAD_PART_SIZE_MB` | 8 MiB preferred production part size. |
| `UPLOAD_MAX_BYTES` | 10 GiB maximum file size. |
| `UPLOAD_MAX_ACTIVE_PER_USER` | 3 active sessions per user. |
| `UPLOAD_URL_TTL_SECONDS` | 900 seconds for presigned URLs. |
| `UPLOAD_SESSION_TTL_HOURS` | 48 hours idle session lifetime. |
| `UPLOAD_USER_QUOTA_BYTES` | 50 GiB per user, including active and retained sources. |
| `UPLOAD_GLOBAL_QUOTA_BYTES` | 1 TiB across the service. |
| `UPLOAD_INTEGRITY_MODE` | `read-back` by default; optional `storage-checksum`. |
| `UPLOAD_SWEEP_INTERVAL_SECONDS` | 300 seconds between maintenance passes. |
| `SOURCE_SAFETY_EXPIRY_DAYS` | 30-day lifecycle safety net for `uploads/`. |
| `UPLOAD_ABORT_INCOMPLETE_DAYS` | 2 days before storage aborts abandoned multipart uploads. |

Before public use, run `npm run check:storage` against the actual bucket and frontend origin. The required checks must pass, especially signed content-length enforcement. Configure bucket CORS to allow PUT from the exact frontend origin.

The checksum probes are informational in default read-back mode. Strict mode requires checksum enforcement and reporting to pass and be recorded for the same account, bucket, and endpoint. Install lifecycle rules with `npm run storage:lifecycle`. The expiry period must be longer than the longest possible processing job.

## 8. Important boundaries

- The fingerprint samples the file; it is not a full-file hash. Resume safety comes from re-hashing every stored part.
- The part manifest begins as a client claim. Default read-back mode independently checks the stored bytes.
- A completed upload may still be pending or verifying. The UI must not call it verified until the integrity state says so.
- Older uploads without a full manifest become unverifiable. They are kept, not silently trusted.
- Strict checksum mode must not be enabled unless the actual bucket has a recent successful self-check.
- The live R2 test suite creates and deletes objects. Use a dedicated test bucket.
- Do not delete a source merely because multipart completion succeeded. Source deletion belongs to the verified downstream-processing flow.

For function-by-function explanations, read **[Upload_System_File_by_File.md](Upload_System_File_by_File.md)**. For the test analysis, read **[Upload_System_Tests.md](Upload_System_Tests.md)**.
