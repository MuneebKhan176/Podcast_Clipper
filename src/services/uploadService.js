'use strict';

const crypto = require('crypto');
const config = require('../config/env');
const uploadRepository = require('../repositories/uploadRepository');
const stagingRepository = require('../repositories/stagingRepository');
const storage = require('./storageService');
const capacity = require('./stagingCapacityService');
const stagingService = require('./stagingService');
const { AppError } = require('../utils/errors');
const { planParts, partLength } = require('../utils/uploadMath');
const { SOURCE_PREFIX } = require('../utils/storageLayout');

const PG_FOREIGN_KEY_VIOLATION = '23503';
const INITIATING_WAIT_MS = 5000;

// ---------------------------------------------------------------------------------------------
// Design in one paragraph: the browser sends the bytes straight to cloud storage using short-lived
// presigned URLs (a 5 GB file never flows through this server). Every URL has its exact byte length
// signed into it, so storage itself refuses oversized parts; this service then re-checks what storage
// really holds (ListParts) before assembling, audits stored bytes in the background, and reserves
// quota atomically before anything is created. That listing is also the resume checkpoint, so the
// database can never disagree with what is really stored.
// ---------------------------------------------------------------------------------------------

function sanitizeFilename(name) {
  const base = String(name).split(/[\\/]/).pop();
  const cleaned = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(-100);
  return cleaned || 'video';
}

const buildObjectKey = (userId, uploadId, filename) =>
  `${SOURCE_PREFIX}${userId}/${uploadId}/${sanitizeFilename(filename)}`;

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');
const hexToBase64 = (hex) => Buffer.from(hex, 'hex').toString('base64');
const strictIntegrity = () => config.integrity.mode === 'storage-checksum';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serialize(upload, live, stagingJob) {
  const out = {
    id: upload.id,
    filename: upload.filename,
    contentType: upload.contentType,
    sizeBytes: upload.sizeBytes,
    partSizeBytes: upload.partSizeBytes,
    totalParts: upload.totalParts,
    status: upload.status,
    createdAt: upload.createdAt,
    completedAt: upload.completedAt,
  };
  if (upload.status === 'completed') {
    out.sourceDeleted = upload.sourceState === 'deleted';
    if (!out.sourceDeleted) out.publicUrl = `${config.storage.publicUri}/${encodeKey(upload.objectKey)}`;
    // NOT a SHA-256 of the video: a hash of the concatenated part-hash strings (a composite fingerprint of the manifest).
    if (upload.partManifestDigest) out.partManifestDigest = upload.partManifestDigest;
    // The real SHA-256 of the stored file's bytes; present only once the server has read the file back.
    if (upload.fileSha256) out.fileSha256 = upload.fileSha256;
  }
  if (upload.status === 'completed' || upload.integrityState === 'failed') {
    out.integrity = { state: upload.integrityState, method: upload.integrityMethod, verifiedAt: upload.integrityVerifiedAt };
  }
  if (upload.status === 'aborted' || upload.status === 'expired') out.endReason = upload.endReason;
  // NVMe staging is a SEPARATE lifecycle from the R2 upload status above (never mixed into `status`).
  if (upload.status === 'completed') {
    const staging = stagingService.serializeStaging(stagingJob ?? null, upload);
    if (staging) out.staging = staging;
  }
  if (live) {
    out.completedParts = live.completed;
    out.partHashes = live.hashes; // lets the client prove a resumed file is the SAME file
  }
  return out;
}

/** Storage-service problems become a clean 502 (retryable) instead of leaking SDK details as a 500. */
async function viaStorage(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError || storage.isNoSuchUpload(err)) throw err;
    console.error('Storage error:', { name: err.name, message: err.message, status: err.$metadata?.httpStatusCode });
    throw new AppError(502, 'The storage service is temporarily unavailable. Please try again.', {
      reason: 'storage_unavailable',
    });
  }
}

