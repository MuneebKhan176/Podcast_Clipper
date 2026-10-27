'use strict';

const crypto = require('crypto');
const config = require('../config/env');
const uploadRepository = require('../repositories/uploadRepository');
const storage = require('./storageService');
const { AppError } = require('../utils/errors');
const { partLength } = require('../utils/uploadMath');

// ---------------------------------------------------------------------------------------------
// Integrity. A part hash recorded by the client is a CLAIM. It becomes proof only when something independent
// of the client has looked at the stored bytes:
//
//   read-back        (default) The server streams the assembled object back from storage, hashes every part range
//                    and compares it with the recorded hash. Works with any storage service. Also yields the real
//                    SHA-256 of the whole stored file (`fileSha256`).
//   storage-checksum Storage itself rejects altered bytes (the SHA-256 is signed into the URL) and reports each
//                    part's SHA-256 back; completion fails closed otherwise. Only allowed while
//                    `npm run check:storage` has recorded that THIS storage really does that.
//
// Until an upload is 'verified' it must not be processed: the pipeline entry points call assertSourceVerified,
// and a database CHECK constraint forbids processing_state other than none/failed on an unverified source.
// ---------------------------------------------------------------------------------------------

const hasFullManifest = (upload, manifest) => {
  for (let n = 1; n <= upload.totalParts; n++) if (!manifest[n]) return false;
  return true;
};

/**
 * Reads the stored object back range by range. Every part range is hashed on its own and compared with the
 * manifest; the same bytes also feed one running hash, which is the real SHA-256 of the whole file.
 * `fileSha256` is only meaningful when `mismatched` is empty.
 */
async function hashStoredObject(upload, manifest) {
  const whole = crypto.createHash('sha256');
  const mismatched = [];
  for (let n = 1; n <= upload.totalParts; n++) {
    const length = partLength(n, upload.sizeBytes, upload.partSizeBytes);
    const start = (n - 1) * upload.partSizeBytes;
    const part = crypto.createHash('sha256');
    let received = 0;
    const body = await storage.getObjectRange({ key: upload.objectKey, start, end: start + length - 1 });
    for await (const chunk of body) {
      part.update(chunk);
      whole.update(chunk);
      received += chunk.length;
    }
    if (received !== length || part.digest('hex') !== manifest[n]) mismatched.push(n);
  }
  return { fileSha256: whole.digest('hex'), mismatched };
}

const backoffSeconds = (attempts) => Math.min(config.integrity.maxBackoffSeconds, 30 * 2 ** Math.max(0, attempts - 1));

/**
 * Background pass: verify every completed upload that is not verified yet.
 *   match            -> verified (+ the real whole-file SHA-256)
 *   mismatch         -> the stored copy is DELETED, the upload is marked failed/expired and its quota freed; the user
 *                       must upload again (their next attempt starts a fresh session)
 *   object missing   -> failed (nothing to delete)
 *   storage trouble  -> retried later with backoff; never guessed
 *   no manifest      -> 'unverifiable' (legacy upload): flagged, never deleted, never trusted
 */
async function verifyCompletedUploads() {
  const result = { verified: 0, failed: 0, retried: 0, unverifiable: 0, requeued: 0 };
  result.requeued = await uploadRepository.recoverStuckVerifying(config.integrity.verifyingStaleSeconds);

  const claimed = await uploadRepository.claimForVerification(config.integrity.verifyBatch);
  for (const upload of claimed) {
    try {
      const manifest = await uploadRepository.getPartHashes(upload.id);
      if (!hasFullManifest(upload, manifest)) {
        await uploadRepository.markUnverifiable(upload.id, 'no complete part manifest');
        result.unverifiable++;
        continue;
      }
      const { fileSha256, mismatched } = await hashStoredObject(upload, manifest);
      if (mismatched.length) {
        console.error('Integrity check FAILED: stored bytes differ from the attested hashes', { uploadId: upload.id, parts: mismatched });
        await storage.deleteObject(upload.objectKey);
        await uploadRepository.markIntegrityFailed(upload.id, `stored bytes do not match the recorded hash for part(s) ${mismatched.join(', ')}`);
        result.failed++;
      } else {
        await uploadRepository.markVerified(upload.id, { method: 'read-back', fileSha256 });
        result.verified++;
      }
    } catch (err) {
      if (storage.isNoSuchKey(err)) {
        await uploadRepository.markIntegrityFailed(upload.id, 'the stored object is missing');
        result.failed++;
      } else {
        console.error('Integrity verification failed to run (will retry):', { uploadId: upload.id, message: err.message });
        await uploadRepository.scheduleVerificationRetry(upload.id, err.message, backoffSeconds(upload.integrityAttempts));
        result.retried++;
      }
    }
  }
  return result;
}

