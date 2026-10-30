# Podcast Clipper — Upload System, File by File

This guide explains what each file in the upload pipeline does, its important functions, and how it connects to the other layers. Test explanations are kept in `Upload_System_Tests.md`. Paths are relative to the repository root.

## 1. Frontend upload experience

### `frontend/src/components/VideoUploader.jsx`

The React component users interact with.

- **`checkFile(file)`** checks the extension against the supported video list, checks the MIME type when the browser provides one, and rejects empty files. This is an early user-experience check; backend validation remains authoritative.
- **`begin(chosen)`** creates a `ChunkedUploader`, connects its `onChange` callback to React state, stores the selected file, and starts the upload. It checks that the uploader is still the current instance so an old run cannot overwrite a newer UI.
- **`handleFiles(files)`** selects the first file, ignores new selections while busy, and starts only a file that passes validation.
- **`reset()`** clears the current upload display so another file can be selected.
- A `beforeunload` listener warns users before closing the tab while network work is active. On component unmount, the uploader is paused.
- The UI displays the filename, transferred/total bytes, percentage, retry notices, verification status, and public link when available. Pause, Resume, Cancel, and Upload another video call the engine methods.
- `onCompleted` runs only when the uploader reaches the completed state.

The component does not split files or create signed URLs. That belongs to `ChunkedUploader.js`.

### `frontend/src/components/VideoUploader.css`

Styles the drop area, drag-over state, file details, progress bar, status/notices, action buttons, and dashboard upload-list rows. It contains no upload business logic.

### `frontend/src/api/uploadApi.js`

A thin wrapper around the upload endpoints:

- **`initiate({ filename, size, contentType, fingerprint }, signal)`** sends `POST /api/uploads`.
- **`getUpload(id, signal)`** reads one upload and its live checkpoint.
- **`signParts(id, parts, signal)`** sends part numbers and SHA-256 hashes for URL signing.
- **`complete(id, signal)`** asks the backend to finalize. A 409 may mean missing parts or another finalizer is working.
- **`abort(id)`** asks the server to discard an unfinished multipart upload.
- **`list(signal)`** returns the current user's uploads.

It does not hash files, retry requests, or PUT video bytes.

### `frontend/src/api/httpClient.js`

Shared frontend infrastructure used by authentication and uploads.

- **`ApiError`** stores HTTP status and backend response data. The upload engine reads the status and `data.reason` to decide whether to retry or show a policy error.
- **`setUnauthorizedHandler(handler)`** lets the authentication context react to a protected request returning 401.
- **`request(path, options)`** sends JSON with `credentials: 'include'`, so the browser sends the HttpOnly session cookie without exposing it to JavaScript. It parses the common `{ success, message, data }` response and throws `ApiError` for network/HTTP failures.
- Aborted requests remain abort errors rather than being converted into normal network failures.

### `frontend/src/pages/DashboardPage.jsx`

Connects the uploader to the signed-in dashboard.

- **`loadUploads(signal)`** calls `uploadApi.list`, stores the list, and shows a soft error if loading fails.
- An effect loads uploads on mount and aborts the list request on unmount.
- It renders `VideoUploader` and refreshes the list after a successful upload.
- It labels verified uploads as Uploaded, pending/verifying uploads as Verifying, and legacy unverifiable uploads as Uploaded (not verified). An unverified file must not be presented as verified.
- Account details and logout are dashboard responsibilities, not upload-engine logic.

### `frontend/src/utils/format.js`

**`formatBytes(bytes)`** converts byte counts into readable B/KB/MB/GB/TB strings. Invalid or negative values display as `0 B`.

## 2. Browser-side upload engine

### `frontend/src/upload/ChunkedUploader.js`

This is the main browser-side coordinator. It owns client state, progress, worker concurrency, retry behavior, and polling. The backend and R2 remain authoritative for the session and stored bytes.

#### States and helper errors

- **`UploadState`** defines `IDLE`, `PREPARING`, `UPLOADING`, `PAUSED`, `COMPLETING`, `VERIFYING`, `COMPLETED`, `ERROR`, and `CANCELLED`.
- **`ACTIVE`** identifies states where a second `start()` call must return the current promise rather than launch another upload.
- **`needsVerification(upload)`** returns true for integrity states `pending` and `verifying`. This stops the UI from reporting success before the server's verdict.
- **`UploadFailedError`** carries a readable message, fatal flag, and optional cause.
- **`StopSignal`** is an internal control-flow error used to unwind a run after pause/cancel. It is not shown as an upload failure.

