'use strict';

const fs = require('fs');
const config = require('../config/env');
const { withTransaction } = require('../config/db');
const stagingRepository = require('../repositories/stagingRepository');
const paths = require('../utils/stagingPaths');

// ---------------------------------------------------------------------------------------------
// Capacity = what the NVMe filesystem REALLY has free (statfs "available to unprivileged users", never the disk's
// total size), minus the safety margin, minus the part of every live reservation that has not been written yet.
//
//   usable = fsAvailable - safetyMargin - sum(outstanding reservations)
//   outstanding(job) = reserved_bytes - bytes of that job already on disk   (those bytes are already gone from fsAvailable)
//
// Reservations live on the staging_jobs row (reserved_bytes), so claiming space and moving the job to QUEUED is ONE
// atomic UPDATE, serialized across all workers by a Postgres advisory lock. A reservation whose worker lease expired is
// ignored, so a crashed job can never pin disk forever.
// ---------------------------------------------------------------------------------------------

/** Real filesystem availability of the staging volume. Replaceable in tests. */
async function defaultProbe() {
  const s = await fs.promises.statfs(config.staging.root);
  return Number(s.bavail) * Number(s.bsize);
}
let probe = defaultProbe;
function setAvailableBytesProbe(fn) { probe = fn || defaultProbe; } // tests only

const availableBytes = () => probe();

async function bytesOnDisk(job) {
  let best = 0;
  for (const file of [paths.partPath(job.uploadId), paths.finalPath(job.uploadId)]) {
    try { best = Math.max(best, (await fs.promises.stat(file)).size); } catch { /* not there */ }
  }
  return best;
}

async function outstandingReservedBytes(executor) {
  const jobs = await stagingRepository.listLiveReservations(executor);
  let total = 0;
  for (const job of jobs) total += Math.max(0, job.reservedBytes - Math.min(job.reservedBytes, await bytesOnDisk(job)));
  return total;
}

async function snapshot(requiredBytes, executor) {
  const available = await availableBytes();
  const outstanding = await outstandingReservedBytes(executor);
  const margin = config.staging.safetyMarginBytes;
  return {
    requiredBytes,
    availableBytes: available,
    safetyMarginBytes: margin,
    reservedOutstandingBytes: outstanding,
    usableBytes: available - margin - outstanding,
  };
}

/**
 * Pre-upload check (advisory: nothing is reserved). Rejects a file that could not be staged right now, before the user
 * spends time uploading it. Returns { ok, ...snapshot }. Always ok when staging is switched off (test env only).
 */
async function checkForNewUpload(sizeBytes) {
  if (!config.staging.enabled) return { ok: true };
  const info = await snapshot(sizeBytes);
  return { ok: info.requiredBytes <= info.usableBytes, ...info };
}

/**
 * Authoritative check + reservation for a job the worker owns (state CHECKING_SPACE): under the capacity lock it
 * re-reads the REAL filesystem and the live reservations, and either reserves the bytes (job -> QUEUED) or reports why not.
 * Returns { ok: true, job } | { ok: false, info } | { ok: 'lost' } when the job is no longer ours.
 */
async function reserve(job, workerId) {
  return withTransaction(async (client) => {
    await stagingRepository.lockCapacity(client);
    const info = await snapshot(job.expectedSizeBytes, client);
    if (info.requiredBytes > info.usableBytes) return { ok: false, info };
    const queued = await stagingRepository.markQueued(job.id, workerId, { reservedBytes: job.expectedSizeBytes, capacityInfo: info }, client);
    return queued ? { ok: true, job: queued, info } : { ok: 'lost' };
  });
}

module.exports = { availableBytes, checkForNewUpload, reserve, snapshot, setAvailableBytesProbe, outstandingReservedBytes };
