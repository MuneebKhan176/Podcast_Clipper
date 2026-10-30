# Podcast Clipper — Upload System Test Guide

This document explains what the upload-related tests check and why each check matters. It covers backend API/storage behavior, integrity, quotas, recovery, source retention, the browser engine, and uploader UI. Production implementation details are in `Upload_System_File_by_File.md`.

## 1. What the suite checks

The tests check more than whether a video can be uploaded. They check that the system safely handles large files, retries, refreshes, concurrent requests, malformed input, damaged bytes, server crashes, and storage failures.

The main guarantees are:
- only an authenticated owner can operate on an upload;
- the same file does not create duplicate sessions;
- resume does not trust incorrect or unproven progress;
- signed URLs enforce exact part sizes;
- missing or damaged parts cannot be assembled;
- quota reservations remain correct under concurrency;
- completed objects are not trusted until integrity is proven;
- failed integrity checks do not leave usable source objects;
- processing cannot start before verification;
- sources are not deleted until processing succeeds and outputs are checked.

Backend tests use a dedicated PostgreSQL database and an in-memory S3-compatible server. Frontend tests use Vitest with mocked API and storage behavior. A separate opt-in suite can use a real R2 bucket.

## 2. Test setup and helpers

### `tests/helpers/uploadHarness.js`

Shared setup for backend upload tests.

- **`setupSuite(envOverrides)`** starts the Express app with a FakeS3 endpoint, applies test environment settings, runs migrations, mocks email sending, and resets database/storage state before each test.
- Test part size is 10 bytes. A 45-byte fixture becomes five parts, allowing boundary cases to run quickly. Production uses MiB-sized parts.
- **`signUp(suite, email)`** creates and verifies a test account and returns a cookie-preserving Supertest agent.
- **`api(suite, agent)`** builds requests with the configured frontend Origin.
- **`initiateBody / initiate`** build and submit the upload metadata request.
- **`signBody / sign`** build part-hash manifests and call the signing endpoint.
- **`putParts / putPartsOk`** request signed URLs and PUT bytes directly to FakeS3, like the browser.
- **`uploadFully`** runs the complete backend happy path.
- **`verifyAll`** runs the integrity worker until there is no more immediately claimable work.
- **`dbRow`** reads the actual PostgreSQL row so tests can compare API and database state.
- **`backdate`** changes timestamps to simulate old/stuck sessions.

### `tests/helpers/fakeS3.js`

An in-memory S3-compatible HTTP server. It uses the real AWS SDK signing path and checks SigV4 signatures, signed headers, and URL expiry. It can create/list/complete/abort multipart uploads, store objects, enforce or ignore checksums, report or omit checksums, simulate CORS, inject storage failures, corrupt parts/objects, and record operation counts/lifecycle configuration.

This is more realistic than a simple stub, but it is still not the real Cloudflare R2 service.

### `tests/helpers.js` and `tests/helpers/helpers.js`

Set environment variables before loading the app. They require `TEST_DATABASE_URL` and refuse to run unless the database name contains `test`. They use test secrets, local frontend origin, test email mode, dummy storage credentials, and relaxed test rate limits. The helpers truncate tables.

**Never point TEST_DATABASE_URL at a development or production database.**

## 3. Backend API tests — `tests/uploads.test.js`

The main end-to-end backend suite sends requests through Express using Supertest and checks both PostgreSQL and FakeS3.

### Access control and validation

1. **Authentication on every endpoint.** Calls list, initiate, get, sign, complete, and abort without a session. Every request must return 401. This proves authentication is applied to the whole router.
2. **Invalid initiate payloads do not touch storage.** Missing fields, zero/oversized/fractional/string sizes, unsupported extensions, missing extensions, invalid MIME types, invalid fingerprints, and empty filenames must return 400. FakeS3 must show no multipart session was created.
3. **MIME inference works.** An .mkv file with an empty content type should be accepted and mapped to video/x-matroska.
4. **Hostile filenames are sanitized.** A path-traversal-looking name must become a safe basename in the user's object-key area. The key must not contain ../ or attacker-controlled directories.
5. **Malformed upload IDs return 404.** Non-UUID IDs are rejected before they reach PostgreSQL.

### Initiation and idempotency