#### Waiting and network detection

- **`wakeableSleep(ms, signal)`** waits for a retry delay but wakes early when the browser fires `online` or the run is aborted.
- **`defaultProbeStorage(origin)`** makes a no-CORS request to check whether the storage host is reachable. A successful opaque response means the host can be reached; it does not prove that a real PUT is allowed by CORS.
- **`defaultWaitForOnline(signal)`** waits for the browser's online event rather than repeatedly sending requests while the browser reports offline.
- **`isTransientStatus(status)`** classifies network failures, status 0, 408, 429, and 5xx as retryable at the part-transfer layer.

#### Constructor and state

The constructor accepts a File and optional injected dependencies: API, PUT transport, sleep, storage probe, online wait, hash functions, clock, random source, and state callback. Dependency injection lets tests simulate network conditions without a real network.

It initializes:
- default concurrency of 3 and URL signing batches of 6;
- retry and verification timing values;
- current session/result and progress flags;
- completed parts, in-flight bytes, cached URLs, signing promises, and per-run hashes;
- an abort controller and run identifier.

#### Public methods

- **`start()`** starts or resumes from the server checkpoint. If already active, it returns the same promise. If completed, it returns the current snapshot. A new run resets temporary URL/hash caches, creates an AbortController, and moves to PREPARING. The promise resolves to a snapshot for success, pause, cancel, or error.
- **`pause()`** aborts active preparation/upload work and moves to PAUSED. Parts already stored in R2 remain available.
- **`cancel()`** aborts local work, moves to CANCELLED, and best-effort calls the server abort endpoint. Server-side idle cleanup is the fallback if that request fails.
- **`snapshot()`** calculates uploaded bytes, total bytes, percentage, part counts, resumed bytes, notice, retry count, error, and upload result.
- **`_emit()` / `_setState(state)`** notify React through the onChange callback.

#### Main run: `_run(signal)`

1. Calculates the content fingerprint.
2. Calls `api.initiate` through the API retry wrapper.
3. If the server returns an already-completed upload, skips PUTs and waits for integrity if required.
4. Otherwise reads the server's completed-part list and hash manifest.
5. Calls `_verifyCheckpoint` before trusting any previous part.
6. Calculates safely resumable bytes and moves to UPLOADING.
7. Uploads missing parts using the worker pool.
8. Moves to COMPLETING and calls `_complete`.
9. If the server reports missing/damaged parts, removes them from the local completed set and sends them again. Finalization retries are bounded to three rounds.
10. After assembly, polls integrity if state is pending/verifying, then reaches COMPLETED.

#### Resume safety: `_verifyCheckpoint(recorded, signal)`

The fingerprint samples the file and can miss an edit in an unsampled area. Therefore, the client hashes **every part that the server claims is already stored**. A part is skipped only if its current bytes match the saved server hash. If the hash is absent or different, the part is removed from the local completed set and will be sent again.

This is why renaming the same content can still resume, while an edited file cannot silently reuse old bytes.

#### Hashing and worker pool

- **`_hashFor(partNumber)`** hashes the exact slice for a part and caches it for the current run.
- **`_uploadParts(pending, signal)`** creates a queue and starts up to the configured number of workers. A fatal error aborts sibling workers.
- **`_uploadPart(partNumber, signal)`** waits for online status, obtains a URL, sends the part, updates progress, and marks it complete only after PUT succeeds.
- HTTP 403 discards the cached URL and requests a fresh one. Persistent 403 responses are bounded and reported with a permissions/clock hint.
- Permanent non-transient 4xx errors stop the run. Network errors, stalls, timeouts, 408, 429, and 5xx use the backoff path.

#### Retry behavior

- **`_backOffAfterFailure(...)`** tracks the start of a continuous failure streak. It uses exponential backoff capped at the configured maximum, with jitter, and tells the user progress is saved.
- Network retries do not stop after a small fixed attempt count. The engine waits through long outages and only gives up after the configured continuous outage period with no successful progress.
- If the API has never answered after initial contact attempts, the engine reports that the server cannot be reached.
- If storage has never accepted a part, the request never sent bytes, and a separate probe says the host is reachable, the engine identifies a likely CORS/configuration problem.
- Once a part succeeds, the storage route is proven to work. Later failures are treated as network failures, not automatically blamed on CORS.
- **`_markAlive()`** clears the failure streak after successful progress or an API response.