async function getOwnedOrThrow(userId, id) {
  const upload = await uploadRepository.findOwned(userId, id);
  if (!upload) throw new AppError(404, 'Upload not found');
  return upload;
}

// ------------------------------------------------------------------ what storage really holds

/**
 * Compares what storage holds with what this upload may legally contain.
 *   completed  - parts that are present with exactly the expected size (and matching checksum, if storage reports one)
 *   missing    - parts to (re)send
 *   violations - parts that are LARGER than allowed or outside 1..N: storage must never hold these
 */
function inspectParts(upload, storedParts, manifest = {}, { strict = false } = {}) {
  const byNumber = new Map(storedParts.map((p) => [p.partNumber, p]));
  const violations = storedParts
    .filter((p) =>
      p.partNumber < 1 || p.partNumber > upload.totalParts ||
      p.size > partLength(p.partNumber, upload.sizeBytes, upload.partSizeBytes))
    .map((p) => p.partNumber);

  const completed = [];
  const missing = [];
  for (let n = 1; n <= upload.totalParts; n++) {
    const p = byNumber.get(n);
    const hash = manifest[n];
    const sizeOk = p && p.size === partLength(n, upload.sizeBytes, upload.partSizeBytes);
    // strict (storage-checksum mode): a part counts ONLY if storage reported a SHA-256 and it equals the recorded hash,
    // so a size match alone is never accepted as proof. Lenient (read-back mode): a size match is accepted here and the
    // stored bytes are proven afterwards by the read-back verification, which gates processing; a checksum that storage
    // DOES report and that contradicts the manifest is always rejected.
    const checksumOk = strict
      ? Boolean(hash) && p?.checksumSha256 === hexToBase64(hash)
      : !p?.checksumSha256 || !hash || p.checksumSha256 === hexToBase64(hash);
    if (sizeOk && checksumOk) completed.push(n);
    else missing.push(n);
  }
  return { completed, missing, violations };
}

/** Storage holds bytes that must never exist: throw the session away so the excess is freed and no more can be added. */
async function terminateForViolation(upload, violations) {
  console.error('Part size violation: terminating upload', { uploadId: upload.id, parts: violations });
  await storage
    .abortMultipartUpload({ key: upload.objectKey, uploadId: upload.storageUploadId })
    .catch((e) => console.error('Could not abort violating upload in storage:', e.message));
  await uploadRepository.endSession(upload.id, 'aborted', 'part_size_violation', ['uploading', 'completing']);
  throw new AppError(409, 'This upload was stopped because a part exceeded its allowed size. Please start again.', {
    reason: 'part_size_violation',
  });
}

/**
 * The live picture of an upload: which parts are safely stored + their hashes. Null when storage has
 * forgotten the upload (then the session is marked expired). Throws 409 if storage holds oversized parts.
 */
async function liveState(upload) {
  let stored;
  try {
    stored = await viaStorage(() => storage.listAllParts({ key: upload.objectKey, uploadId: upload.storageUploadId }));
  } catch (err) {
    if (storage.isNoSuchUpload(err)) {
      await uploadRepository.endSession(upload.id, 'expired', 'storage_session_missing');
      return null;
    }
    throw err;
  }
  const manifest = await uploadRepository.getPartHashes(upload.id);
  const { completed, violations } = inspectParts(upload, stored, manifest, { strict: strictIntegrity() });
  if (violations.length) await terminateForViolation(upload, violations);
  return { completed, hashes: Object.fromEntries(completed.filter((n) => manifest[n]).map((n) => [n, manifest[n]])) };
}

// ------------------------------------------------------------------ initiate

const REJECTIONS = {
  too_many_active_uploads: (r) => [429, `You already have ${r.limit} uploads in progress. Finish or cancel one first.`],
  user_quota_exceeded: () => [413, 'This file would exceed your upload storage quota. Delete or finish existing uploads first.'],
  service_quota_exceeded: () => [413, 'The service is at storage capacity right now. Please try again later.'],
};