1. **Creates a session.** Checks a 45-byte fixture becomes five 10-byte parts in tests, a FakeS3 multipart upload exists, one database row is created, and the response starts with an empty checkpoint.
2. **Same file returns same session.** A second initiate for the same user/fingerprint returns the same ID and creates no second multipart upload.
3. **Parallel duplicate requests converge.** Six simultaneous initiates for the same file must create exactly one database row and one storage upload.
4. **Users do not share sessions.** Two accounts initiating the same fingerprint must receive different IDs.
5. **Active-session limit works but resume is allowed.** Three different unfinished files are allowed; the fourth receives 429. Re-initiating an existing file still resumes.
6. **Missing storage session is replaced.** If FakeS3 has forgotten the multipart upload, the old row becomes expired and a new session is created.

### Signed URLs and part manifest

1. **Only requested parts are signed, with exact lengths.** Requests parts 2 and 5 and checks two URLs, storage origin, part number, signature, and signed content-length header. Default mode does not add checksum query parameters.
2. **Malformed signing requests are rejected.** Tests zero/out-of-range/duplicate part numbers, empty arrays, over 50 parts, missing or malformed hashes, string numbers, old payload shape, and empty body.
3. **Aborted uploads cannot receive URLs.** Signing after abort returns 409 not_active.
4. **Resume reports only parts really stored.** Uploads parts 1 and 3, announces part 4 without sending it, then resumes. Only 1 and 3 appear in completedParts and only their hashes are returned.

### Upload, resume, and completion

1. **Exact assembly and initial integrity state.** Uploads all five parts and completes. The assembled bytes must equal the original. The response has a part-manifest digest, not a real file hash, and integrity is pending in read-back mode.
2. **Resume sends only missing parts.** Stores parts 1 and 3, resumes, then sends 2, 4, and 5. Total PUT count must be five, not seven.
3. **Repeated identical PUT is harmless.** Re-sending parts preserves their ETags and final file bytes.
4. **Missing parts block completion.** With parts 1, 2, and 4 present, completion returns 409 incomplete with 3 and 5 missing, releases the completion claim, and leaves the upload resumable.
5. **Wrong-size part is detected and repairable.** A stored part is corrupted to the wrong length. Completion reports it missing/damaged; a correct re-upload allows completion.
6. **Part without a hash cannot complete.** Removing one manifest row while its bytes remain in storage must still make that part incomplete.
7. **Concurrent completion finalizes once.** Six simultaneous completion calls may return success or in_progress, but R2 assembly must happen only once. A later call remains idempotent.
8. **Lost completion response is recovered.** Simulates R2 assembling the object before the server receives the response. The next completion call finds the final object and records it without assembling twice.
9. **Fresh/stale completion claims behave correctly.** A fresh completing row blocks another caller; an old claim can be taken over.
10. **Completed file is not uploaded again.** Re-initiate after completion returns the existing record and creates no new multipart upload.

### Storage failures

1. **Transient ListParts errors are retried by the SDK.** Two injected failures are followed by a successful third request.
2. **Persistent outage becomes a clean 502.** The row remains uploading and can complete after storage recovers.
3. **Assembly failure does not mark completion.** A failed storage completion leaves the session retryable; after the fault is removed, a later completion succeeds.

### Cancellation, expiry, and isolation

1. **Abort frees storage and is idempotent.** The multipart session disappears and cannot accept more parts.
2. **Completed uploads cannot be cancelled.** A final object is not treated as an unfinished multipart upload.
3. **Failed storage abort stays retryable.** The backend must not claim cancellation succeeded if R2 did not abort.
4. **GET reconciles missing storage sessions.** A database row whose multipart session disappeared is reported expired.
5. **Users cannot operate on another user's upload.** A second account's get/sign/complete/abort attempts must be blocked.
6. **List is scoped to the current user.** It must not return another account's records.
7. **Idle cleanup expires stale sessions only.** Backdates one session and leaves another active; only the stale one is aborted in storage.

## 4. Exact storage limits — `tests/uploadLimits.test.js`

This suite proves signed URLs restrict stored bytes and that the backend has a second layer of protection.

### Signed URL enforcement

1. **Oversized body rejected.** A URL signed for one part must reject a much larger body without storing bytes.
2. **One byte too large/small or empty is rejected.** The exact expected length is required.
3. **Short last part uses its own length.** For 45 bytes split into 10-byte parts, the last part is 5 bytes. A 10-byte PUT fails; a 5-byte PUT succeeds.
4. **URL cannot be repointed.** Changing the part number or upload ID invalidates the signature.
5. **Unsigned/tampered URLs fail.** Removing or changing the signature returns 403.
6. **Unbounded URL cannot be created.** Missing or non-positive contentLength throws RangeError.
7. **Optional signed checksum rejects altered same-size bytes.** Correct length is not enough when checksum signing is enabled.