#### URL management and completion

- **`_urlFor(partNumber, signal)`** reuses a URL only if it has more than 60 seconds remaining. Otherwise it requests a fresh one. It groups pending hashes into a signing batch and shares in-flight signing promises between workers.
- **`_complete(signal)`** retries if another request is finalizing (`409 in_progress`). If the server reports `409 incomplete`, it returns the missing part numbers to `_run`.
- **`_finishCompleted()`** moves to COMPLETED and clears the notice unless verification is still pending.
- **`_awaitIntegrity(upload, signal)`** moves to VERIFYING and polls GET upload with a gradually increasing delay. It waits for verified or unverifiable. Failed integrity or an expired upload becomes an error. If the client wait limit is reached, the server continues verification; the client stops waiting without claiming that the file is verified.
- **`_withRetry(fn, signal)`** retries transient API errors and the special `409 initiating` condition. Policy errors such as quota rejection are surfaced without retrying.

### `frontend/src/upload/fingerprint.js`

Creates a fast file identity.

- **`samplePlan(size)`** reads the whole file up to 4 MiB. For larger files it samples the first MiB, last MiB, and 32 evenly spaced 64 KiB middle windows.
- **`computeFingerprint(file, { hash })`** hashes a version marker, file size, and sampled bytes into a 64-character SHA-256 hex string.
- Sampling is efficient for large videos, but it is not a full-file integrity check. The per-part checkpoint verification is the stronger resume check.

### `frontend/src/upload/sha256.js`

Provides browser SHA-256.

- **`sha256HexOfBytes(bytes)`** is the pure JavaScript SHA-256 implementation.
- **`readBlob(blob)`** reads a Blob into an ArrayBuffer, using `blob.arrayBuffer()` or FileReader fallback.
- **`sha256Hex(data)`** prefers Web Crypto `crypto.subtle.digest`. If Web Crypto is unavailable, it uses the pure-JavaScript implementation.
- Both paths return lowercase hexadecimal output.

### `frontend/src/upload/putPart.js`

Sends one Blob to one presigned URL.

- **`PartUploadError`** records HTTP status, bytes sent before failure, and kind: network, stalled, timeout, or HTTP.
- **`putPart(url, blob, options)`** creates an XMLHttpRequest, opens PUT, and sends the Blob without extra headers. The URL signature already authorizes the request; unexpected headers could break it.
- XHR upload progress updates the UI.
- A stall timer resets whenever bytes move. It detects a silent connection, not a slow transfer that is still progressing.
- AbortSignal cancels the XHR and rejects with AbortError. The promise settles only once even if multiple XHR events fire.

## 3. Backend HTTP layer

### `src/app.js`

Builds the Express application and mounts `uploadRoutes` at `/api/uploads`. It configures credentialed CORS for the exact frontend origin, request guard, JSON parsing, cookie parsing, and common not-found/error handling.

### `src/routes/uploadRoutes.js`

Defines the upload API.

- **`router.param('id', ...)`** validates UUID format. Invalid IDs return 404 before reaching PostgreSQL.
- **`router.use(authenticate, uploadLimiter)`** protects every upload endpoint and limits request frequency.
- GET / lists uploads.
- POST / validates the initiate payload and creates/resumes a session.
- GET /:id reads an upload.
- POST /:id/parts/sign validates part hashes and returns URLs.
- POST /:id/complete finalizes.
- POST /:id/abort cancels.

Authentication and rate limiting are applied at router level, so every route inherits them.

### `src/controllers/uploadController.js`

Keeps HTTP response handling separate from business logic.

- **`initiate(req, res)`** calls the service using the trusted `req.user.id` and validated body. It returns 201 for a new session, 200 for an existing/resumed session, and includes a `resumed` flag.
- **`list(req, res)`** returns the caller's uploads.
- **`get(req, res)`** returns one owned upload.
- **`signParts(req, res)`** returns signed URLs and expiry details.
- **`complete(req, res)`** returns the finalized upload.
- **`abort(req, res)`** returns the cancelled upload.
- Every success uses `sendSuccess` for a consistent response structure.

### `src/validators/uploadValidators.js`

