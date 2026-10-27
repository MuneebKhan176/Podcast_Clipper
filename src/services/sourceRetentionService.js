'use strict';

const config = require('../config/env');
const uploadRepository = require('../repositories/uploadRepository');
const storage = require('./storageService');
const { AppError } = require('../utils/errors');
const { SOURCE_PREFIX } = require('../utils/storageLayout');
const integrityService = require('./integrityService');

// ---------------------------------------------------------------------------------------------
// Source retention. The raw upload is large and, once the processing pipeline has produced and VERIFIED
// its outputs, no longer needed. The pipeline (a later phase) calls these functions:
//
//   setProcessingState(id, 'queued' | 'processing' | 'failed')   - a source in any of these is NEVER deleted
//   recordProcessingSuccess(id, [{ key, sizeBytes }])            - verifies every output object exists in storage,
//                                                                  records them, and only then schedules deletion
//   deleteProcessedSources()                                     - the sweep that deletes (with retries)
//
// Safety layers: (1) outputs are checked in storage first, (2) the DB CHECK constraint forbids scheduling a
// deletion without verified outputs, (3) the sweep only claims rows that satisfy that same condition, (4) it
// refuses to touch anything outside the uploads/ prefix, (5) the lifecycle safety net only targets uploads/.
// ---------------------------------------------------------------------------------------------

const PROCESSING_STATES = ['queued', 'processing', 'failed'];

async function setProcessingState(uploadId, state) {
  if (!PROCESSING_STATES.includes(state)) {
    throw new RangeError(`state must be one of ${PROCESSING_STATES.join(', ')} (success goes through recordProcessingSuccess)`);
  }
  // 'queued' / 'processing' consume the bytes: they must be independently verified first (the database enforces it too).
  if (state !== 'failed') await integrityService.assertSourceVerified(uploadId);
  const row = await uploadRepository.setProcessingState(uploadId, state);
  if (!row) throw new AppError(409, 'Upload not found, not completed, or already processed', { reason: 'not_updatable' });
  return row;
}

/** Verifies the outputs really exist, records them, and schedules the source for deletion. */
async function recordProcessingSuccess(uploadId, outputs) {
  const upload = await uploadRepository.findById(uploadId);
  if (!upload || upload.status !== 'completed') {
    throw new AppError(409, 'Upload not found or not completed', { reason: 'not_updatable' });
  }
  await integrityService.assertSourceVerified(uploadId); // outputs derived from unverified bytes prove nothing
  if (!Array.isArray(outputs) || outputs.length === 0) {
    throw new AppError(400, 'At least one verified output is required before the source can be deleted', { reason: 'no_outputs' });
  }

  const verified = [];
  for (const output of outputs) {
    if (typeof output?.key !== 'string' || !output.key) throw new AppError(400, 'Every output needs a key', { reason: 'bad_output' });
    if (output.key.startsWith(SOURCE_PREFIX) || output.key === upload.objectKey) {
      throw new AppError(400, 'An output may not live in the source area', { reason: 'bad_output', key: output.key });
    }
    const head = await storage.headObject(output.key);
    if (!head || head.size <= 0 || (output.sizeBytes !== undefined && head.size !== output.sizeBytes)) {
      throw new AppError(409, `Output ${output.key} is missing or has the wrong size; the source is kept`, {
        reason: 'output_not_verified',
        key: output.key,
      });
    }
    verified.push({ key: output.key, sizeBytes: head.size });
  }

  const row = await uploadRepository.recordProcessingSuccess(uploadId, verified);
  if (!row) throw new AppError(409, 'Upload was already processed or its source is already being removed', { reason: 'not_updatable' });
  return row;
}

const backoffSeconds = (attempts) =>
  Math.min(config.retention.deleteMaxBackoffSeconds, 60 * 2 ** Math.max(0, attempts - 1));

/**
 * Deletes due sources. A failed deletion is recorded and retried later with exponential backoff (capped),
 * forever, until it succeeds. Success means the object is verifiably gone.
 */
async function deleteProcessedSources() {
  const result = { deleted: 0, failed: 0, requeued: 0 };
  result.requeued = await uploadRepository.recoverStuckDeleting(config.retention.deletingStaleSeconds);

  const claimed = await uploadRepository.claimDeletions(config.retention.deleteBatch);
  for (const upload of claimed) {
    try {
      if (!upload.objectKey.startsWith(SOURCE_PREFIX)) {
        throw new Error(`refusing to delete ${upload.objectKey}: outside ${SOURCE_PREFIX}`);
      }
      await storage.deleteObject(upload.objectKey);
      if (await storage.headObject(upload.objectKey)) throw new Error('object still exists after delete');
      await uploadRepository.markSourceDeleted(upload.id);
      result.deleted++;
    } catch (err) {
      console.error('Source deletion failed (will retry):', { uploadId: upload.id, attempts: upload.deleteAttempts, message: err.message });
      await uploadRepository.scheduleDeleteRetry(upload.id, err.message, backoffSeconds(upload.deleteAttempts));
      result.failed++;
    }
  }
  return result;
}

module.exports = { setProcessingState, recordProcessingSuccess, deleteProcessedSources, backoffSeconds };