### Retry, expiry, partial transfer, and cancel

1. **Repeated PUTs are idempotent.** Five identical PUTs do not increase stored size and the final object is correct.
2. **Last write wins at the same part number.** A new same-sized part replaces the old part; it does not append bytes.
3. **Expired URL is refused; fresh URL works.** An expired signature fails and a newly issued one succeeds.
4. **Interrupted body is not a completed part.** Sends only part of a raw HTTP body and destroys the connection; storage and checkpoint must show no complete part.
5. **Cancel frees parts and invalidates old URLs.** After abort, a previously issued URL cannot store more data.
6. **Out-of-range part numbers cannot be signed.** A five-part session rejects part 6 and larger values.

### Second-layer audit when storage is lenient

These tests make FakeS3 ignore signed headers deliberately.

1. **Completion terminates oversized storage parts.** The server lists actual parts, detects an oversized part, aborts the session, records part_size_violation, and never assembles an object.
2. **Background byte audit catches abuse without a user request.** The audit terminates the bad session but leaves a healthy one untouched and marks it checked.
3. **GET and resume also detect oversized parts.** They must not report false progress; a fresh session can be started.

## 5. Multipart arithmetic — `tests/uploadMath.test.js`

Tests the pure functions in `src/utils/uploadMath.js`.

### `planParts`

1. A tiny one-byte file becomes one part.
2. 3 GB and 5 GB examples use the preferred part size and expected part counts.
3. A file not divisible by part size gets a short final part.
4. Huge files grow the part size in whole MiB increments to remain within 10,000 parts.
5. Every non-final part meets the 5 MiB storage minimum.
6. A deterministic set of 200 random sizes verifies that part lengths add up exactly to the file size and the part count stays within limits.
7. Zero, negative, fractional, invalid part size, and too-large files throw.

### `partLength`

1. Zero, fractional, and out-of-range part numbers throw.
2. Regular parts return the full part size; the last part returns only the remainder.

## 6. Quota tests — `tests/uploadQuotas.test.js`

Tests atomic session/byte reservations, including concurrent requests.

### Byte quotas

1. **Per-user quota counts active and retained sources.** Two 45-byte files use 90 of 100 bytes. Another 45-byte file is refused, while a 10-byte file exactly fills the remaining quota.
2. **Service quota spans users.** Several users collectively reach the global limit; another request is rejected even if that individual user has room.
3. **Rejected requests leave no reservation.** No lingering initiating row may consume quota.
4. **Abort, expiry, and stale-reservation cleanup return capacity.** A later upload can use the freed bytes.
5. **Completed sources still count.** A completed file consumes quota while the original source remains in storage.

### Atomic concurrency

1. Eight simultaneous 45-byte requests against a 100-byte user quota produce exactly two successful reservations.
2. Twelve concurrent different-file requests with a three-session cap produce exactly three active sessions.
3. Requests from different users cannot overshoot the service-wide quota.
4. Mixed duplicate and distinct requests converge on one session per fingerprint and remain within active/byte limits.

### Reservation failures

1. If R2 cannot create the multipart session, the database reservation is immediately removed.
2. A deliberately old initiating row is reaped and its quota returned.
3. A second request waits while another request is creating the same session, instead of duplicating it.
4. A deleted user cannot create an upload; no storage session is created.

## 7. Completion recovery — `tests/uploadRecovery.test.js`

Simulates a server crash after a row enters completing.

1. **Final object already exists.** Recovery marks the row completed without calling assembly again. Integrity remains pending in read-back mode.
2. **Final object has wrong size.** Recovery deletes the bad object and expires the session.
3. **Parts remain, final object absent.** The claim is released back to uploading so the client can complete.
4. **No final object and no multipart session.** The upload expires.
5. **Session exceeds idle limit.** Stored parts are aborted and the row expires.
6. **Fresh completing row is untouched.** The sweeper must not interfere with an active finalizer.
7. **Storage error changes no decision.** A failed HeadObject leaves the row completing; a later sweep can retry.
8. **Concurrent sweepers act once.** Atomic takeover ensures one worker handles the row.
9. **Client and sweeper cannot both finalize.** Their concurrent work must not assemble the object twice.

The maintenance tests in this file also prove that one failing maintenance step does not stop later steps, and repeated/concurrent quiet maintenance runs are safe.

## 8. Read-back integrity — `tests/uploadIntegrity.test.js`