Uses Zod to validate upload JSON.

- **`EXTENSION_TO_MIME`** maps supported video extensions to MIME types.
- **`initiateSchema`** requires a trimmed filename, positive whole-number size within the configured maximum, 64-character lowercase hex fingerprint, supported extension, and acceptable video MIME type. It rejects control characters.
- If the browser sends a valid video MIME type, it is retained. Empty or generic octet-stream types are inferred from the extension.
- **`signPartsSchema`** requires 1–50 unique positive integer part numbers, each with a 64-character lowercase SHA-256.
- The validator cannot know the session's part count, so the service checks that numbers are within the actual range.

## 4. Backend upload business logic

### `src/services/uploadService.js`

The main backend coordinator. It controls session, database, and storage operations; video bytes do not pass through this service.

#### Naming and response shaping

- **`sanitizeFilename(name)`** removes directory components, normalizes characters, replaces unsafe characters, limits length, and falls back to `video`.
- **`buildObjectKey(userId, uploadId, filename)`** creates a source key under `uploads/<userId>/<uploadId>/...`.
- **`serialize(upload, live)`** creates the safe API object. It includes a public URL for retained completed sources, hashes when available, integrity state, end reason, and live checkpoint details when requested.
- **`viaStorage(fn)`** converts unexpected storage SDK errors into a clean 502 while preserving application errors and missing multipart-session handling.
- **`getOwnedOrThrow(userId, id)`** ensures the upload belongs to the requesting user.

#### Inspecting real storage

- **`inspectParts(upload, storedParts, manifest, options)`** compares R2's actual part list with the planned upload. Part numbers must be in range, sizes must match exactly, and any reported checksum must agree with the manifest. In strict mode, a part is accepted only when storage reports the matching SHA-256.
- **`terminateForViolation(upload, violations)`** aborts the multipart session, marks the row aborted with `part_size_violation`, and returns a conflict.
- **`liveState(upload)`** calls ListParts, loads the manifest, and returns the safe checkpoint. If storage has forgotten the session, it marks the database row expired.

#### Initiation and idempotency

- **`initiate(userId, data)`** calculates part size/count, generates an ID and object key, and asks the repository to reserve quota before creating anything in R2.
  - Rejected reservations become readable active-limit or quota errors.
  - A completed matching file is returned as-is.
  - An existing session is reconciled with live R2 state and returned for resume.
  - If R2 has forgotten the old session, the service tries one fresh session.
  - If creating the multipart upload fails, the reservation is deleted so quota is returned.
  - If the reservation was reaped while R2 was being contacted, the newly created multipart upload is aborted.
- **`settleInitiating(userId, upload)`** waits briefly for another request that is still creating the same session, avoiding duplicate creation.

#### Reading, listing, and signing

- **`getUpload(userId, id)`** checks ownership and refreshes the live R2 checkpoint for active uploads.
- **`listUploads(userId)`** returns the repository's recent records for the user.
- **`signParts(userId, id, parts)`** checks ownership and active status, validates part numbers, stores hashes, and presigns each PUT for the exact expected length. Strict mode also signs the SHA-256.

#### Completion

- **`complete(userId, id)`** is idempotent and obtains an exclusive completion claim. If another request is finalizing, it returns `in_progress`.
- **`partManifestDigestOf(upload, manifest)`** hashes the ordered part-hash strings. It is not the SHA-256 of the video.
- **`finalize(upload)`** lists parts, checks sizes and hashes, rejects missing/unannounced parts, requires reported checksums in strict mode, assembles with CompleteMultipartUpload, and checks final size with HeadObject.
- Default read-back mode returns integrity `pending`. Strict mode may return `verified` with method `storage-checksum` when storage has proved each part.
- **`recoverFinishedObject(upload)`** handles a lost completion response: if the final object exists at the expected size, bookkeeping can finish without assembling a second time.
- **`abort(userId, id)`** stops an unfinished upload and frees multipart parts. It refuses completed uploads. If storage abort fails, the database row is reopened so it remains retryable.

#### Maintenance functions

- **`expireStaleUploads()`** expires idle sessions and aborts their parts.
- **`reapStaleInitiating()`** deletes abandoned reservations whose creator died before storage creation.
- **`recoverStuckCompleting()`** checks whether a final object or multipart parts exist, then recovers, releases, or expires a stale finalization.
- **`enforceByteLimits()`** periodically checks actual part sizes and terminates oversized or out-of-range parts.
- A small internal sleep helper allows a second initiate request to wait for an in-progress reservation.