/**
 * Advisory pre-upload check: refuse a file the NVMe staging volume could not take right now, BEFORE the user spends time
 * uploading it. (The authoritative check + reservation happens again in the worker, because free space changes.)
 * Fails closed: if free space cannot be read, the upload is not accepted.
 */
async function assertStagingCapacity(sizeBytes, reservationId) {
  let cap;
  try {
    cap = await capacity.checkForNewUpload(sizeBytes);
  } catch (err) {
    await uploadRepository.deleteReservation(reservationId).catch(() => {});
    console.error('Staging capacity probe failed:', err.message);
    throw new AppError(503, 'Server storage is temporarily unavailable. Please try again later.', { reason: 'staging_unavailable' });
  }
  if (!cap.ok) {
    await uploadRepository.deleteReservation(reservationId).catch(() => {}); // give the quota back
    throw new AppError(507, 'The server does not have enough storage space for this file right now. Please try again later.', {
      reason: 'staging_capacity_insufficient',
    });
  }
}

/**
 * Idempotent. Same user + same file fingerprint => the same session (so a page refresh or a second tab
 * resumes instead of starting over). A finished file is returned as-is, so it is never uploaded twice.
 * Quota (slots AND bytes) is reserved atomically BEFORE anything is created in storage.
 */
async function initiate(userId, { filename, size, contentType, fingerprint }, depth = 0) {
  const { partSizeBytes, totalParts } = planParts(size, config.upload.partSizeBytes);
  const id = crypto.randomUUID();
  const objectKey = buildObjectKey(userId, id, filename);

  let outcome;
  try {
    outcome = await uploadRepository.reserveSession(
      { id, userId, fingerprint, filename, contentType, sizeBytes: size, partSizeBytes, totalParts, objectKey },
      {
        maxActive: config.upload.maxActivePerUser,
        userQuotaBytes: config.upload.userQuotaBytes,
        globalQuotaBytes: config.upload.globalQuotaBytes,
      }
    );
  } catch (err) {
    if (err.code === PG_FOREIGN_KEY_VIOLATION) throw new AppError(401, 'Account no longer exists');
    throw err;
  }

  if (outcome.kind === 'rejected') {
    const [status, message] = REJECTIONS[outcome.reason](outcome);
    throw new AppError(status, message, { reason: outcome.reason, limit: outcome.limit });
  }
  if (outcome.kind === 'completed') return { upload: serialize(outcome.upload), created: false };

  if (outcome.kind === 'existing') {
    const row = await settleInitiating(userId, outcome.upload);
    const state = await liveState(row);
    if (state) {
      await uploadRepository.touch(row.id);
      return { upload: serialize(row, state), created: false };
    }
    // Storage had forgotten it (now marked expired): start a fresh session, once.
    if (depth < 1) return initiate(userId, { filename, size, contentType, fingerprint }, depth + 1);
    throw new AppError(409, 'Upload session changed, please retry', { reason: 'conflict' });
  }

  // outcome.kind === 'reserved': the quota is ours. Make sure the NVMe staging volume can take the file, then create the multipart upload.
  await assertStagingCapacity(size, id);
  let storageUploadId;
  try {
    storageUploadId = await viaStorage(() => storage.createMultipartUpload({ key: objectKey, contentType }));
  } catch (err) {
    await uploadRepository.deleteReservation(id).catch(() => {}); // give the quota back
    throw err;
  }
  const row = await uploadRepository.activateReserved(id, storageUploadId);
  if (!row) {
    // The reservation was reaped as stale while we were talking to storage: discard what we created.
    await storage.abortMultipartUpload({ key: objectKey, uploadId: storageUploadId }).catch(() => {});
    throw new AppError(409, 'Upload session changed, please retry', { reason: 'conflict' });
  }
  return { upload: serialize(row, { completed: [], hashes: {} }), created: true };
}

