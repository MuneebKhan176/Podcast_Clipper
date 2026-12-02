'use strict';

// Shared plumbing for the NVMe staging suites: the upload harness + a temp "NVMe" directory + helpers that drive the
// real worker against the in-memory S3 and real Postgres.
const { beforeEach, after } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const H = require('./uploadHarness');

const STAGING_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-staging-'));

function setupStagingSuite(envOverrides = {}) {
  const suite = H.setupSuite({
    AUDIO_STAGING_ROOT: STAGING_ROOT,
    AUDIO_STAGING_REQUIRE_MARKER: 'false',
    AUDIO_STAGING_SAFETY_MARGIN_BYTES: '0',
    AUDIO_STAGING_RETRY_BASE_SECONDS: '1',
    AUDIO_STAGING_SPACE_RETRY_SECONDS: '1',
    AUDIO_STAGING_LEASE_SECONDS: '30',
    AUDIO_STAGING_MAX_ATTEMPTS: '3',
    ...envOverrides,
  });
  beforeEach(() => {
    for (const e of fs.readdirSync(STAGING_ROOT)) fs.rmSync(path.join(STAGING_ROOT, e), { recursive: true, force: true });
    require('../../src/services/stagingCapacityService').setAvailableBytesProbe(null);
  });
  after(() => fs.rmSync(STAGING_ROOT, { recursive: true, force: true }));
  return suite;
}

const repo = () => require('../../src/repositories/stagingRepository');
const paths = () => require('../../src/utils/stagingPaths');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Signs up a user, uploads a file, and runs the read-back verification (which creates the staging job). */
async function verifiedUpload(suite, email, size = 45, n = 1) {
  const { agent } = await H.signUp(suite, email);
  const buf = H.makeFile(size, n);
  const up = await H.uploadFully(suite, agent, buf, n);
  await H.verifyAll();
  const job = await repo().findByUploadId(up.id);
  return { agent, up, buf, job, row: await H.dbRow(suite, up.id) };
}

const jobRow = async (suite, uploadId) => (await suite.pool.query('SELECT * FROM staging_jobs WHERE upload_id = $1', [uploadId])).rows[0];
const jobCount = async (suite) => Number((await suite.pool.query('SELECT count(*) FROM staging_jobs')).rows[0].count);
const makeWorker = (opts) => new (require('../../src/services/stagingWorker').StagingWorker)(opts);
const finalFile = (uploadId) => path.join(STAGING_ROOT, uploadId, 'source.mp4');
const partFile = (uploadId) => path.join(STAGING_ROOT, uploadId, 'source.mp4.part');
const makeDue = (suite, uploadId) => suite.pool.query(`UPDATE staging_jobs SET next_attempt_at = now() - interval '1 second' WHERE upload_id = $1`, [uploadId]);
const expireLease = (suite, uploadId) => suite.pool.query(`UPDATE staging_jobs SET lease_expires_at = now() - interval '1 second' WHERE upload_id = $1`, [uploadId]);

module.exports = {
  STAGING_ROOT, setupStagingSuite, repo, paths, sha256, verifiedUpload, jobRow, jobCount, makeWorker, finalFile, partFile, makeDue, expireLease,
};