Proves the completed object contains the bytes described by the part manifest.

### Read-back verification

1. Completed upload starts pending. The verifier reads each part and records verified, method, timestamp, and the actual whole-file SHA-256.
2. Exact byte ranges are used, including a short final part. A 95-byte fixture checks nine full parts plus a five-byte final part.
3. A byte changed after its hash was announced is detected even though its size is unchanged. The object is deleted and the row fails.
4. Re-signing a different hash for already-stored old bytes is caught by read-back.
5. Re-signing and actually re-uploading different bytes with the matching new hash can verify; the file hash must match the newly assembled bytes.
6. Corruption of the finished object at rest is detected and the corrupt object is removed.

### Processing gate

1. Queued and processing states are refused before verification, both by the service and by a direct SQL update. Failed is allowed because it does not consume the source. After verification, processing can begin.
2. A row cannot be marked verified without both a method and verification time.

### Failures and recovery

1. Temporary storage trouble schedules a retry with backoff and does not delete the object.
2. A missing final object becomes failed.
3. Three concurrent verification sweeps claim the same upload only once.
4. A stale verifying claim is returned to pending and can be verified again.
5. An upload with no full manifest becomes unverifiable, remains stored, and cannot be processed.
6. The maintenance pass includes integrity verification.
7. The list endpoint exposes pending and verified integrity states.

### On-demand file hash

1. `computeFileSha256` calculates the actual stored-byte hash and saves it; a second call reuses it without another storage read.
2. A mismatch refuses to save a whole-file hash.
3. An unfinished or source-deleted upload cannot be hashed.

The final test confirms read-back mode is allowed without a storage self-check record.

## 9. Strict checksum mode — `tests/uploadIntegrityStrict.test.js`

Strict mode is optional. This suite makes sure the server only enables it when the actual storage provider has been proven to support the required behavior.

### Fail-closed startup gate

1. No self-check record means strict mode is refused.
2. A passing check:storage record allows strict mode.
3. Storage that ignores signed SHA-256 is refused.
4. Storage that does not report part checksums is refused; enforcement without reporting is not enough for this implementation.
5. Storage that ignores signed lengths is refused.
6. A stale verification record is refused.
7. A record for a different bucket does not count.
8. The real server process exits before listening when no valid proof exists.
9. The old UPLOAD_SIGN_PART_CHECKSUM setting is rejected with guidance to use UPLOAD_INTEGRITY_MODE.
10. Unknown integrity modes are rejected.

### Storage-side proof

1. The part SHA-256 is included in the signed URL; same-size altered bytes fail and correct bytes succeed.
2. Completion is immediately verified when storage enforces and reports checksums.
3. A changed manifest hash without replacing stored bytes is rejected at completion.
4. Missing storage checksums fail closed; matching size alone is not proof.
5. Strict resume requires storage-reported checksum proof.
6. An unannounced part is not trusted in the checkpoint.
7. A crash-recovered final object without part proof goes through read-back rather than being trusted.

## 10. Browser upload engine — `frontend/src/test/ChunkedUploader.test.js`

The most detailed frontend engine suite. It injects a fake API and part transport and controls stored parts, failures, timing, and verification responses.

### Happy path

1. Every part is sent with the correct size and completion is called once.
2. Every signing request includes the SHA-256 for the exact bytes to be sent.
3. Initiate receives the file fingerprint.
4. Active PUT count never exceeds configured concurrency and parallelism is actually used.
5. Several part URLs are requested in batches, not one request per part.
6. Progress is monotonic and ends at exactly 100%.

### Resume checkpoint

1. Matching stored parts are skipped after hashing the current file's matching slices.
2. An edit in an unsampled region is caught by part hashing even if the quick fingerprint matches.
3. A different video cannot inherit previous parts even if name/size metadata matches.
4. A stored part with no server hash is not trusted.
5. The engine reports when previous parts do not match and will be sent again.
6. An already completed upload returns without unnecessary PUTs or hashing when no verification is needed.
7. A new uploader instance resumes after a simulated page reload using the server checkpoint.

### Network retries

1. A long outage on one part is tolerated beyond the old small attempt limit.
2. Backoff grows exponentially, is capped, and includes jitter.
3. A whole-network outage affecting every worker is waited out.
4. Reconnecting notice appears during the wait and clears after successful progress.
5. Successful progress resets the failure streak for a later outage.
6. Storage 5xx and 429 failures are retried.
7. Browser offline state does not burn attempts.
8. Backoff sleep wakes as soon as the browser comes online.
9. wakeableSleep also ends when the run is stopped.
10. Only a very long continuous outage with no progress ends the run; Resume continues from the checkpoint.