/** Another request is mid-way through creating this session: wait for it instead of failing. */
async function settleInitiating(userId, upload) {
  if (upload.status !== 'initiating') return upload;
  const deadline = Date.now() + INITIATING_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(40);
    const fresh = await uploadRepository.findOwned(userId, upload.id);
    if (!fresh) break;
    if (fresh.status !== 'initiating') return fresh;
  }
  throw new AppError(409, 'The upload is still being set up. Please retry in a moment.', { reason: 'initiating' });
}

// ------------------------------------------------------------------ read / list / sign

async function getUpload(userId, id) {
  const upload = await getOwnedOrThrow(userId, id);
  if (upload.status === 'initiating') return serialize({ ...upload, status: 'uploading' }, { completed: [], hashes: {} });
  if (upload.status !== 'uploading') {
    const job = upload.status === 'completed' ? await stagingRepository.findByUploadId(upload.id) : null;
    return serialize(upload, { completed: [], hashes: {} }, job);
  }
  const state = await liveState(upload);
  if (!state) return serialize({ ...upload, status: 'expired' }, { completed: [], hashes: {} });
  await uploadRepository.touch(upload.id);
  return serialize(upload, state);
}

async function listUploads(userId) {
  const uploads = await uploadRepository.listByUser(userId);
  const jobs = await stagingRepository.findByUploadIds(uploads.filter((u) => u.status === 'completed').map((u) => u.id));
  return uploads.map((u) => serialize(u, undefined, jobs.get(u.id)));
}

/**
 * Hands out presigned PUT URLs. Each URL is bound to the part's exact byte length (and optionally its
 * SHA-256), and the SHA-256 the client claims for each part is recorded in the manifest.
 */
async function signParts(userId, id, parts) {
  const upload = await getOwnedOrThrow(userId, id);
  if (upload.status !== 'uploading') {
    throw new AppError(409, 'This upload is no longer accepting parts', { reason: 'not_active', status: upload.status });
  }
  const outOfRange = parts.filter((p) => p.partNumber < 1 || p.partNumber > upload.totalParts);
  if (outOfRange.length) {
    throw new AppError(400, `Part numbers must be between 1 and ${upload.totalParts}`, { reason: 'bad_part_number' });
  }

  await uploadRepository.upsertPartHashes(upload.id, parts);

  const { urlTtlSeconds } = config.upload;
  const strict = strictIntegrity();
  const signed = await viaStorage(() =>
    Promise.all(
      parts.map(async ({ partNumber, sha256 }) => ({
        partNumber,
        url: await storage.presignUploadPart({
          key: upload.objectKey,
          uploadId: upload.storageUploadId,
          partNumber,
          contentLength: partLength(partNumber, upload.sizeBytes, upload.partSizeBytes),
          sha256Hex: strict ? sha256 : undefined, // strict mode: storage itself rejects any other bytes
          expiresInSeconds: urlTtlSeconds,
        }),
      }))
    )
  );
  await uploadRepository.touch(upload.id);
  return { parts: signed, expiresInSeconds: urlTtlSeconds, expiresAt: new Date(Date.now() + urlTtlSeconds * 1000).toISOString() };
}

// ------------------------------------------------------------------ complete

/**
 * Verifies every part against what storage really holds, then assembles the object.
 * Safe to call repeatedly and concurrently: exactly one caller performs the finalization.
 */
