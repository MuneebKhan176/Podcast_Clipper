'use strict';

// Finding 1, strict path: the SHA-256 is signed into every URL and storage must REPORT it back. The mode is
// only allowed after `npm run check:storage` recorded that this storage does that, and it fails CLOSED otherwise.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const H = require('./helpers/uploadHarness');

const { range, makeFile, sha256Hex, sliceOf } = H;
const suite = H.setupSuite({ UPLOAD_INTEGRITY_MODE: 'storage-checksum' });
const api = (agent) => H.api(suite, agent);
const dbRow = (id) => H.dbRow(suite, id);
const integrity = () => require('../src/services/integrityService');

beforeEach(() => suite.pool.query('TRUNCATE storage_verifications'));

/** Runs the real `check:storage` logic against the fake and records its result, like the CLI does. */
async function runStorageCheck() {
  suite.fakeS3.cors = { origins: [suite.origin], methods: ['PUT'] };
  suite.fakeS3.clockSkewSeconds = 5;
  const { checkStorage, recordVerification } = require('../scripts/check-storage');
  const results = await checkStorage({ origin: suite.origin, expiryWaitMs: 20 });
  const record = await recordVerification(results, suite.origin);
  suite.fakeS3.clockSkewSeconds = 0;
  return { results, record };
}

describe('the strict mode refuses to run without proof (fail closed)', () => {
  it('never verified -> refused', async () => {
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /storage was never verified.*check:storage/);
  });

  it('after a passing check:storage -> allowed', async () => {
    const { record } = await runStorageCheck();
    assert.equal(record.checksumEnforced, true);
    assert.equal(record.lengthEnforced, true);
    const info = await integrity().assertIntegrityModeAllowed();
    assert.equal(info.mode, 'storage-checksum');
  });

  it('storage that IGNORES a signed SHA-256 -> refused', async () => {
    suite.fakeS3.enforceChecksums = false;
    const { record } = await runStorageCheck();
    assert.equal(record.checksumEnforced, false);
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /does NOT enforce signed SHA-256 checksums/);
  });

  it('storage that enforces but does not REPORT part checksums back -> refused (completion could not prove anything)', async () => {
    suite.fakeS3.reportChecksums = false;
    const { record } = await runStorageCheck();
    assert.equal(record.checksumEnforced, false);
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /does NOT enforce/);
  });

  it('storage that does not enforce signed lengths -> refused', async () => {
    suite.fakeS3.enforceSignatures = false;
    const { record } = await runStorageCheck();
    assert.equal(record.lengthEnforced, false);
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /signed lengths/);
  });

  it('a stale check (older than the limit) -> refused', async () => {
    await runStorageCheck();
    await suite.pool.query(`UPDATE storage_verifications SET verified_at = now() - interval '40 days'`);
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /40 days old/);
  });

  it('a check recorded for a DIFFERENT bucket proves nothing about this one -> refused', async () => {
    await runStorageCheck();
    await suite.pool.query(`UPDATE storage_verifications SET bucket = 'some-other-bucket'`);
    await assert.rejects(integrity().assertIntegrityModeAllowed(), /never verified/);
  });

  it('the server process itself refuses to start without a recorded check', async () => {
    const run = spawnSync(process.execPath, ['src/server.js'], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: '0' }, encoding: 'utf8', timeout: 20000,
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /storage was never verified/);
    assert.doesNotMatch(run.stdout, /API listening/);
  });

  it('the old boolean setting is rejected with a pointer to the new one', () => {
    const run = spawnSync(process.execPath, ['-e', "require('./src/config/env')"], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, UPLOAD_SIGN_PART_CHECKSUM: 'true' }, encoding: 'utf8',
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /replaced by UPLOAD_INTEGRITY_MODE/);
  });

  it('an unknown mode is rejected', () => {
    const run = spawnSync(process.execPath, ['-e', "require('./src/config/env')"], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, UPLOAD_INTEGRITY_MODE: 'trust-me' }, encoding: 'utf8',
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /read-back" or "storage-checksum/);
  });
});

