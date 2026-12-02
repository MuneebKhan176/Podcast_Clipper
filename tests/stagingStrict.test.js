'use strict';

// Strict (storage-checksum) mode: storage proves each PART, but no whole-file SHA-256 exists when the upload completes.
// The trigger must still fire at completion, and the worker must verify against the storage-proven per-part manifest.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const H = require('./helpers/uploadHarness');
const S = require('./helpers/stagingHarness');

const suite = S.setupStagingSuite({ UPLOAD_INTEGRITY_MODE: 'storage-checksum' });

describe('staging in storage-checksum mode', () => {
  it('completing the upload (which IS verification here) creates the job in the same transaction; no whole-file hash yet', async () => {
    const { agent } = await H.signUp(suite, 'strict@example.com');
    const up = await H.uploadFully(suite, agent, H.makeFile(45), 1);
    const row = await H.dbRow(suite, up.id);
    assert.equal(row.integrity_state, 'verified');
    assert.equal(row.integrity_method, 'storage-checksum');
    assert.equal(row.file_sha256, null, 'strict mode never computes a whole-file hash');
    assert.equal(await S.jobCount(suite), 1);
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'PENDING');
    assert.equal(job.expected_sha256, null);
    // Idempotent: re-completing returns the finished upload and creates nothing new.
    await H.api(suite, agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(await S.jobCount(suite), 1);
  });

  it('stages the file, verifying every part hash, and records the whole-file hash it derived', async () => {
    const { agent } = await H.signUp(suite, 'strict2@example.com');
    const buf = H.makeFile(45, 3);
    const up = await H.uploadFully(suite, agent, buf, 1);
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'COMPLETED');
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf));
    assert.equal(job.expected_sha256, S.sha256(buf));
    assert.equal((await H.dbRow(suite, up.id)).file_sha256, S.sha256(buf));
  });

  it('bytes that differ in ANY part from the storage-proven part hashes are never published', async () => {
    const { agent } = await H.signUp(suite, 'strict3@example.com');
    const up = await H.uploadFully(suite, agent, H.makeFile(45, 5), 1);
    suite.fakeS3.corruptObject((await H.dbRow(suite, up.id)).object_key, 33); // inside part 4
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'RETRY_WAIT');
    assert.equal(job.last_error_code, 'CHECKSUM_MISMATCH');
    assert.match(job.last_error, /part 4/);
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
  });
});