async function complete(userId, id) {
  const upload = await getOwnedOrThrow(userId, id);
  if (upload.status === 'completed') return serialize(upload, undefined, await stagingRepository.findByUploadId(id));
  if (upload.status !== 'uploading' && upload.status !== 'completing') {
    throw new AppError(409, 'This upload was cancelled or has expired. Please start again.', {
      reason: 'not_active',
      status: upload.status,
    });
  }

  const claimed = await uploadRepository.claimForCompletion(id, config.upload.completeStaleSeconds);
  if (!claimed) {
    const fresh = await getOwnedOrThrow(userId, id);
    if (fresh.status === 'completed') return serialize(fresh, undefined, await stagingRepository.findByUploadId(id));
    if (fresh.status === 'completing') {
      throw new AppError(409, 'The upload is being finalized. Try again in a moment.', { reason: 'in_progress' });
    }
    throw new AppError(409, 'This upload is no longer active.', { reason: 'not_active', status: fresh.status });
  }

  let finalized = false;
  try {
    const result = await finalize(claimed);
    const row = await uploadRepository.markCompleted(id, result);
    finalized = true;
    const job = row ? await stagingRepository.findByUploadId(id).catch(() => null) : null;
    return serialize(row ?? { ...claimed, status: 'completed' }, undefined, job);
  } finally {
    if (!finalized) await uploadRepository.releaseClaim(id).catch((e) => console.error('releaseClaim failed:', e.message));
  }
}

/**
 * A COMPOSITE fingerprint of the part manifest: SHA-256 over the concatenated part-hash hex strings, in order.
 * It is NOT the SHA-256 of the video. Use `fileSha256` (computed from the stored bytes) when a real file hash is needed.
 */
const partManifestDigestOf = (upload, manifest) => {
  const hashes = [];
  for (let n = 1; n <= upload.totalParts; n++) {
    if (!manifest[n]) return null;
    hashes.push(manifest[n]);
  }
  return crypto.createHash('sha256').update(hashes.join('')).digest('hex');
};

async function finalize(upload) {
  const { objectKey: key, storageUploadId: uploadId } = upload;

  let parts;
  try {
    parts = await viaStorage(() => storage.listAllParts({ key, uploadId }));
  } catch (err) {
    if (storage.isNoSuchUpload(err)) return recoverFinishedObject(upload);
    throw err;
  }

  const manifest = await uploadRepository.getPartHashes(upload.id);
  const strict = strictIntegrity();
  const { missing, violations } = inspectParts(upload, parts, manifest, { strict });
  if (violations.length) await terminateForViolation(upload, violations);

  if (strict) {
    // Fail CLOSED: if storage does not report a SHA-256 for a part, a matching size proves nothing. Never complete on a guess.
    const unreported = parts
      .filter((p) => p.partNumber >= 1 && p.partNumber <= upload.totalParts && !p.checksumSha256)
      .map((p) => p.partNumber);
    if (unreported.length) {
      console.error('Storage did not report SHA-256 checksums in storage-checksum mode', { uploadId: upload.id, parts: unreported });
      throw new AppError(409, 'Storage did not report integrity checksums for this upload, so it cannot be proven intact. Please contact the operator.', {
        reason: 'integrity_unverifiable',
        parts: unreported,
      });
    }
  }

  // A part without a recorded SHA-256 was never properly announced by the client: send it again.
  const unhashed = [];
  for (let n = 1; n <= upload.totalParts; n++) if (!manifest[n] && !missing.includes(n)) unhashed.push(n);
  const missingParts = [...new Set([...missing, ...unhashed])].sort((a, b) => a - b);
  if (missingParts.length) {
    throw new AppError(409, `Upload is incomplete: ${missingParts.length} part(s) missing or damaged.`, {
      reason: 'incomplete',
      missingParts,
    });
  }

  let etag;
  try {
    ({ etag } = await viaStorage(() => storage.completeMultipartUpload({ key, uploadId, parts })));
  } catch (err) {
    if (storage.isNoSuchUpload(err)) return recoverFinishedObject(upload);
    throw err;
  }

  const head = await viaStorage(() => storage.headObject(key));
  if (!head || head.size !== upload.sizeBytes) {
    console.error('Assembled object size mismatch', { uploadId: upload.id, expected: upload.sizeBytes, actual: head?.size });
    throw new AppError(502, 'The stored file did not match the expected size. Please upload again.', {
      reason: 'size_mismatch',
    });
  }
  return {
    etag: head.etag || etag,
    digest: partManifestDigestOf(upload, manifest),
    // strict: storage proved every part (checksum signed in + reported back + equal to the manifest). Otherwise the
    // bytes are unproven until the read-back verification confirms them.
    integrity: strict ? { state: 'verified', method: 'storage-checksum' } : { state: 'pending' },
  };
}

