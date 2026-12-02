'use strict';

const { pool, withTransaction } = require('../config/db');
const config = require('../config/env');
const stagingRepository = require('./stagingRepository');

const COLUMNS = `id, user_id, fingerprint, original_filename, content_type, size_bytes, part_size_bytes,
  total_parts, object_key, storage_upload_id, status, etag, created_at, updated_at, completed_at,
  end_reason, part_manifest_digest, file_sha256, integrity_state, integrity_method, integrity_verified_at,
  integrity_attempts, integrity_next_at, integrity_last_error, processing_state, outputs, outputs_verified_at, processed_at,
  source_state, source_deleted_at, delete_attempts, delete_next_at, delete_last_error`;

const ACTIVE = `('initiating', 'uploading', 'completing')`;
// Bytes that count against quotas: everything in flight, plus finished sources that still exist in storage.
const COUNTED = `(status IN ${ACTIVE} OR (status = 'completed' AND source_state <> 'deleted'))`;

function toUpload(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    fingerprint: row.fingerprint,
    filename: row.original_filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes), // bigint arrives as a string; files are far below 2^53
    partSizeBytes: Number(row.part_size_bytes),
    totalParts: row.total_parts,
    objectKey: row.object_key,
    storageUploadId: row.storage_upload_id,
    status: row.status,
    etag: row.etag,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    endReason: row.end_reason,
    partManifestDigest: row.part_manifest_digest, // composite of the part hashes; NOT a SHA-256 of the file
    fileSha256: row.file_sha256, // real SHA-256 of the stored bytes (null until computed)
    integrityState: row.integrity_state,
    integrityMethod: row.integrity_method,
    integrityVerifiedAt: row.integrity_verified_at,
    integrityAttempts: row.integrity_attempts,
    integrityNextAt: row.integrity_next_at,
    integrityLastError: row.integrity_last_error,
    processingState: row.processing_state,
    outputs: row.outputs,
    outputsVerifiedAt: row.outputs_verified_at,
    processedAt: row.processed_at,
    sourceState: row.source_state,
    sourceDeletedAt: row.source_deleted_at,
    deleteAttempts: row.delete_attempts,
    deleteNextAt: row.delete_next_at,
    deleteLastError: row.delete_last_error,
  };
}
const one = (result) => toUpload(result.rows[0]);

// ------------------------------------------------------------------ atomic reservation

/**
 * Reserves an upload slot AND its bytes in ONE transaction, serialized with advisory locks:
 *   lock(user) -> idempotency lookups -> lock(service) -> count/sum -> insert.
 * Because the check and the insert happen under the same locks, concurrent initiations can never
 * overshoot the active-upload limit or the per-user / service-wide byte quotas.
 * Lock order is always user -> service, so it cannot deadlock.
 *
 * Returns { kind: 'completed' | 'existing' | 'reserved', upload } or { kind: 'rejected', reason, ... }.
 */
