'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config/env');

const MARKER_NAME = '.staging-root';

/**
 * Startup gate. Fails CLEARLY (never falls back to container-local storage) when the staging root is missing, is not a
 * directory, lacks the NVMe marker file, or is not writable. The API calls it with writable:false (it only reads free
 * space, so it may mount the volume read-only); the worker calls it with writable:true.
 */
async function assertStagingRoot({ writable = true } = {}) {
  const { root, requireMarker } = config.staging;
  if (!config.staging.enabled) throw new Error('NVMe staging is not configured: set AUDIO_STAGING_ROOT');
  let st;
  try {
    st = await fs.promises.stat(root);
  } catch (err) {
    throw new Error(`AUDIO_STAGING_ROOT "${root}" is not accessible (${err.code}). Is the NVMe volume mounted and bind-mounted into this container?`);
  }
  if (!st.isDirectory()) throw new Error(`AUDIO_STAGING_ROOT "${root}" is not a directory`);

  if (requireMarker) {
    try {
      await fs.promises.access(path.join(root, MARKER_NAME), fs.constants.R_OK);
    } catch {
      throw new Error(
        `AUDIO_STAGING_ROOT "${root}" has no ${MARKER_NAME} marker file. Create it on the NVMe volume (touch <host-dir>/${MARKER_NAME}) ` +
        'so a missing mount can never silently fall back to the root disk.');
    }
  }
  try {
    await fs.promises.access(root, writable ? fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK : fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    throw new Error(`AUDIO_STAGING_ROOT "${root}" is not ${writable ? 'writable' : 'readable'} by this process (check ownership/permissions and the volume mount)`);
  }
  if (writable) {
    const probe = path.join(root, `.write-test-${process.pid}-${Date.now()}`);
    try {
      await fs.promises.writeFile(probe, 'ok', { mode: 0o600 });
      await fs.promises.rm(probe, { force: true });
    } catch (err) {
      throw new Error(`AUDIO_STAGING_ROOT "${root}" write test failed (${err.code ?? err.message})`);
    }
  }
  return { root };
}

// ---- what the API shows. Internal paths, error text and capacity numbers are never exposed.
const PUBLIC_STATUS = {
  PENDING: 'NVME_QUEUED',
  CHECKING_SPACE: 'NVME_QUEUED',
  QUEUED: 'NVME_QUEUED',
  RETRY_WAIT: 'NVME_QUEUED',
  DOWNLOADING: 'NVME_DOWNLOADING',
  VERIFYING: 'NVME_VERIFYING',
  COMPLETED: 'NVME_COMPLETED',
  REJECTED_INSUFFICIENT_SPACE: 'NVME_WAITING_FOR_SPACE',
  FAILED: 'NVME_FAILED',
  CANCELLED: 'NVME_CANCELLED',
};
const RETRYABLE = new Set(['FAILED', 'REJECTED_INSUFFICIENT_SPACE', 'RETRY_WAIT']);

/**
 * { status, ... } for an upload. R2_VERIFIED = the bytes are proven in R2 and the staging job is about to be (or is being)
 * created. Null while the R2 side is not verified yet (the existing `integrity` field covers that stage).
 */
function serializeStaging(job, upload) {
  if (!config.staging.enabled) return null;
  if (!job) return upload && upload.integrityState === 'verified' ? { status: 'R2_VERIFIED' } : null;
  const out = { status: PUBLIC_STATUS[job.status], retryable: RETRYABLE.has(job.status), attempts: job.attempts };
  if (job.lastErrorCode && ['FAILED', 'REJECTED_INSUFFICIENT_SPACE', 'RETRY_WAIT', 'CANCELLED'].includes(job.status)) out.reason = job.lastErrorCode;
  if (job.status === 'REJECTED_INSUFFICIENT_SPACE') out.requiredBytes = job.expectedSizeBytes;
  if (job.status === 'COMPLETED') { out.completedAt = job.completedAt; out.stagedBytes = job.stagedBytes; }
  return out;
}

module.exports = { assertStagingRoot, serializeStaging, PUBLIC_STATUS, MARKER_NAME };
