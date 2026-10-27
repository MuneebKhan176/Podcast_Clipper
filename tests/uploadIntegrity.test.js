'use strict';

// Finding 1 + 2: a part hash recorded by the client is only a CLAIM. Stored bytes are proven by reading them back,
// nothing may be processed before that, and the composite digest is never passed off as a file hash.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { md5 } = require('./helpers/fakeS3');
const H = require('./helpers/uploadHarness');

const { PART, range, makeFile, sha256Hex, sliceOf } = H;
const suite = H.setupSuite();
const api = (agent) => H.api(suite, agent);
const dbRow = (id) => H.dbRow(suite, id);
const integrity = () => require('../src/services/integrityService');
const retention = () => require('../src/services/sourceRetentionService');
const get = async (agent, id) => (await api(agent).get(`/api/uploads/${id}`).expect(200)).body.data.upload;

async function completed(email, size = 45, n = 1) {
  const { agent } = await H.signUp(suite, email);
  const buf = makeFile(size, n);
  const up = await H.uploadFully(suite, agent, buf, n);
  return { agent, buf, up, row: await dbRow(up.id) };
}

describe('read-back verification proves the stored bytes', () => {
  it('a completed upload starts UNVERIFIED, then the server reads it back and records the REAL file SHA-256', async () => {
    const { agent, buf, up } = await completed('rb1@example.com');
    assert.equal(up.integrity.state, 'pending');
    assert.equal(up.fileSha256, undefined);

    assert.deepEqual(await H.verifyAll(), { verified: 1, failed: 0, retried: 0, unverifiable: 0, requeued: 0 });
    const after = await get(agent, up.id);
    assert.equal(after.integrity.state, 'verified');
    assert.equal(after.integrity.method, 'read-back');
    assert.ok(after.integrity.verifiedAt);
    assert.equal(after.fileSha256, sha256Hex(buf), 'a genuine SHA-256 of the video bytes');
    assert.notEqual(after.partManifestDigest, after.fileSha256, 'the composite digest and the file hash are different things');
    assert.equal(after.partManifestDigest, sha256Hex(range(1, 5).map((n) => sha256Hex(sliceOf(buf, n))).join('')));
    assert.equal(suite.fakeS3.stats.getObject, 5, 'one ranged read per part');
  });

  it('reads parts by exact byte ranges, including a short last part (95 bytes = 9 full parts + 5)', async () => {
    const { agent, buf, up } = await completed('rb2@example.com', 95);
    await H.verifyAll();
    const after = await get(agent, up.id);
    assert.equal(after.integrity.state, 'verified');
    assert.equal(after.fileSha256, sha256Hex(buf));
  });

  it('FINDING 1a: bytes that change after their hash was calculated are caught, deleted, and never usable', async () => {
    const { agent } = await H.signUp(suite, 'tamper@example.com');
    const buf = makeFile(45);
    const up = (await H.initiate(suite, agent, buf).expect(201)).body.data.upload;
    const tampered = Buffer.from(sliceOf(buf, 3));
    tampered[4] ^= 0xff; // same length, so the signed URL and the size checks are all satisfied
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5), { bytes: { 3: tampered } }); // hash announced = original bytes

    const done = (await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.status, 'completed', 'size-based checks alone cannot see this');
    assert.equal(done.integrity.state, 'pending');
    const key = (await dbRow(up.id)).object_key;

    assert.deepEqual((await H.verifyAll()), { verified: 0, failed: 1, retried: 0, unverifiable: 0, requeued: 0 });
    const row = await dbRow(up.id);
    assert.equal(row.integrity_state, 'failed');
    assert.equal(row.status, 'expired');
    assert.equal(row.end_reason, 'integrity_failed');
    assert.match(row.integrity_last_error, /part\(s\) 3/);
    assert.equal(suite.fakeS3.objects.has(key), false, 'the bad copy was deleted');
    const seen = await get(agent, up.id);
    assert.equal(seen.status, 'expired');
    assert.equal(seen.integrity.state, 'failed');

    await assert.rejects(integrity().assertSourceVerified(up.id), /not completed|not verified/);
    const fresh = await H.initiate(suite, agent, buf).expect(201); // quota freed; the user can simply upload again
    assert.notEqual(fresh.body.data.upload.id, up.id);
  });

  it('FINDING 1b: a retry that signs a NEW hash over an existing part (old bytes still stored) is caught', async () => {
    const { agent, buf, up } = await completed('resign@example.com');
    await H.sign(suite, agent, up.id, buf, [2], { 2: sha256Hex('some other content') }).expect(409); // already completed: cannot re-sign at all
    // before completion the same trick is possible, so do it on a live session:
    const { agent: a2 } = await H.signUp(suite, 'resign2@example.com');
    const b2 = makeFile(45, 2);
    const u2 = (await H.initiate(suite, a2, b2, 2).expect(201)).body.data.upload;
    await H.putPartsOk(suite, a2, u2.id, b2, range(1, 5));
    await H.sign(suite, a2, u2.id, b2, [2], { 2: sha256Hex('some other content') }).expect(200); // manifest now disagrees with the stored bytes
    const done = (await api(a2).post(`/api/uploads/${u2.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.status, 'completed', 'storage reports no checksum in read-back mode, so only the read-back can see it');

    const r = await H.verifyAll();
    assert.equal(r.failed, 1);
    assert.equal((await dbRow(u2.id)).integrity_state, 'failed');
  });

  it('a consistent re-sign + re-upload with different bytes (same size) verifies, and the file hash matches the NEW bytes', async () => {
    const { agent } = await H.signUp(suite, 'resign3@example.com');
    const buf = makeFile(45);
    const up = (await H.initiate(suite, agent, buf).expect(201)).body.data.upload;
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    const newPart2 = Buffer.alloc(PART, 7);
    await H.putPartsOk(suite, agent, up.id, buf, [2], { bytes: { 2: newPart2 } }); // signs the OLD hash...
    const hashFixed = { 2: sha256Hex(newPart2) };
    await H.sign(suite, agent, up.id, buf, [2], hashFixed).expect(200); // ...so re-announce the hash of what was actually sent
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    await H.verifyAll();
    const expected = Buffer.concat([sliceOf(buf, 1), newPart2, sliceOf(buf, 3), sliceOf(buf, 4), sliceOf(buf, 5)]);
    const after = await get(agent, up.id);
    assert.equal(after.integrity.state, 'verified');
    assert.equal(after.fileSha256, sha256Hex(expected));
  });

  it('corruption of the assembled object at rest is detected too', async () => {
    const { agent, up, row } = await completed('rest@example.com');
    suite.fakeS3.corruptObject(row.object_key, 12);
    await H.verifyAll();
    assert.equal((await get(agent, up.id)).integrity.state, 'failed');
    assert.equal(suite.fakeS3.objects.has(row.object_key), false);
  });
});

describe('nothing is processed until the bytes are verified', () => {
  it('the pipeline entry points refuse an unverified source, and the database does too', async () => {
    const { up } = await completed('gate@example.com');
    for (const state of ['queued', 'processing']) {
      await assert.rejects(retention().setProcessingState(up.id, state), /not verified yet/);
    }
    await assert.rejects(retention().recordProcessingSuccess(up.id, [{ key: `outputs/${up.id}/x.mp4` }]), /not verified yet/);
    await assert.rejects(
      suite.pool.query(`UPDATE uploads SET processing_state = 'queued' WHERE id = $1`, [up.id]),
      /uploads_processing_requires_verified_source/, 'even raw SQL cannot start processing on unverified bytes');
    await retention().setProcessingState(up.id, 'failed'); // 'failed' consumes nothing, so it is allowed

    await H.verifyAll();
    await integrity().assertSourceVerified(up.id);
    await retention().setProcessingState(up.id, 'processing');
  });

  it('a verified row must carry its method and time (the database enforces it)', async () => {
    const { up } = await completed('constraint@example.com');
    await assert.rejects(suite.pool.query(`UPDATE uploads SET integrity_state = 'verified' WHERE id = $1`, [up.id]), /uploads_verified_has_method/);
  });
});

describe('verification failures and recovery', () => {
  const reschedule = (id) => suite.pool.query(`UPDATE uploads SET integrity_next_at = now() - interval '1 second' WHERE id = $1`, [id]);

  it('storage trouble is retried with backoff and NEVER treated as a mismatch (nothing is deleted)', async () => {
    const { up, row } = await completed('flaky@example.com');
    suite.fakeS3.failNext('getObject', Infinity, 500);
    const first = await H.verifyAll();
    assert.equal(first.retried, 1);
    let state = await dbRow(up.id);
    assert.equal(state.integrity_state, 'pending');
    assert.equal(state.integrity_attempts, 1);
    assert.ok(new Date(state.integrity_next_at) > new Date());
    assert.ok(suite.fakeS3.objects.has(row.object_key), 'the object is untouched while storage is failing');
    assert.equal(suite.fakeS3.stats.delete, 0);

    assert.equal((await H.verifyAll()).retried, 0, 'not retried before the backoff elapses');
    suite.fakeS3.clearFaults();
    await reschedule(up.id);
    assert.equal((await H.verifyAll()).verified, 1);
    state = await dbRow(up.id);
    assert.equal(state.integrity_state, 'verified');
    assert.equal(state.integrity_last_error, null);
  });

  it('an object that is simply gone is reported failed (and nothing is deleted)', async () => {
    const { up, row } = await completed('gone@example.com');
    suite.fakeS3.objects.delete(row.object_key);
    assert.equal((await H.verifyAll()).failed, 1);
    assert.match((await dbRow(up.id)).integrity_last_error, /missing/);
    assert.equal(suite.fakeS3.stats.delete, 0);
  });

  it('two sweeps at once verify an upload exactly once (one read of the file, not three)', async () => {
    await completed('parallel@example.com');
    const results = await Promise.all([1, 2, 3].map(() => integrity().verifyCompletedUploads()));
    assert.equal(results.reduce((s, r) => s + r.verified, 0), 1);
    assert.equal(suite.fakeS3.stats.getObject, 5);
  });

  it('a verifier that died mid-read leaves "verifying" rows that are put back in the queue', async () => {
    const { up } = await completed('stuck@example.com');
    await suite.pool.query(`UPDATE uploads SET integrity_state = 'verifying' WHERE id = $1`, [up.id]);
    assert.equal((await integrity().verifyCompletedUploads()).requeued, 0, 'a fresh claim is respected');
    await H.backdate(suite, up.id, '3 hours');
    const r = await integrity().verifyCompletedUploads();
    assert.equal(r.requeued, 1, 'the abandoned claim was put back in the queue');
    assert.equal(r.verified, 1, 'and picked up and verified in the same pass');
    assert.equal((await dbRow(up.id)).integrity_state, 'verified');
  });

  it('a legacy upload with no part manifest is flagged unverifiable: kept, never trusted, never processed', async () => {
    const { up, row } = await completed('legacy@example.com');
    await suite.pool.query('DELETE FROM upload_part_hashes WHERE upload_id = $1', [up.id]);
    assert.equal((await H.verifyAll()).unverifiable, 1);
    assert.equal((await dbRow(up.id)).integrity_state, 'unverifiable');
    assert.ok(suite.fakeS3.objects.has(row.object_key), 'not deleted');
    await assert.rejects(retention().setProcessingState(up.id, 'processing'), /not verified yet/);
  });

  it('the maintenance run includes verification', async () => {
    const { up } = await completed('maint@example.com');
    const report = await require('../src/services/uploadMaintenance').runMaintenance();
    assert.equal(report.integrity.verified, 1);
    assert.equal((await dbRow(up.id)).integrity_state, 'verified');
  });

  it('completed uploads in the list report their integrity state', async () => {
    const { agent, up } = await completed('list@example.com');
    let listed = (await api(agent).get('/api/uploads').expect(200)).body.data.uploads.find((u) => u.id === up.id);
    assert.equal(listed.integrity.state, 'pending');
    await H.verifyAll();
    listed = (await api(agent).get('/api/uploads').expect(200)).body.data.uploads.find((u) => u.id === up.id);
    assert.equal(listed.integrity.state, 'verified');
  });
});

describe('computeFileSha256 (a real whole-file hash, on demand)', () => {
  it('computes the true SHA-256 from the stored bytes, stores it, and does not read the file twice', async () => {
    const { agent, buf, up } = await completed('onDemand@example.com');
    const sha = await integrity().computeFileSha256(up.id);
    assert.equal(sha, sha256Hex(buf));
    assert.equal((await get(agent, up.id)).fileSha256, sha);
    const reads = suite.fakeS3.stats.getObject;
    assert.equal(await integrity().computeFileSha256(up.id), sha);
    assert.equal(suite.fakeS3.stats.getObject, reads, 'second call is served from the stored value');
  });

  it('refuses (and stores nothing) when the stored bytes do not match the attested hashes', async () => {
    const { up, row } = await completed('onDemandBad@example.com');
    suite.fakeS3.corruptObject(row.object_key, 3);
    await assert.rejects(integrity().computeFileSha256(up.id), /do not match the attested hashes/);
    assert.equal((await dbRow(up.id)).file_sha256, null);
  });

  it('refuses for uploads that are not completed or whose source was deleted', async () => {
    const { agent } = await H.signUp(suite, 'onDemandNo@example.com');
    const live = (await H.initiate(suite, agent, makeFile(45)).expect(201)).body.data.upload;
    await assert.rejects(integrity().computeFileSha256(live.id), /not completed/);
  });
});

describe('integrity mode gate (read-back is always allowed)', () => {
  it('read-back needs no storage proof', async () => {
    assert.deepEqual(await integrity().assertIntegrityModeAllowed(), { mode: 'read-back' });
  });
});