async function reserveSession(r, limits) {
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`upload-user:${r.userId}`]);

    const done = one(await client.query(
      `SELECT ${COLUMNS} FROM uploads
        WHERE user_id = $1 AND fingerprint = $2 AND status = 'completed' AND source_state <> 'deleted'
        ORDER BY completed_at DESC LIMIT 1`, [r.userId, r.fingerprint]));
    if (done) return { kind: 'completed', upload: done };

    const existing = one(await client.query(
      `SELECT ${COLUMNS} FROM uploads
        WHERE user_id = $1 AND fingerprint = $2 AND status IN ${ACTIVE}
        ORDER BY created_at DESC LIMIT 1`, [r.userId, r.fingerprint]));
    if (existing) return { kind: 'existing', upload: existing };

    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['upload-service']);
    const { rows } = await client.query(
      `SELECT count(*) FILTER (WHERE user_id = $1 AND status IN ${ACTIVE})::int AS active_count,
              coalesce(sum(size_bytes) FILTER (WHERE user_id = $1), 0) AS user_bytes,
              coalesce(sum(size_bytes), 0) AS service_bytes
         FROM uploads WHERE ${COUNTED}`, [r.userId]);
    const activeCount = rows[0].active_count;
    const userBytes = Number(rows[0].user_bytes);
    const serviceBytes = Number(rows[0].service_bytes);

    if (activeCount >= limits.maxActive) return { kind: 'rejected', reason: 'too_many_active_uploads', limit: limits.maxActive };
    if (userBytes + r.sizeBytes > limits.userQuotaBytes) {
      return { kind: 'rejected', reason: 'user_quota_exceeded', limit: limits.userQuotaBytes, used: userBytes };
    }
    if (serviceBytes + r.sizeBytes > limits.globalQuotaBytes) {
      return { kind: 'rejected', reason: 'service_quota_exceeded', limit: limits.globalQuotaBytes, used: serviceBytes };
    }

    const upload = one(await client.query(
      `INSERT INTO uploads
         (id, user_id, fingerprint, original_filename, content_type, size_bytes, part_size_bytes,
          total_parts, object_key, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'initiating')
       RETURNING ${COLUMNS}`,
      [r.id, r.userId, r.fingerprint, r.filename, r.contentType, r.sizeBytes, r.partSizeBytes, r.totalParts, r.objectKey]));
    return { kind: 'reserved', upload };
  });
}

async function activateReserved(id, storageUploadId, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET storage_upload_id = $2, status = 'uploading'
      WHERE id = $1 AND status = 'initiating' RETURNING ${COLUMNS}`, [id, storageUploadId]));
}

async function deleteReservation(id, executor = pool) {
  await executor.query(`DELETE FROM uploads WHERE id = $1 AND status = 'initiating'`, [id]);
}

/** Reservations whose creator crashed before reaching storage: free their quota. Returns how many. */
async function deleteStaleInitiating(staleSeconds, executor = pool) {
  const res = await executor.query(
    `DELETE FROM uploads WHERE status = 'initiating' AND updated_at < now() - make_interval(secs => $1)`, [staleSeconds]);
  return res.rowCount;
}

// ------------------------------------------------------------------ lookups

async function findOwned(userId, id, executor = pool) {
  return one(await executor.query(`SELECT ${COLUMNS} FROM uploads WHERE id = $1 AND user_id = $2`, [id, userId]));
}

async function findById(id, executor = pool) {
  return one(await executor.query(`SELECT ${COLUMNS} FROM uploads WHERE id = $1`, [id]));
}

async function listByUser(userId, limit = 50, executor = pool) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM uploads
      WHERE user_id = $1 AND status IN ('uploading', 'completing', 'completed')
      ORDER BY created_at DESC LIMIT $2`, [userId, limit]);
  return rows.map(toUpload);
}

/** Records activity so a session that is being used is never treated as stale. */
async function touch(id, executor = pool) {
  await executor.query(`UPDATE uploads SET updated_at = now() WHERE id = $1 AND status = 'uploading'`, [id]);
}

// ------------------------------------------------------------------ part-hash manifest

async function upsertPartHashes(uploadId, parts, executor = pool) {
  if (!parts.length) return;
  await executor.query(
    `INSERT INTO upload_part_hashes (upload_id, part_number, sha256)
       SELECT $1, p.n, p.h FROM unnest($2::int[], $3::text[]) AS p(n, h)
     ON CONFLICT (upload_id, part_number) DO UPDATE SET sha256 = EXCLUDED.sha256, updated_at = now()`,
    [uploadId, parts.map((p) => p.partNumber), parts.map((p) => p.sha256)]);
}

/** { partNumber: sha256hex } */
async function getPartHashes(uploadId, executor = pool) {
  const { rows } = await executor.query(
    'SELECT part_number, sha256 FROM upload_part_hashes WHERE upload_id = $1 ORDER BY part_number', [uploadId]);
  return Object.fromEntries(rows.map((r) => [r.part_number, r.sha256]));
}

// ------------------------------------------------------------------ completion claim

/**
 * Atomically takes the exclusive right to finalize. Only one caller can win; a claim abandoned by a
 * crashed server (older than staleSeconds) can be taken over.
 */