### `src/repositories/uploadRepository.js`

Owns SQL and database state transitions, not R2 calls.

- **`toUpload(row)`** maps database column names and numeric values into the JavaScript upload object, including integrity, processing, and retention metadata.
- **`reserveSession(r, limits)`** uses a transaction and advisory locks. It locks per-user initiation, checks completed/active duplicate fingerprints, then takes a service-wide lock before counting active slots and counted bytes. It inserts an `initiating` reservation only if limits allow it.
- **`activateReserved`** changes the row to `uploading` after R2 returns its multipart ID.
- **`deleteReservation` / `deleteStaleInitiating`** release failed or abandoned reservations.
- **`findOwned` / `findById` / `listByUser` / `touch`** retrieve records and update activity.
- **`upsertPartHashes` / `getPartHashes`** persist and load the part manifest.
- **`claimForCompletion` / `releaseClaim` / `markCompleted` / `endSession` / `reopenAborted`** implement state transitions.
- **`findStale` / `expireIfStale` / `findStuckCompleting` / `takeOverStaleCompleting`** support idle expiry and crash recovery.
- **`findForByteCheck` / `markBytesChecked`** support the periodic storage audit.
- **`claimForVerification` / `markVerified` / `markIntegrityFailed` / `markUnverifiable` / `scheduleVerificationRetry` / `recoverStuckVerifying`** implement integrity worker claims and results. SKIP LOCKED prevents concurrent workers from verifying the same row.
- **`setFileSha256`** stores a real whole-file hash after it has been checked.
- **`upsertStorageVerification` / `getStorageVerification`** store the bucket self-check keyed by account, bucket, and endpoint.
- **`setProcessingState` / `recordProcessingSuccess` / `claimDeletions` / `markSourceDeleted` / `scheduleDeleteRetry` / `recoverStuckDeleting`** support source retention.

### `src/services/storageService.js`

Wraps the AWS S3 SDK so the rest of the app does not need SDK-specific commands.

- **`createMultipartUpload`** starts a multipart upload in the configured bucket.
- **`presignUploadPart`** creates a time-limited URL for one part. A positive exact content length is mandatory and signed. Optional SHA-256 is converted to S3's base64 checksum format.
- **`listAllParts`** paginates ListParts, normalizes part number, size, ETag, and checksum, and sorts the result.
- **`completeMultipartUpload`** assembles the object from part numbers and ETags.
- **`abortMultipartUpload`** frees unfinished parts; an already-missing upload is harmless.
- **`headObject`** returns final object size and ETag, or null if missing.
- **`getObjectRange`** streams an exact byte range for integrity verification.
- **`deleteObject`** deletes an object.
- **`putLifecycleRules`** installs lifecycle rules.

The S3 client uses the configured R2 endpoint, region `auto`, path-style addressing, bounded retries, and request timeouts.

### `src/utils/uploadMath.js`

Pure multipart arithmetic.

- **`planParts(sizeBytes, preferredPartBytes)`** rejects invalid input, grows the part size as needed to stay within 10,000 parts, rounds larger sizes to whole MiB, and returns part size/count.
- **`partLength(partNumber, sizeBytes, partSizeBytes)`** returns the exact size of a one-based part. The last part may be shorter.
- Constants define MiB/GiB, 5 MiB minimum non-final part size, 5 GiB maximum part size, and 10,000 maximum parts.

Production currently prefers 8 MiB parts. Tests inject 10-byte parts to keep fixtures small.

### `src/utils/storageLayout.js`

Defines `SOURCE_PREFIX = 'uploads/'` and `OUTPUT_PREFIX = 'outputs/'`.

**`buildLifecycleRules(...)`** creates two enabled rules: abort incomplete multipart uploads and expire objects only under the source prefix. The expiry rule must never match generated outputs.

## 5. Integrity verification

### `src/services/integrityService.js`

Decides whether stored bytes are trustworthy enough for downstream processing.

