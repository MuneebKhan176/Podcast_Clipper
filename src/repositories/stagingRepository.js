'use strict';

const { pool, withTransaction } = require('../config/db');

const COLUMNS = `id, upload_id, object_key, expected_size_bytes, expected_sha256, status, attempts, last_error, last_error_code,
  next_attempt_at, lease_owner, lease_expires_at, reserved_bytes, capacity_info, final_path, staged_bytes,
  created_at, updated_at, started_at, completed_at`;

// Working states: a worker owns the job and (from QUEUED on) it may hold a byte reservation.
// `attempts` counts claims that did real work; a job that keeps crashing workers therefore still ends in FAILED.
const WORKING = `('CHECKING_SPACE', 'QUEUED', 'DOWNLOADING', 'VERIFYING')`;
const WAITING = `('PENDING', 'RETRY_WAIT', 'REJECTED_INSUFFICIENT_SPACE')`;
const RESERVING = `('QUEUED', 'DOWNLOADING', 'VERIFYING')`;

const CAPACITY_LOCK_KEY = 'staging-capacity';

function toJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    uploadId: row.upload_id,
    objectKey: row.object_key,
    expectedSizeBytes: Number(row.expected_size_bytes),
    expectedSha256: row.expected_sha256,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    lastErrorCode: row.last_error_code,
    nextAttemptAt: row.next_attempt_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    reservedBytes: Number(row.reserved_bytes),
    capacityInfo: row.capacity_info,
    finalPath: row.final_path, // relative to the staging root; internal only
    stagedBytes: row.staged_bytes === null ? null : Number(row.staged_bytes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}
const one = (result) => toJob(result.rows[0]);
const trunc = (message) => String(message ?? '').slice(0, 500);

// ------------------------------------------------------------------ the automatic trigger

/**
 * Creates the ONE staging job for a verified upload. Idempotent (UNIQUE(upload_id) + ON CONFLICT DO NOTHING), so
 * duplicate verification events, retries and the reconcile sweep can never create a second job.
 * Called by the repository functions that record "R2 verified", INSIDE their transaction.
 * Returns true when this call created the job.
 */
async function enqueueForUpload(upload, executor = pool) {
  const res = await executor.query(
    `INSERT INTO staging_jobs (upload_id, object_key, expected_size_bytes, expected_sha256)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (upload_id) DO NOTHING`,
    [upload.id, upload.objectKey, upload.sizeBytes, upload.fileSha256 ?? null]);
  return res.rowCount === 1;
}

/**
 * Safety net (run by the worker): enqueue every verified upload that has no job. Covers uploads verified before this
 * feature existed and anything a crash could have skipped. Never touches uploads whose source is gone.
 */
async function enqueueMissingVerified(limit = 200, executor = pool) {
  const res = await executor.query(
    `INSERT INTO staging_jobs (upload_id, object_key, expected_size_bytes, expected_sha256)
     SELECT u.id, u.object_key, u.size_bytes, u.file_sha256
       FROM uploads u
      WHERE u.status = 'completed' AND u.integrity_state = 'verified' AND u.source_state <> 'deleted'
        AND NOT EXISTS (SELECT 1 FROM staging_jobs j WHERE j.upload_id = u.id)
      ORDER BY u.completed_at
      LIMIT $1
     ON CONFLICT (upload_id) DO NOTHING`, [limit]);
  return res.rowCount;
}

// ------------------------------------------------------------------ lookups

async function findByUploadId(uploadId, executor = pool) {
  return one(await executor.query(`SELECT ${COLUMNS} FROM staging_jobs WHERE upload_id = $1`, [uploadId]));
}

async function findById(id, executor = pool) {
  return one(await executor.query(`SELECT ${COLUMNS} FROM staging_jobs WHERE id = $1`, [id]));
}

/** Map of uploadId -> job, for serializing lists of uploads. */
async function findByUploadIds(uploadIds, executor = pool) {
  if (!uploadIds.length) return new Map();
  const { rows } = await executor.query(`SELECT ${COLUMNS} FROM staging_jobs WHERE upload_id = ANY($1::uuid[])`, [uploadIds]);
  return new Map(rows.map((r) => [r.upload_id, toJob(r)]));
}