/**
 * The multipart upload is gone. If the finished object exists with the right size, a previous
 * "complete" succeeded in storage but its answer was lost (crash / network): finish the bookkeeping.
 */
async function recoverFinishedObject(upload) {
  const head = await viaStorage(() => storage.headObject(upload.objectKey));
  if (head && head.size === upload.sizeBytes) {
    return { etag: head.etag, digest: partManifestDigestOf(upload, await uploadRepository.getPartHashes(upload.id)) };
  }
  throw new AppError(409, 'The upload session no longer exists in storage. Please start again.', {
    reason: 'not_active',
    status: 'expired',
  });
}

// ------------------------------------------------------------------ staging retry

/** Owner-triggered retry for NVMe staging that FAILED or is waiting for space/backoff. The R2 upload is never touched. */
async function retryStaging(userId, id) {
  const upload = await getOwnedOrThrow(userId, id);
  const job = await stagingRepository.requestRetry(upload.id);
  if (!job) throw new AppError(409, 'There is no staging job that can be retried right now', { reason: 'not_retryable' });
  return serialize(upload, undefined, job);
}

// ------------------------------------------------------------------ abort

async function abort(userId, id) {
  const upload = await getOwnedOrThrow(userId, id);
  if (upload.status === 'completed') {
    throw new AppError(409, 'A completed upload cannot be cancelled.', { reason: 'already_completed' });
  }
  if (upload.status === 'aborted' || upload.status === 'expired') return serialize(upload);
  if (upload.status === 'initiating' || upload.status === 'completing') {
    throw new AppError(409, 'The upload is being set up or finalized. Try again in a moment.', { reason: 'in_progress' });
  }

  const marked = await uploadRepository.endSession(id, 'aborted', 'user_cancelled', ['uploading']);
  if (!marked) {
    const fresh = await getOwnedOrThrow(userId, id);
    if (fresh.status === 'completed') {
      throw new AppError(409, 'A completed upload cannot be cancelled.', { reason: 'already_completed' });
    }
    if (fresh.status === 'completing') {
      throw new AppError(409, 'The upload is being finalized.', { reason: 'in_progress' });
    }
    return serialize(fresh);
  }

  try {
    await viaStorage(() => storage.abortMultipartUpload({ key: upload.objectKey, uploadId: upload.storageUploadId }));
  } catch (err) {
    await uploadRepository.reopenAborted(id).catch(() => {}); // storage still holds the parts: stay retryable
    throw err;
  }
  return serialize(marked);
}

// ------------------------------------------------------------------ maintenance (run by uploadMaintenance)

/** Idle sessions (no activity for UPLOAD_SESSION_TTL_HOURS) are expired and their stored parts freed. */
async function expireStaleUploads() {
  const { sessionTtlSeconds } = config.upload;
  const stale = await uploadRepository.findStale(sessionTtlSeconds);
  let expired = 0;
  for (const upload of stale) {
    const row = await uploadRepository.expireIfStale(upload.id, sessionTtlSeconds);
    if (!row) continue; // became active again
    expired++;
    await storage
      .abortMultipartUpload({ key: upload.objectKey, uploadId: upload.storageUploadId })
      .catch((e) => console.error('Could not abort expired upload in storage:', e.message));
  }
  return expired;
}

/** Reservations whose creator died before reaching storage would hold quota forever: release them. */
async function reapStaleInitiating() {
  return uploadRepository.deleteStaleInitiating(config.upload.initiatingStaleSeconds);
}