describe('storage itself proves every part', () => {
  async function start(email) {
    const { agent } = await H.signUp(suite, email);
    const buf = makeFile(45);
    const up = (await H.initiate(suite, agent, buf).expect(201)).body.data.upload;
    return { agent, buf, up };
  }

  it('the part SHA-256 is bound into the signed URL, and storage rejects any other bytes of the right size', async () => {
    const { agent, buf, up } = await start('s1@example.com');
    const res = await H.sign(suite, agent, up.id, buf, [1]).expect(200);
    const url = new URL(res.body.data.parts[0].url);
    assert.equal(url.searchParams.get('x-amz-checksum-sha256'), Buffer.from(sha256Hex(sliceOf(buf, 1)), 'hex').toString('base64'));
    assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
    const evil = Buffer.alloc(10, 9);
    const bad = await fetch(url, { method: 'PUT', body: evil });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /BadDigest/);
    assert.equal((await fetch(url, { method: 'PUT', body: sliceOf(buf, 1) })).status, 200);
  });

  it('completion proves integrity immediately (no read-back needed) and says how', async () => {
    const { agent, buf, up } = await start('s2@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    const done = (await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.status, 'completed');
    assert.equal(done.integrity.state, 'verified');
    assert.equal(done.integrity.method, 'storage-checksum');
    assert.ok(done.integrity.verifiedAt);
    assert.equal(done.fileSha256, undefined, 'no whole-file hash is claimed from part checksums');
    assert.equal(suite.fakeS3.stats.getObject, 0);
    assert.equal((await H.verifyAll()).verified, 0, 'nothing left to read back');
    await integrity().assertSourceVerified(up.id);
  });

  it('FINDING 1b (strict): a retry that signs a NEW hash over an existing part is refused at completion', async () => {
    const { agent, buf, up } = await start('s3@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    await H.sign(suite, agent, up.id, buf, [2], { 2: sha256Hex('a different part') }).expect(200); // manifest now disagrees with what storage holds

    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.equal(res.body.data.reason, 'incomplete');
    assert.deepEqual(res.body.data.missingParts, [2]);
    assert.equal(suite.fakeS3.stats.complete, 0, 'storage was never asked to assemble it');
    const resumed = (await H.initiate(suite, agent, buf).expect(200)).body.data.upload;
    assert.deepEqual(resumed.completedParts, [1, 3, 4, 5], 'the unproven part is not part of the checkpoint');

    // announce a hash and send exactly those bytes: now storage can prove it
    const replacement = Buffer.alloc(10, 3);
    await H.putPartsOk(suite, agent, up.id, buf, [2], { bytes: { 2: replacement } }).catch(() => {}); // signed for the old hash: storage rejects
    await H.sign(suite, agent, up.id, buf, [2], { 2: sha256Hex(replacement) }).expect(200);
    const url = (await H.sign(suite, agent, up.id, buf, [2], { 2: sha256Hex(replacement) }).expect(200)).body.data.parts[0].url;
    assert.equal((await fetch(url, { method: 'PUT', body: replacement })).status, 200);
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('FAILS CLOSED when storage does not report checksums: never completes on a size match alone', async () => {
    const { agent, buf, up } = await start('s4@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    suite.fakeS3.reportChecksums = false; // e.g. the storage service changed behaviour after the check was recorded
    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.equal(res.body.data.reason, 'integrity_unverifiable');
    assert.deepEqual(res.body.data.parts, [1, 2, 3, 4, 5]);
    assert.equal(suite.fakeS3.stats.complete, 0);
    assert.equal((await dbRow(up.id)).status, 'uploading', 'the upload stays resumable; nothing was marked complete');
    assert.equal(suite.fakeS3.objects.size, 0);
  });

  it('the resume checkpoint is strict too: parts whose checksum storage cannot confirm are NOT reported as safely stored', async () => {
    const { agent, buf, up } = await start('s4b@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, [1, 2, 3]);
    assert.deepEqual((await H.initiate(suite, agent, buf).expect(200)).body.data.upload.completedParts, [1, 2, 3]);

    suite.fakeS3.reportChecksums = false; // storage can no longer confirm what it holds
    const resumed = (await H.initiate(suite, agent, buf).expect(200)).body.data.upload;
    assert.deepEqual(resumed.completedParts, [], 'a size match alone is not accepted as "done"');
    const status = (await api(agent).get(`/api/uploads/${up.id}`).expect(200)).body.data.upload;
    assert.deepEqual(status.completedParts, []);
  });

  it('a part that was never announced in the manifest is not part of the strict checkpoint', async () => {
    const { agent, buf, up } = await start('s4c@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, [1, 2]);
    await suite.pool.query('DELETE FROM upload_part_hashes WHERE upload_id = $1 AND part_number = 2', [up.id]);
    const resumed = (await H.initiate(suite, agent, buf).expect(200)).body.data.upload;
    assert.deepEqual(resumed.completedParts, [1]);
  });

  it('an upload recovered after a crash (object exists, no part proof) is NOT trusted: it goes through read-back', async () => {
    const { agent, buf, up } = await start('s5@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    suite.fakeS3.finishBehindTheScenes((await dbRow(up.id)).storage_upload_id); // storage finished; the reply was lost
    const done = (await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.integrity.state, 'pending', 'no part checksums to prove it, so it is unproven until read back');
    assert.equal((await H.verifyAll()).verified, 1);
    assert.equal((await dbRow(up.id)).integrity_method, 'read-back');
  });
});