async function claimForCompletion(id, staleSeconds, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET status = 'completing', updated_at = now()
      WHERE id = $1
        AND (status = 'uploading'
             OR (status = 'completing' AND updated_at < now() - make_interval(secs => $2)))
      RETURNING ${COLUMNS}`, [id, staleSeconds]));
}

async function releaseClaim(id, executor = pool) {
  await executor.query(`UPDATE uploads SET status = 'uploading' WHERE id = $1 AND status = 'completing'`, [id]);
}

/**
 * `integrity` is { state: 'pending' } (a read-back must still confirm the bytes) or
 * { state: 'verified', method: 'storage-checksum' } (storage itself proved every part).
 */
async function markCompleted(id, { etag, digest, integrity = { state: 'pending' } }, executor) {
  const verified = integrity.state === 'verified';
  const run = async (client) => {
    const row = one(await client.query(
      `UPDATE uploads
          SET status = 'completed', etag = $2, part_manifest_digest = $3, completed_at = now(),
              integrity_state = $4, integrity_method = $5,
              integrity_verified_at = CASE WHEN $4 = 'verified' THEN now() ELSE NULL END
        WHERE id = $1 AND status = 'completing' RETURNING ${COLUMNS}`,
      [id, etag, digest ?? null, verified ? 'verified' : 'pending', verified ? integrity.method : null]));
    // AUTOMATIC STAGING TRIGGER (strict storage-checksum mode): storage already proved every part, so "R2 verified" is
    // recorded right here, and the staging job is created in the SAME transaction (all or nothing).
    if (row && verified) await enqueueStaging(row, client);
    return row;
  };
  return executor ? run(executor) : withTransaction(run);
}

/** Ends a live session (aborted / expired) and records why. Null if it was not in one of `from`. */
async function endSession(id, status, reason, from = ['uploading'], executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET status = $2, end_reason = $3 WHERE id = $1 AND status = ANY($4::text[])
      RETURNING ${COLUMNS}`, [id, status, reason, from]));
}

async function reopenAborted(id, executor = pool) {
  await executor.query(`UPDATE uploads SET status = 'uploading', end_reason = NULL WHERE id = $1 AND status = 'aborted'`, [id]);
}

// ------------------------------------------------------------------ housekeeping queries

async function findStale(ttlSeconds, limit = 100, executor = pool) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM uploads
      WHERE status = 'uploading' AND updated_at < now() - make_interval(secs => $1)
      ORDER BY updated_at LIMIT $2`, [ttlSeconds, limit]);
  return rows.map(toUpload);
}

/** Atomic and re-checks staleness, so a session that became active again is left alone. */
async function expireIfStale(id, ttlSeconds, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET status = 'expired', end_reason = 'idle_timeout'
      WHERE id = $1 AND status = 'uploading' AND updated_at < now() - make_interval(secs => $2)
      RETURNING ${COLUMNS}`, [id, ttlSeconds]));
}

async function findStuckCompleting(staleSeconds, limit = 100, executor = pool) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM uploads
      WHERE status = 'completing' AND updated_at < now() - make_interval(secs => $1)
      ORDER BY updated_at LIMIT $2`, [staleSeconds, limit]);
  return rows.map(toUpload);
}

/** Takes over an abandoned 'completing' session (refreshes its clock). Only one taker can win. */
async function takeOverStaleCompleting(id, staleSeconds, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET updated_at = now()
      WHERE id = $1 AND status = 'completing' AND updated_at < now() - make_interval(secs => $2)
      RETURNING ${COLUMNS}`, [id, staleSeconds]));
}

async function findForByteCheck(intervalSeconds, limit = 100, executor = pool) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM uploads
      WHERE status = 'uploading'
        AND (bytes_checked_at IS NULL OR bytes_checked_at < now() - make_interval(secs => $1))
      ORDER BY bytes_checked_at NULLS FIRST LIMIT $2`, [intervalSeconds, limit]);
  return rows.map(toUpload);
}

async function markBytesChecked(id, executor = pool) {
  await executor.query('UPDATE uploads SET bytes_checked_at = now() WHERE id = $1', [id]);
}

// ------------------------------------------------------------------ source retention

async function setProcessingState(id, state, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET processing_state = $2
      WHERE id = $1 AND status = 'completed' AND source_state = 'retained' AND processing_state <> 'succeeded'
      RETURNING ${COLUMNS}`, [id, state]));
}