/**
 * A REAL SHA-256 of the whole stored file, for the moments that guarantee is required (e.g. publishing a checksum, or
 * a pipeline that must prove its input). Reads the file back, cross-checks every part against the manifest first, and
 * stores the result. `partManifestDigest` is NOT a substitute: it is a hash of the part-hash strings.
 */
async function computeFileSha256(uploadId) {
  const upload = await uploadRepository.findById(uploadId);
  if (!upload || upload.status !== 'completed' || upload.sourceState === 'deleted') {
    throw new AppError(409, 'Upload not found, not completed, or its source was deleted', { reason: 'not_available' });
  }
  if (upload.fileSha256) return upload.fileSha256;
  const manifest = await uploadRepository.getPartHashes(upload.id);
  if (!hasFullManifest(upload, manifest)) {
    throw new AppError(409, 'This upload has no part manifest, so its bytes cannot be cross-checked', { reason: 'unverifiable' });
  }
  const { fileSha256, mismatched } = await hashStoredObject(upload, manifest);
  if (mismatched.length) {
    throw new AppError(409, `Stored bytes do not match the attested hashes (part ${mismatched.join(', ')})`, { reason: 'integrity_mismatch' });
  }
  await uploadRepository.setFileSha256(upload.id, fileSha256);
  return fileSha256;
}

/** The gate every consumer of an upload's bytes must pass. */
async function assertSourceVerified(uploadId) {
  const upload = await uploadRepository.findById(uploadId);
  if (!upload || upload.status !== 'completed') {
    throw new AppError(409, 'Upload not found or not completed', { reason: 'not_available' });
  }
  if (upload.integrityState !== 'verified') {
    throw new AppError(409, `The upload's bytes are not verified yet (state: ${upload.integrityState})`, {
      reason: 'source_not_verified',
      integrityState: upload.integrityState,
    });
  }
  return upload;
}

/**
 * Startup gate for the strict mode. "storage-checksum" is only safe if THIS storage really enforces and reports
 * SHA-256 and signed lengths, which only a recorded `npm run check:storage` can establish. Fail closed.
 */
async function assertIntegrityModeAllowed() {
  if (config.integrity.mode !== 'storage-checksum') return { mode: config.integrity.mode };
  const fix = 'Run "npm run check:storage" against this bucket; it records whether storage enforces signed checksums. Or use UPLOAD_INTEGRITY_MODE=read-back.';
  const record = await uploadRepository.getStorageVerification({
    accountId: config.storage.accountId, bucket: config.storage.bucket, endpoint: config.storage.endpoint,
  });
  if (!record) throw new Error(`UPLOAD_INTEGRITY_MODE=storage-checksum refused: storage was never verified. ${fix}`);
  if (!record.checksumEnforced || !record.lengthEnforced) {
    throw new Error(`UPLOAD_INTEGRITY_MODE=storage-checksum refused: the last storage check showed storage does NOT enforce ${record.checksumEnforced ? 'signed lengths' : 'signed SHA-256 checksums'}. ${fix}`);
  }
  const ageDays = (Date.now() - new Date(record.verifiedAt).getTime()) / 86_400_000;
  if (ageDays > config.integrity.verificationMaxAgeDays) {
    throw new Error(`UPLOAD_INTEGRITY_MODE=storage-checksum refused: the storage check is ${Math.floor(ageDays)} days old. ${fix}`);
  }
  return { mode: 'storage-checksum', verifiedAt: record.verifiedAt };
}

module.exports = {
  verifyCompletedUploads, computeFileSha256, assertSourceVerified, assertIntegrityModeAllowed, hashStoredObject, backoffSeconds,
};
