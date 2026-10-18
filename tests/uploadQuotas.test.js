'use strict';

// P0/P1: hard byte quotas (per user + whole service) and atomic reservation of slots and bytes.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers/uploadHarness');

const { makeFile, range } = H;
// user quota 100 bytes, service quota 150 bytes, 3 active uploads per user
const suite = H.setupSuite({ UPLOAD_USER_QUOTA_BYTES: '100', UPLOAD_GLOBAL_QUOTA_BYTES: '150', UPLOAD_MAX_ACTIVE_PER_USER: '3' });
const api = (agent) => H.api(suite, agent);
const initiate = (agent, size, n) => H.initiate(suite, agent, makeFile(size, n), n);
const signUp = (email) => H.signUp(suite, email);
const dbRow = (id) => H.dbRow(suite, id);
const rows = async () => (await suite.pool.query(`SELECT status, size_bytes FROM uploads`)).rows;
const countBy = (results, status) => results.filter((r) => r.status === status).length;

describe('byte quotas', () => {
  it('per user: the declared bytes of live + retained uploads count, even with free slots left', async () => {
    const { agent } = await signUp('quota1@example.com');
    await initiate(agent, 45, 1).expect(201);
    await initiate(agent, 45, 2).expect(201); // 90 / 100 used
    const res = await initiate(agent, 45, 3).expect(413);
    assert.equal(res.body.data.reason, 'user_quota_exceeded');
    await initiate(agent, 10, 4).expect(201); // exactly 100: still fits
    assert.equal(suite.fakeS3.stats.create, 3, 'nothing was created in storage for the rejected request');
  });

  it('per service: one user cannot fill the whole service, and the limit spans users', async () => {
    const a = await signUp('svc-a@example.com');
    const b = await signUp('svc-b@example.com');
    await initiate(a.agent, 45, 1).expect(201);
    await initiate(a.agent, 45, 2).expect(201); // a: 90, service: 90
    await initiate(b.agent, 45, 3).expect(201); // b: 45, service: 135
    const res = await initiate(b.agent, 45, 4).expect(413); // b would be at 90 (fine for b) but service would be 180 > 150
    assert.equal(res.body.data.reason, 'service_quota_exceeded');
  });

  it('a rejected request never leaves a reservation behind', async () => {
    const { agent } = await signUp('noleak@example.com');
    await initiate(agent, 45, 1).expect(201);
    await initiate(agent, 45, 2).expect(201);
    await initiate(agent, 45, 3).expect(413);
    assert.equal((await rows()).length, 2);
  });

  it('abort, expiry and reaped reservations give the bytes back', async () => {
    const { agent } = await signUp('release@example.com');
    const a = (await initiate(agent, 45, 1).expect(201)).body.data.upload;
    await initiate(agent, 45, 2).expect(201);
    await initiate(agent, 45, 3).expect(413);
    await api(agent).post(`/api/uploads/${a.id}/abort`).expect(200);
    await initiate(agent, 45, 3).expect(201); // the aborted upload's bytes are available again
  });

  it('finished uploads keep counting until the source is deleted', async () => {
    const { agent } = await signUp('retained@example.com');
    await H.uploadFully(suite, agent, makeFile(45, 1), 1);
    await H.uploadFully(suite, agent, makeFile(45, 2), 2);
    await initiate(agent, 45, 3).expect(413);
  });
});