### Setup/configuration errors

1. If storage is reachable but a PUT never starts, the engine reports likely CORS configuration.
2. If storage is unreachable, it waits as a network outage rather than blaming CORS.
3. Once a part succeeds, the storage path is considered proven.
4. A stalled transfer is a network failure, not a setup failure.
5. A transfer that sent bytes before failing is a network failure.
6. Resume works after the CORS problem is fixed.
7. Persistent 403 errors are bounded and mention likely token permission/clock issues.
8. One 403 refreshes the expired URL immediately.
9. Other permanent 4xx responses are not retried.
10. A fatal part error stops sibling workers.

### API retries

1. An API that never answers fails with a clear message after first-contact attempts.
2. A few transient initiate failures are retried.
3. Once API contact has succeeded, later sign/complete outages are waited out.
4. A 409 initiating response is treated as another request creating the session.
5. Rule violations such as too many active uploads fail without a retry storm.
6. Quota errors are surfaced without retrying.
7. Server-side stop/abort is handled as a stopped run.
8. Missing/damaged parts reported at completion are re-sent.
9. A 409 in_progress response causes the engine to wait and ask again.
10. If the selected file no longer has the expected part length, the engine reports that the file changed.

### Pause, resume, and cancel

1. Pause stops sends; Resume continues without re-sending finished parts.
2. Pause interrupts a retry wait.
3. Cancel stops local work and calls the server abort endpoint.
4. Calling start twice does not create two concurrent uploads.

### Integrity polling

1. After assembly, the engine enters VERIFYING and polls for a verdict.
2. Pending verification is never presented as completed.
3. Failed verification becomes an error; Resume uploads again from scratch because the bad object was discarded.
4. Status-check network failures are retried.
5. The client wait timeout stops polling but does not claim verification; server verification continues.
6. An already uploaded but still-pending file also waits for verification.
7. Older servers with no integrity block are treated as done for compatibility.
8. Legacy unverifiable uploads are accepted but not labelled verified.
9. Pause is ignored during verification because upload bytes are already sent, while a stop signal still ends the wait.

### Fingerprint and SHA-256

1. Fingerprint is stable 64-character hexadecimal.
2. Same content has the same fingerprint after rename/re-save.
3. Different content differs even with same name, size, and modified time.
4. Different sizes produce different fingerprints.
5. Large-file sampling reads head, tail, and middle windows instead of the whole multi-gigabyte file.
6. A changed sampled byte changes the fingerprint.
7. Pure-JS SHA-256 fallback works without crypto.subtle.
8. SHA-256 standard test vectors match.
9. Fallback agrees with native implementation over varied lengths.
10. Blob inputs hash correctly.

## 11. Single-part transport — `frontend/src/test/putPart.test.js`

Tests the XHR helper independently from the state machine.

1. PUT uses the presigned URL and Blob without extra headers; successful response returns ETag.
2. Progress events are reported and final progress reaches full Blob size.
3. Non-2xx response rejects with its HTTP status so the caller can choose retry behavior.
4. A network error before bytes are sent reports zero bytes and no status; this helps identify a request blocked before starting.
5. A mid-upload failure reports bytes already sent.
6. HTTP errors are tagged as HTTP failures.
7. No progress for the stall timeout aborts the XHR.
8. The default timeout allows a full minute without progress.
9. A slow but moving upload does not time out because each progress event resets the timer.
10. AbortSignal cancels an active request and returns AbortError.
11. An already-aborted signal rejects before an XHR is created.
12. Multiple XHR events settle the promise only once.

## 12. Uploader UI — `frontend/src/test/VideoUploader.test.jsx`

### VideoUploader component

1. Successful selection reaches 100%, displays the open-file link, calls the parent completion callback, and offers Upload another video.
2. A non-video file is rejected before any network call.
3. A permanent storage error is displayed; Resume continues from the checkpoint without re-sending successful parts.
4. A dropped connection automatically retries and eventually completes.
5. Missing CORS rule produces actionable guidance instead of looping forever.
6. Resume notice shows how many bytes were already uploaded.
7. Verification is visible and onCompleted is not called while state is pending/verifying.
8. Failed verification is shown as an error; Resume sends the file again.
9. Pause and Resume controls change state and continue successfully.
10. Cancel aborts the server session and offers a fresh upload.
11. A busy tab triggers beforeunload warning; the warning is removed after completion.