/** Records verified outputs and schedules the source for deletion. The CHECK constraint backs this up. */
async function recordProcessingSuccess(id, outputs, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads
        SET processing_state = 'succeeded', outputs = $2::jsonb, outputs_verified_at = now(),
            processed_at = now(), source_state = 'delete_pending', delete_next_at = now()
      WHERE id = $1 AND status = 'completed' AND source_state = 'retained' AND processing_state <> 'succeeded'
      RETURNING ${COLUMNS}`, [id, JSON.stringify(outputs)]));
}

/** Atomically claims due deletions; SKIP LOCKED means concurrent sweeps never take the same row. */
async function claimDeletions(limit, executor = pool) {
  const { rows } = await executor.query(
    `UPDATE uploads SET source_state = 'deleting', delete_attempts = delete_attempts + 1
      WHERE id IN (
        SELECT id FROM uploads
         WHERE source_state = 'delete_pending' AND delete_next_at <= now()
           AND status = 'completed' AND processing_state = 'succeeded' AND outputs_verified_at IS NOT NULL
         ORDER BY delete_next_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}`, [limit]);
  return rows.map(toUpload);
}

async function markSourceDeleted(id, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET source_state = 'deleted', source_deleted_at = now(), delete_last_error = NULL
      WHERE id = $1 AND source_state = 'deleting' RETURNING ${COLUMNS}`, [id]));
}

async function scheduleDeleteRetry(id, error, backoffSeconds, executor = pool) {
  await executor.query(
    `UPDATE uploads SET source_state = 'delete_pending', delete_last_error = $2,
            delete_next_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND source_state = 'deleting'`, [id, String(error).slice(0, 500), backoffSeconds]);
}

/** A sweeper that crashed mid-delete leaves rows in 'deleting': put them back in the queue. */
async function recoverStuckDeleting(staleSeconds, executor = pool) {
  const res = await executor.query(
    `UPDATE uploads SET source_state = 'delete_pending', delete_next_at = now()
      WHERE source_state = 'deleting' AND updated_at < now() - make_interval(secs => $1)`, [staleSeconds]);
  return res.rowCount;
}

// ------------------------------------------------------------------ integrity verification

/** Creates the staging job for a just-verified upload (no-op when staging is not configured). Must run inside the caller's transaction. */
async function enqueueStaging(upload, client) {
  if (!config.staging.enabled) return false;
  if (upload.sourceState === 'deleted') return false;
  return stagingRepository.enqueueForUpload(upload, client);
}

/** Atomically claims completed-but-unverified uploads; SKIP LOCKED means two sweeps never verify the same one. */
async function claimForVerification(limit, executor = pool) {
  const { rows } = await executor.query(
    `UPDATE uploads SET integrity_state = 'verifying', integrity_attempts = integrity_attempts + 1
      WHERE id IN (
        SELECT id FROM uploads
         WHERE status = 'completed' AND integrity_state = 'pending' AND source_state <> 'deleted'
           AND (integrity_next_at IS NULL OR integrity_next_at <= now())
         ORDER BY integrity_next_at NULLS FIRST, completed_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}`, [limit]);
  return rows.map(toUpload);
}

async function markVerified(id, { method, fileSha256 }, executor) {
  const run = async (client) => {
    const row = one(await client.query(
      `UPDATE uploads SET integrity_state = 'verified', integrity_method = $2, file_sha256 = $3,
              integrity_verified_at = now(), integrity_last_error = NULL
        WHERE id = $1 AND integrity_state = 'verifying' RETURNING ${COLUMNS}`, [id, method, fileSha256]));
    // AUTOMATIC STAGING TRIGGER (read-back mode): "R2 verified" and the NVMe staging job are persisted in ONE
    // transaction, so a crash can never leave a verified upload without its job. Idempotent (UNIQUE(upload_id)).
    if (row) await enqueueStaging(row, client);
    return row;
  };
  return executor ? run(executor) : withTransaction(run);
}