- **`hasFullManifest(upload, manifest)`** checks that every part has a saved hash.
- **`hashStoredObject(upload, manifest)`** reads the completed object in exact part-sized ranges. It hashes each range and compares it with the manifest. The same bytes feed a whole-file SHA-256 hash.
- **`backoffSeconds(attempts)`** calculates capped retry delay for temporary storage failures.
- **`verifyCompletedUploads()`** recovers stale verification claims and claims a batch of completed pending uploads:
  - matching bytes -> verified, with method and actual file SHA-256;
  - mismatch -> delete the bad object and mark failed/expired;
  - missing object -> mark failed;
  - storage trouble -> schedule retry without deleting the object;
  - incomplete/legacy manifest -> mark unverifiable, keep the object, and do not trust it.
- **`computeFileSha256(uploadId)`** calculates and stores the real whole-file hash on demand. It refuses unavailable or mismatching sources.
- **`assertSourceVerified(uploadId)`** is the gate downstream consumers must pass.
- **`assertIntegrityModeAllowed()`** checks strict mode at server startup. It requires a recent self-check for the same storage account, bucket, and endpoint, proving both signed lengths and checksums.

Remember: `partManifestDigest` is a digest of part-hash strings; `fileSha256` is the hash of the actual file bytes.

## 6. Processing and source retention

### `src/services/sourceRetentionService.js`

The safe hand-off between upload and later podcast processing.

- **`setProcessingState(uploadId, state)`** accepts queued, processing, or failed. Queued/running work must first pass the integrity gate. Failed does not consume the source and is allowed without verification.
- **`recordProcessingSuccess(uploadId, outputs)`** requires a completed verified source and at least one output. It checks that every output exists and, if a size was supplied, matches that size. Outputs cannot live under uploads/ or point at the source itself. Only then is source deletion scheduled.
- **`backoffSeconds(attempts)`** calculates capped exponential deletion retry delay.
- **`deleteProcessedSources()`** requeues stale deletion claims, claims due rows, confirms the source key is under uploads/, deletes it, and verifies it is gone. Failures are recorded and retried.

### `src/services/uploadMaintenance.js`

Runs independent background steps in order:

1. `staleInitiating` — remove abandoned reservations.
2. `stuckCompleting` — recover sessions left during finalization.
3. `byteAudit` — inspect actual stored part sizes.
4. `idleSessions` — expire and abort idle multipart sessions.
5. `integrity` — verify completed source bytes.
6. `sourceDeletion` — delete sources only after verified outputs exist.

Each step has its own try/catch. One failure is reported but does not prevent later steps from running.

### `src/server.js`

- Calls `assertIntegrityModeAllowed()` before opening the HTTP listener. Strict mode refuses to start without a recent successful storage check.
- Starts housekeeping at the configured sweep interval and runs one pass immediately at startup.
- Also removes expired pending registrations (shared authentication cleanup).
- On SIGINT/SIGTERM, clears the timer, closes the HTTP server, closes the PostgreSQL pool, and exits.

### `src/config/env.js`

Loads and validates the upload settings:
- **Storage:** account ID, bucket, public URI, access key, secret, optional endpoint.
- **Upload:** preferred part size, max file size, active-session limit, URL lifetime, idle TTL, completion stale timeout, user/global byte quotas, stale reservation timeout, byte-audit interval, sweep interval.
- **Integrity:** read-back or storage-checksum mode, maximum verification age, batch size, stale claim timeout, retry cap.
- **Retention:** deletion batch, retry cap, stale deletion timeout, lifecycle expiry days, abandoned multipart expiry days.
- **Rate limits:** upload API request cap.

The overview document lists the current defaults; `.env.example` documents environment variables.

## 7. Storage self-check and lifecycle scripts

### `scripts/check-storage.js`

Tests the configured real bucket before public use.

- Creates a temporary multipart upload under `uploads/_healthcheck/`.
- Checks credentials, bucket access, and browser CORS preflight for the configured frontend origin.
- Proves a URL signed for a small body rejects an oversized body.
- Confirms a correctly sized PUT and repeat PUT work.
- Confirms ListParts reports the part and its exact size.
- Confirms expired URLs are refused.
- Probes optional SHA-256 enforcement and reporting. These probes are informational in default read-back mode but required for strict mode.
- Aborts the temporary upload in a finally block.
- **`recordVerification(results, origin)`** stores the results for the exact account, bucket, and endpoint. Strict mode checks this record at startup.

Required check failures produce a non-zero script exit. The script does not automatically fix bucket CORS.

### `scripts/configure-lifecycle.js`