describe('atomic reservation under concurrency', () => {
  it('8 parallel initiations of 45 bytes against a 100-byte user quota: exactly 2 win', async () => {
    const { agent } = await signUp('race-bytes@example.com');
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => initiate(agent, 45, i + 1)));
    assert.equal(countBy(results, 201), 2);
    assert.equal(countBy(results, 413), 6);
    const all = await rows();
    assert.equal(all.length, 2);
    assert.ok(all.reduce((s, r) => s + Number(r.size_bytes), 0) <= 100, 'reserved bytes never exceed the quota');
    assert.equal(suite.fakeS3.stats.create, 2, 'storage uploads exist only for winners');
    assert.equal(suite.fakeS3.multiparts.size, 2);
  });

  it('12 parallel initiations of different files: the 3-active-uploads limit holds exactly', async () => {
    const { agent } = await signUp('race-slots@example.com');
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => initiate(agent, 5, i + 1)));
    assert.equal(countBy(results, 201), 3);
    assert.equal(countBy(results, 429), 9);
    for (const r of results.filter((x) => x.status === 429)) assert.equal(r.body.data.reason, 'too_many_active_uploads');
    assert.equal((await rows()).length, 3);
    assert.equal(suite.fakeS3.stats.create, 3);
  });

  it('parallel initiations from different users cannot overshoot the service quota', async () => {
    const users = [];
    for (let i = 0; i < 6; i++) users.push(await signUp(`svc-race${i}@example.com`)); // sequential: sign-up codes are read from one shared mailbox
    const results = await Promise.all(users.map((u, i) => initiate(u.agent, 45, i + 1)));
    assert.equal(countBy(results, 201), 3); // 3 x 45 = 135 <= 150, a 4th would be 180
    assert.equal(countBy(results, 413), 3);
    assert.ok((await rows()).reduce((s, r) => s + Number(r.size_bytes), 0) <= 150);
  });

  it('mixed: same file in parallel + different files in parallel never exceed limits or duplicate sessions', async () => {
    const { agent } = await signUp('mixed@example.com');
    const same = Array.from({ length: 5 }, () => initiate(agent, 20, 1));
    const diff = Array.from({ length: 6 }, (_, i) => initiate(agent, 20, i + 2));
    const results = await Promise.all([...same, ...diff]);
    const ids = new Set(results.filter((r) => r.status < 300).map((r) => r.body.data.upload.id));
    assert.equal(ids.size, 3, 'three distinct sessions (limit) however the requests interleave');
    assert.equal((await rows()).length, 3);
    assert.equal(suite.fakeS3.stats.create, 3);
  });
});

describe('reservations vs. storage trouble', () => {
  it('if storage cannot create the upload, the reserved quota is released immediately', async () => {
    const { agent } = await signUp('storagefail@example.com');
    suite.fakeS3.failNext('create', Infinity, 500);
    await initiate(agent, 45, 1).expect(502);
    await initiate(agent, 45, 2).expect(502);
    assert.equal((await rows()).length, 0, 'no reservation left behind');
    suite.fakeS3.clearFaults();
    await initiate(agent, 45, 1).expect(201);
    await initiate(agent, 45, 2).expect(201); // would have failed on quota if the failed attempts had leaked
  });

  it('a reservation abandoned by a crashed request is reaped and its quota returned', async () => {
    const { agent, user } = await signUp('crashed@example.com');
    await suite.pool.query(
      `INSERT INTO uploads (user_id, fingerprint, original_filename, content_type, size_bytes, part_size_bytes, total_parts, object_key, status)
       VALUES ($1, $2, 'ghost.mp4', 'video/mp4', 90, 10, 9, 'uploads/ghost', 'initiating')`, [user.id, H.fingerprint(99)]);
    await initiate(agent, 45, 1).expect(413); // the ghost holds 90 of 100 bytes
    const row = (await suite.pool.query(`SELECT id FROM uploads WHERE status = 'initiating'`)).rows[0];
    await H.backdate(suite, row.id, '1 hour');
    const uploadService = require('../src/services/uploadService');
    assert.equal(await uploadService.reapStaleInitiating(), 1);
    await initiate(agent, 45, 1).expect(201);
  });

  it('a second request for a file that is mid-reservation waits for it instead of failing or duplicating', async () => {
    const { agent, user } = await signUp('waiter@example.com');
    const buf = makeFile(45, 1);
    const ghostId = (await suite.pool.query(
      `INSERT INTO uploads (user_id, fingerprint, original_filename, content_type, size_bytes, part_size_bytes, total_parts, object_key, status)
       VALUES ($1, $2, 'episode-1.mp4', 'video/mp4', 45, 10, 5, 'uploads/slow', 'initiating') RETURNING id`, [user.id, H.fingerprint(1)])).rows[0].id;
    const storage = require('../src/services/storageService');
    const pending = H.initiate(suite, agent, buf, 1); // blocks while the "other request" is still creating the session
    setTimeout(async () => {
      const mpu = await storage.createMultipartUpload({ key: 'uploads/slow', contentType: 'video/mp4' });
      await require('../src/repositories/uploadRepository').activateReserved(ghostId, mpu);
    }, 250);
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body.data.upload.id, ghostId);
    assert.equal((await rows()).length, 1);
  });

  it('a user that no longer exists cannot start uploads (401, nothing created)', async () => {
    const { agent, user } = await signUp('deleted@example.com');
    await suite.pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    await initiate(agent, 45, 1).expect(401);
    assert.equal(suite.fakeS3.stats.create, 0);
  });
});