/** The stored bytes do NOT match what the client attested: the copy is discarded and the quota freed. */
async function markIntegrityFailed(id, message, executor = pool) {
  return one(await executor.query(
    `UPDATE uploads SET status = 'expired', end_reason = 'integrity_failed', integrity_state = 'failed',
            integrity_last_error = $2
      WHERE id = $1 AND integrity_state = 'verifying' RETURNING ${COLUMNS}`, [id, String(message).slice(0, 500)]));
}

async function markUnverifiable(id, message, executor = pool) {
  await executor.query(
    `UPDATE uploads SET integrity_state = 'unverifiable', integrity_last_error = $2
      WHERE id = $1 AND integrity_state = 'verifying'`, [id, String(message).slice(0, 500)]);
}

async function scheduleVerificationRetry(id, error, backoffSeconds, executor = pool) {
  await executor.query(
    `UPDATE uploads SET integrity_state = 'pending', integrity_last_error = $2,
            integrity_next_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND integrity_state = 'verifying'`, [id, String(error).slice(0, 500), backoffSeconds]);
}

/** A verifier that died mid-read leaves rows in 'verifying': put them back in the queue. */
async function recoverStuckVerifying(staleSeconds, executor = pool) {
  const res = await executor.query(
    `UPDATE uploads SET integrity_state = 'pending', integrity_next_at = NULL
      WHERE status = 'completed' AND integrity_state = 'verifying'
        AND updated_at < now() - make_interval(secs => $1)`, [staleSeconds]);
  return res.rowCount;
}

async function setFileSha256(id, sha256, executor = pool) {
  await executor.query('UPDATE uploads SET file_sha256 = $2 WHERE id = $1', [id, sha256]);
}

// ------------------------------------------------------------------ what check:storage proved

async function upsertStorageVerification(v, executor = pool) {
  await executor.query(
    `INSERT INTO storage_verifications (account_id, bucket, endpoint, length_enforced, checksum_enforced, cors_ok, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (account_id, bucket, endpoint) DO UPDATE SET
       length_enforced = EXCLUDED.length_enforced, checksum_enforced = EXCLUDED.checksum_enforced,
       cors_ok = EXCLUDED.cors_ok, details = EXCLUDED.details, verified_at = now()`,
    [v.accountId, v.bucket, v.endpoint, v.lengthEnforced, v.checksumEnforced, v.corsOk ?? null, JSON.stringify(v.details ?? {})]);
}

async function getStorageVerification({ accountId, bucket, endpoint }, executor = pool) {
  const { rows } = await executor.query(
    `SELECT length_enforced, checksum_enforced, cors_ok, verified_at FROM storage_verifications
      WHERE account_id = $1 AND bucket = $2 AND endpoint = $3`, [accountId, bucket, endpoint]);
  const r = rows[0];
  return r ? { lengthEnforced: r.length_enforced, checksumEnforced: r.checksum_enforced, corsOk: r.cors_ok, verifiedAt: r.verified_at } : null;
}

module.exports = {
  claimForVerification, markVerified, markIntegrityFailed, markUnverifiable, scheduleVerificationRetry,
  recoverStuckVerifying, setFileSha256, upsertStorageVerification, getStorageVerification,
  reserveSession, activateReserved, deleteReservation, deleteStaleInitiating,
  findOwned, findById, listByUser, touch,
  upsertPartHashes, getPartHashes,
  claimForCompletion, releaseClaim, markCompleted, endSession, reopenAborted,
  findStale, expireIfStale, findStuckCompleting, takeOverStaleCompleting, findForByteCheck, markBytesChecked,
  setProcessingState, recordProcessingSuccess, claimDeletions, markSourceDeleted, scheduleDeleteRetry, recoverStuckDeleting,
};