**`applyLifecycle()`** builds the configured rules and sends them to storage. It needs permission to edit bucket settings. The lifecycle policy is a safety net: it aborts abandoned multipart sessions and expires forgotten objects only under uploads/. Its expiry period must exceed the longest processing job.

### `scripts/migrate.js`

Applies SQL migrations in order. The upload schema is introduced and hardened by migrations 003, 004, and 005.

## 8. Database migrations

### `migrations/003_create_uploads.sql`

Creates the initial upload session table: user ownership, fingerprint, filename/type, size, part size/count, object key, storage upload ID, status, ETag, and timestamps. It adds a unique object-key constraint, indexes for user history and stale sessions, a trigger for updated_at, and a partial unique index preventing duplicate active sessions for one user/fingerprint.

### `migrations/004_upload_hardening.sql`

Adds the `initiating` reservation state so quota can be reserved before storage creation. Adds end reason and byte-audit fields, processing/output/source-retention columns, a database constraint preventing source deletion before verified processing outputs, a quota index, and the `upload_part_hashes` table.

### `migrations/005_integrity_verification.sql`

Renames the misleading content digest to `part_manifest_digest`; adds `file_sha256` and integrity state/method/time/retry fields; marks old completed uploads without manifests as unverifiable; requires proof metadata for verified rows; adds a database processing gate; and creates `storage_verifications` for bucket self-check results.

## 9. Database and shared infrastructure

### `src/config/db.js`

Provides the PostgreSQL pool and `withTransaction()` helper. The repository uses ordinary pool queries for normal operations and a transaction client for atomic quota reservation.

### `src/middleware/authenticate.js`

Shared middleware used by the upload router. It verifies the session and attaches the trusted user ID to `req.user`. The client does not choose the user ID in the upload body.

### `src/middleware/validate.js`

Runs the Zod schema, returns field-level 400 errors, and replaces req.body with normalized data.

### `src/middleware/rateLimiters.js`

Contains `uploadLimiter`. It limits API request frequency, not the actual bytes sent directly to R2. File-size and byte-quota checks are separate.

### `src/middleware/errorHandler.js`

Formats `AppError` and unexpected errors into the shared JSON response. Upload failures use statuses such as 400, 401, 404, 409, 413, 429, and 502.

### `src/utils/errors.js` and `src/utils/response.js`

`AppError` carries safe status/data. `sendSuccess` and the common error handler keep the API response structure consistent.

### `migrations/001_create_users.sql` and `migrations/002_create_pending_users.sql`

These are authentication migrations, not upload-specific. They create the user records referenced by the upload table's foreign key.

## 10. Follow one upload through the code

1. `VideoUploader.jsx` calls `ChunkedUploader.start()`.
2. `fingerprint.js` identifies the file; `uploadApi.initiate()` sends metadata through `httpClient.request()`.
3. `uploadRoutes.js` -> `uploadController.initiate()` -> `uploadService.initiate()`.
4. `uploadRepository.reserveSession()` reserves the session and quota.
5. `storageService.createMultipartUpload()` creates the R2 multipart session.
6. `ChunkedUploader._verifyCheckpoint()` validates previous parts; `_urlFor()` hashes and batches parts for signing.
7. `uploadApi.signParts()` -> `uploadService.signParts()` -> `uploadRepository.upsertPartHashes()` -> `storageService.presignUploadPart()`.
8. `putPart.js` sends bytes directly to R2.
9. `uploadApi.complete()` -> `uploadService.complete()` -> `finalize()` -> ListParts -> CompleteMultipartUpload -> HeadObject.
10. `integrityService.verifyCompletedUploads()` proves the stored bytes; `assertSourceVerified()` protects processing.
11. `sourceRetentionService.recordProcessingSuccess()` checks outputs and schedules source deletion; maintenance later deletes the original.

## 11. Important boundaries

- The browser fingerprint is sampled. The per-part checkpoint hash is what protects resume correctness.
- The database manifest begins as a client claim. Default read-back mode independently checks the bytes stored in R2.
- R2's ListParts result is the live checkpoint; a database row alone does not prove a part exists.
- A signed URL is a temporary capability restricted to a particular multipart upload, part number, byte length, and expiry.
- Default read-back mode is the compatibility path. Strict checksum mode requires a recent real storage check.
- Source deletion is not upload cancellation. It happens only after processing success and output verification.