// ------------------------------------------------------------------ claiming and leases

/**
 * Atomically claims up to `limit` due jobs for `workerId`. FOR UPDATE SKIP LOCKED means two workers can never take
 * the same row. The claim releases any reservation (it is re-acquired, under the capacity lock, by the worker).
 */
async function claimNext(workerId, leaseSeconds, limit = 1, executor = pool) {
  const { rows } = await executor.query(
    `UPDATE staging_jobs
        SET status = 'CHECKING_SPACE', lease_owner = $1, lease_expires_at = now() + make_interval(secs => $2),
            reserved_bytes = 0, started_at = COALESCE(started_at, now()), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM staging_jobs
         WHERE status IN ${WAITING} AND next_attempt_at <= now()
         ORDER BY next_attempt_at, created_at
         LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}`, [workerId, leaseSeconds, limit]);
  return rows.map(toJob);
}

/** Extends the lease. False means the lease was lost (expired and recovered, or taken): the worker must stop. */
async function heartbeat(id, workerId, leaseSeconds, executor = pool) {
  const res = await executor.query(
    `UPDATE staging_jobs SET lease_expires_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING}`, [id, workerId, leaseSeconds]);
  return res.rowCount === 1;
}

/**
 * Jobs whose worker stopped heartbeating (process crash, EC2 restart) go back to the queue with their reservation
 * released. A job that already used its attempts becomes FAILED instead (a poison job cannot crash-loop forever).
 * Safe to run from any worker, any time: only expired leases are touched. Returns the recovered jobs so the caller can
 * clean their temp files.
 */
async function recoverExpiredLeases(maxAttempts, executor = pool) {
  const { rows } = await executor.query(
    `UPDATE staging_jobs
        SET status = CASE WHEN attempts >= $1 THEN 'FAILED' ELSE 'PENDING' END,
            lease_owner = NULL, lease_expires_at = NULL, reserved_bytes = 0, next_attempt_at = now(),
            last_error = CASE WHEN attempts >= $1 THEN 'worker lease expired repeatedly; retry limit reached'
                              ELSE 'worker lease expired (worker crashed or restarted); job re-queued' END,
            last_error_code = CASE WHEN attempts >= $1 THEN 'RETRIES_EXHAUSTED' ELSE 'LEASE_EXPIRED' END
      WHERE status IN ${WORKING} AND lease_expires_at < now()
      RETURNING ${COLUMNS}`, [maxAttempts]);
  return rows.map(toJob);
}

// ------------------------------------------------------------------ capacity (see stagingCapacityService)

/** Serializes every capacity decision in the whole service. Call inside a transaction. */
async function lockCapacity(client) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CAPACITY_LOCK_KEY]);
}

/** Jobs that currently hold a reservation AND whose worker is alive (a stale lease never pins disk forever). */
async function listLiveReservations(executor = pool) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM staging_jobs
      WHERE reserved_bytes > 0 AND status IN ${RESERVING} AND lease_expires_at > now()`);
  return rows.map(toJob);
}

async function markQueued(id, workerId, { reservedBytes, capacityInfo }, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs SET status = 'QUEUED', reserved_bytes = $3, capacity_info = $4::jsonb, last_error = NULL, last_error_code = NULL
      WHERE id = $1 AND lease_owner = $2 AND status = 'CHECKING_SPACE' RETURNING ${COLUMNS}`,
    [id, workerId, reservedBytes, JSON.stringify(capacityInfo ?? null)]));
}

/** Not enough NVMe space: the R2 source is untouched, the job waits and is retried automatically. */
async function markRejectedSpace(id, workerId, { message, capacityInfo, retryInSeconds }, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'REJECTED_INSUFFICIENT_SPACE', reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL,
            attempts = GREATEST(attempts - 1, 0), -- waiting for disk is not a failed attempt
            last_error = $3, last_error_code = 'INSUFFICIENT_SPACE', capacity_info = $4::jsonb,
            next_attempt_at = now() + make_interval(secs => $5)
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING} RETURNING ${COLUMNS}`,
    [id, workerId, trunc(message), JSON.stringify(capacityInfo ?? null), retryInSeconds]));
}

// ------------------------------------------------------------------ worker transitions (all lease-guarded)

async function markDownloading(id, workerId, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs SET status = 'DOWNLOADING'
      WHERE id = $1 AND lease_owner = $2 AND status = 'QUEUED' RETURNING ${COLUMNS}`, [id, workerId]));
}