### Dashboard upload list

1. Completed and unfinished uploads appear with filename, size, and useful status.
2. Unverified uploads are not labelled simply Uploaded. Verified, pending/verifying, and unverifiable have distinct labels.
3. Empty list displays an empty state; a failed list request displays a soft error rather than crashing the dashboard.

## 13. Source retention — `tests/sourceRetention.test.js`

These tests protect the original video until processing has succeeded and outputs are confirmed.

### Source must remain

1. Unprocessed, queued, processing, and failed sources are never deleted.
2. Missing or wrong-size outputs prevent processing success from being recorded and keep the source.
3. Outputs under uploads/ or equal to the source key are rejected.
4. Database constraints prevent source deletion without verified successful outputs, even through direct SQL.
5. Processing success cannot be recorded twice or for an unfinished upload.

### Deletion behavior

1. Successful cleanup deletes only the source, keeps outputs, records source_deleted_at, hides the public source URL, and frees quota.
2. The same file can be uploaded again after its source has been deleted.
3. An already-missing source is treated as deleted, making cleanup idempotent.
4. Concurrent sweeps claim and delete the source once.

### Retry and recovery

1. Failed deletion is recorded with a future retry time; the source remains until a later success.
2. Retry delay grows exponentially and is capped.
3. A delete call that reports success but leaves the object is treated as failure after HeadObject.
4. A sweeper crash leaves deleting rows that are requeued after the stale timeout.
5. A tampered object key outside uploads/ is never deleted.
6. Only due rows are processed, and one deletion failure does not block other uploads.

## 14. Storage self-check and lifecycle — `tests/storageCheck.test.js`

### check:storage

1. Correctly configured storage passes required checks and the temporary multipart upload is cleaned up.
2. Missing CORS is reported with the configured frontend origin and the needed allowed methods.
3. A CORS rule for the wrong origin fails; checking the matching origin succeeds.
4. Missing signed-length enforcement is a hard failure with a warning not to accept public uploads.
5. Bad credentials or bucket access stops early with useful environment-variable guidance.
6. Checksum probes are informational for the default read-back mode, not required checks.

### Lifecycle safety net

1. Generated rules abort incomplete multipart sessions and expire only uploads/ objects, never outputs/.
2. Zero or fractional day values throw.
3. The script installs the expected rules in the bucket; the generated configuration must not mention outputs/.

## 15. Optional real R2 integration — `tests/r2.live.test.js`

Skipped unless `R2_LIVE_TEST` is set.

- `R2_LIVE_TEST=fake` runs the scenarios against FakeS3.
- `R2_LIVE_TEST=1` uses configured real R2 credentials and bucket.

It checks the real bucket self-test, oversized-part rejection, repeat PUT/resume, URL expiry, cancellation invalidating old URLs, concurrent active-session limits, and safe source deletion while retaining an output.

**Use a dedicated test bucket.** The suite creates and deletes objects under uploads/ and outputs/. Never point it at a bucket containing user data.

## 16. Running tests safely

### Backend

Create a dedicated PostgreSQL database whose name contains test, then set TEST_DATABASE_URL.

PowerShell example:

~~~powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:YOUR_PASSWORD@localhost:5432/podcast_clipper_test"
npm test
~~~

The root package script runs Node's test runner serially across tests/*.test.js. To run one suite:

~~~powershell
node --test --test-concurrency=1 tests/uploads.test.js
~~~

### Frontend

From the frontend directory:

~~~powershell
npm test
~~~

This runs Vitest in run mode. Useful individual files are src/test/ChunkedUploader.test.js, src/test/putPart.test.js, and src/test/VideoUploader.test.jsx.

### Real R2

Only run against a dedicated test bucket with the required storage environment variables:

~~~powershell
$env:R2_LIVE_TEST = "1"
npm run test:r2
~~~

Use R2_LIVE_TEST=fake for the fake-storage version. The root script uses a longer timeout.

## 17. What passing tests do not prove

- FakeS3 models the S3 behavior required by the tests, but cannot guarantee every real R2 account, CORS, browser, or network behavior.
- Run check:storage against the actual bucket and frontend origin. The tests do not configure production CORS.
- Backend tests use a dedicated test database and fake storage; they do not prove production credentials or quota values are correct.
- Frontend tests use mocks; they validate client logic, not real internet reliability.
- Real R2 tests are opt-in and must be run separately.
- Upload tests do not prove the downstream podcast clipping algorithm. They cover the upload, integrity, and retention hand-off.