/**
 * Sessions stuck in 'completing' (the server died mid-finalization). Before deciding anything, ask storage
 * whether the final object already exists:
 *   object present, right size  -> the finalization really succeeded: record it (recovered)
 *   object present, wrong size  -> delete the bad object and retire the session
 *   no object, parts still held -> hand the session back to the client (resumable), or expire it if it is
 *                                  past the idle limit
 *   no object, nothing held     -> expire
 * The takeover is atomic, so a sweeper and a live client can never both act on the same session.
 */
async function recoverStuckCompleting() {
  const { completeStaleSeconds, sessionTtlSeconds } = config.upload;
  const stuck = await uploadRepository.findStuckCompleting(completeStaleSeconds);
  const result = { recovered: 0, released: 0, expired: 0 };

  for (const seen of stuck) {
    const upload = await uploadRepository.takeOverStaleCompleting(seen.id, completeStaleSeconds);
    if (!upload) continue; // someone else (client or another sweeper) got there first
    const idleSeconds = (Date.now() - new Date(seen.updatedAt).getTime()) / 1000;
    try {
      const head = await storage.headObject(upload.objectKey);
      if (head && head.size === upload.sizeBytes) {
        const digest = partManifestDigestOf(upload, await uploadRepository.getPartHashes(upload.id));
        await uploadRepository.markCompleted(upload.id, { etag: head.etag, digest });
        result.recovered++;
        continue;
      }
      if (head) {
        await storage.deleteObject(upload.objectKey);
        await uploadRepository.endSession(upload.id, 'expired', 'final_object_size_mismatch', ['completing']);
        result.expired++;
        continue;
      }
      let partsHeld = true;
      try {
        await storage.listAllParts({ key: upload.objectKey, uploadId: upload.storageUploadId });
      } catch (err) {
        if (!storage.isNoSuchUpload(err)) throw err;
        partsHeld = false;
      }
      if (!partsHeld) {
        await uploadRepository.endSession(upload.id, 'expired', 'completing_storage_session_missing', ['completing']);
        result.expired++;
      } else if (idleSeconds > sessionTtlSeconds) {
        await storage.abortMultipartUpload({ key: upload.objectKey, uploadId: upload.storageUploadId });
        await uploadRepository.endSession(upload.id, 'expired', 'stale_completing', ['completing']);
        result.expired++;
      } else {
        await uploadRepository.releaseClaim(upload.id);
        result.released++;
      }
    } catch (err) {
      // Leave it in 'completing': the takeover refreshed its clock, so the next sweep retries it.
      console.error('Recovery of stuck upload failed:', { uploadId: upload.id, message: err.message });
    }
  }
  return result;
}

/**
 * Background audit of what is ACTUALLY stored (second layer behind the signed byte length): any part
 * larger than allowed ends the session and frees everything it stored.
 */
async function enforceByteLimits() {
  const due = await uploadRepository.findForByteCheck(config.upload.byteCheckIntervalSeconds);
  let terminated = 0;
  for (const upload of due) {
    try {
      const stored = await storage.listAllParts({ key: upload.objectKey, uploadId: upload.storageUploadId });
      const { violations } = inspectParts(upload, stored);
      if (violations.length) {
        await terminateForViolation(upload, violations).catch((e) => { if (!(e instanceof AppError)) throw e; });
        terminated++;
      } else {
        await uploadRepository.markBytesChecked(upload.id);
      }
    } catch (err) {
      if (storage.isNoSuchUpload(err)) {
        await uploadRepository.endSession(upload.id, 'expired', 'storage_session_missing');
      } else {
        console.error('Byte audit failed:', { uploadId: upload.id, message: err.message });
      }
    }
  }
  return terminated;
}

module.exports = {
  initiate, getUpload, listUploads, signParts, complete, abort, retryStaging,
  expireStaleUploads, reapStaleInitiating, recoverStuckCompleting, enforceByteLimits,
  sanitizeFilename, inspectParts,
};