async function markVerifying(id, workerId, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs SET status = 'VERIFYING'
      WHERE id = $1 AND lease_owner = $2 AND status = 'DOWNLOADING' RETURNING ${COLUMNS}`, [id, workerId]));
}

/**
 * COMPLETED, in one transaction with recording the verified whole-file SHA-256 on the upload (when R2 verification
 * did not produce one). Only reachable after the final file exists and every check passed.
 */
async function markCompleted(id, workerId, { finalPath, stagedBytes, sha256 }, executor) {
  const run = async (client) => {
    const job = one(await client.query(
      `UPDATE staging_jobs
          SET status = 'COMPLETED', final_path = $3, staged_bytes = $4, expected_sha256 = COALESCE(expected_sha256, $5),
              reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL, completed_at = now(),
              last_error = NULL, last_error_code = NULL
        WHERE id = $1 AND lease_owner = $2 AND status IN ('CHECKING_SPACE', 'VERIFYING') RETURNING ${COLUMNS}`,
      [id, workerId, finalPath, stagedBytes, sha256]));
    if (job) {
      await client.query('UPDATE uploads SET file_sha256 = $2 WHERE id = $1 AND file_sha256 IS NULL', [job.uploadId, sha256]);
    }
    return job;
  };
  return executor ? run(executor) : withTransaction(run);
}

/** Transient failure: wait, then retry (the temp file is removed and the download restarts from R2). */
async function scheduleRetry(id, workerId, { message, code, backoffSeconds }, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'RETRY_WAIT', reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL,
            last_error = $3, last_error_code = $4, next_attempt_at = now() + make_interval(secs => $5)
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING} RETURNING ${COLUMNS}`,
    [id, workerId, trunc(message), code ?? null, backoffSeconds]));
}

async function markFailed(id, workerId, { message, code }, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'FAILED', reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL,
            last_error = $3, last_error_code = $4
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING} RETURNING ${COLUMNS}`,
    [id, workerId, trunc(message), code ?? null]));
}

async function markCancelled(id, workerId, { message, code }, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'CANCELLED', reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL,
            last_error = $3, last_error_code = $4
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING} RETURNING ${COLUMNS}`,
    [id, workerId, trunc(message), code ?? null]));
}

/** Graceful shutdown: hand the job straight back to the queue (the interrupted attempt is not counted). */
async function releaseForShutdown(id, workerId, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'PENDING', reserved_bytes = 0, lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = now(),
            attempts = GREATEST(attempts - 1, 0), -- the interrupted attempt is not counted
            last_error = 'worker shut down; job re-queued', last_error_code = 'SHUTDOWN'
      WHERE id = $1 AND lease_owner = $2 AND status IN ${WORKING} RETURNING ${COLUMNS}`, [id, workerId]));
}

/** User/operator retry of a job that is FAILED or waiting for space/backoff. Resets the attempt counter. */
async function requestRetry(uploadId, executor = pool) {
  return one(await executor.query(
    `UPDATE staging_jobs
        SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL, last_error_code = NULL
      WHERE upload_id = $1 AND status IN ('FAILED', 'REJECTED_INSUFFICIENT_SPACE', 'RETRY_WAIT') RETURNING ${COLUMNS}`,
    [uploadId]));
}

// ------------------------------------------------------------------ reconciliation helpers

async function findByIds(ids, executor = pool) {
  if (!ids.length) return new Map();
  const { rows } = await executor.query(`SELECT ${COLUMNS} FROM staging_jobs WHERE upload_id = ANY($1::uuid[])`, [ids]);
  return new Map(rows.map((r) => [r.upload_id, toJob(r)]));
}

module.exports = {
  enqueueForUpload, enqueueMissingVerified,
  findByUploadId, findById, findByUploadIds, findByIds,
  claimNext, heartbeat, recoverExpiredLeases,
  lockCapacity, listLiveReservations, markQueued, markRejectedSpace,
  markDownloading, markVerifying, markCompleted, scheduleRetry, markFailed, markCancelled, releaseForShutdown, requestRetry,
};
