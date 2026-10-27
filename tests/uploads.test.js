'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { md5 } = require('./helpers/fakeS3');
const H = require('./helpers/uploadHarness');

const { PART, range, makeFile, sha256Hex, sliceOf } = H;
const suite = H.setupSuite();
const api = (agent) => H.api(suite, agent);
const initiate = (agent, buf, n, extra) => H.initiate(suite, agent, buf, n, extra);
const putParts = (agent, id, buf, nums, opts) => H.putParts(suite, agent, id, buf, nums, opts);
const putPartsOk = (agent, id, buf, nums, opts) => H.putPartsOk(suite, agent, id, buf, nums, opts);
const sign = (agent, id, buf, nums, over) => H.sign(suite, agent, id, buf, nums, over);
const signUp = (email) => H.signUp(suite, email);
const dbRow = (id) => H.dbRow(suite, id);
const backdate = (id, i) => H.backdate(suite, id, i);

describe('access control and validation', () => {
  it('requires authentication on every upload endpoint', async () => {
    const id = crypto.randomUUID();
    const calls = [
      request(suite.app).get('/api/uploads'),
      request(suite.app).post('/api/uploads').set('Origin', suite.origin).send({}),
      request(suite.app).get(`/api/uploads/${id}`),
      request(suite.app).post(`/api/uploads/${id}/parts/sign`).set('Origin', suite.origin).send({}),
      request(suite.app).post(`/api/uploads/${id}/complete`).set('Origin', suite.origin),
      request(suite.app).post(`/api/uploads/${id}/abort`).set('Origin', suite.origin),
    ];
    for (const res of await Promise.all(calls)) assert.equal(res.status, 401);
  });

  it('rejects invalid initiate requests without touching storage', async () => {
    const { agent } = await signUp('val@example.com');
    const ok = H.initiateBody(makeFile(25));
    const bad = [
      {}, { ...ok, size: 0 }, { ...ok, size: 10001 }, { ...ok, size: 12.5 }, { ...ok, size: '25' },
      { ...ok, filename: 'virus.exe' }, { ...ok, filename: 'notes' }, { ...ok, contentType: 'text/html' },
      { ...ok, fingerprint: 'nothex' }, { ...ok, filename: '' },
    ];
    for (const body of bad) {
      const res = await api(agent).post('/api/uploads', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.success, false);
    }
    assert.equal(suite.fakeS3.stats.create, 0);
  });

  it('accepts a missing/octet-stream content type for a known video extension', async () => {
    const { agent } = await signUp('ct@example.com');
    const res = await api(agent).post('/api/uploads', { ...H.initiateBody(makeFile(25)), filename: 'clip.mkv', contentType: '' }).expect(201);
    assert.equal(res.body.data.upload.contentType, 'video/x-matroska');
  });

  it('sanitizes hostile filenames in the storage key', async () => {
    const { agent, user } = await signUp('evil@example.com');
    const res = await initiate(agent, makeFile(25), 1, { filename: '../../etc/pa ss"wd<>.mp4' }).expect(201);
    const row = await dbRow(res.body.data.upload.id);
    assert.match(row.object_key, new RegExp(`^uploads/${user.id}/${res.body.data.upload.id}/[A-Za-z0-9._-]+\\.mp4$`));
    assert.ok(!row.object_key.includes('..'));
  });

  it('treats a malformed upload id as 404', async () => {
    const { agent } = await signUp('uuid@example.com');
    await api(agent).get('/api/uploads/not-a-uuid').expect(404);
    await api(agent).post('/api/uploads/123/complete').expect(404);
  });
});

describe('initiate (idempotency)', () => {
  it('creates a session: 5 parts for 45 bytes, a real multipart upload in storage, one DB row', async () => {
    const { agent, user } = await signUp('init@example.com');
    const res = await initiate(agent, makeFile(45)).expect(201);
    const up = res.body.data.upload;
    assert.equal(res.body.data.resumed, false);
    assert.deepEqual(
      { status: up.status, sizeBytes: up.sizeBytes, partSizeBytes: up.partSizeBytes, totalParts: up.totalParts, completedParts: up.completedParts, partHashes: up.partHashes },
      { status: 'uploading', sizeBytes: 45, partSizeBytes: PART, totalParts: 5, completedParts: [], partHashes: {} }
    );
    assert.equal(up.publicUrl, undefined);
    assert.equal(suite.fakeS3.multiparts.size, 1);
    const row = await dbRow(up.id);
    assert.equal(row.user_id, user.id);
    assert.ok(row.storage_upload_id.startsWith('mpu-'));
  });

  it('is idempotent: the same file returns the SAME session and creates no second upload', async () => {
    const { agent } = await signUp('idem@example.com');
    const first = await initiate(agent, makeFile(45)).expect(201);
    const second = await initiate(agent, makeFile(45)).expect(200);
    assert.equal(second.body.data.resumed, true);
    assert.equal(second.body.data.upload.id, first.body.data.upload.id);
    assert.equal(suite.fakeS3.stats.create, 1);
  });

  it('survives parallel initiates: one session, one live multipart upload, no leaks', async () => {
    const { agent } = await signUp('race@example.com');
    const results = await Promise.all(Array.from({ length: 6 }, () => initiate(agent, makeFile(45))));
    for (const r of results) assert.ok([200, 201].includes(r.status), `status ${r.status}`);
    assert.equal(new Set(results.map((r) => r.body.data.upload.id)).size, 1);
    assert.equal(results.filter((r) => r.status === 201).length, 1, 'exactly one request created it');
    assert.equal((await suite.pool.query('SELECT count(*)::int n FROM uploads')).rows[0].n, 1);
    assert.equal(suite.fakeS3.activeUploadIds().length, 1);
    assert.equal(suite.fakeS3.stats.create, 1, 'losers never even created a storage upload');
  });

  it('does not share sessions between users', async () => {
    const a = await signUp('usera@example.com');
    const b = await signUp('userb@example.com');
    const ra = await initiate(a.agent, makeFile(45)).expect(201);
    const rb = await initiate(b.agent, makeFile(45)).expect(201);
    assert.notEqual(ra.body.data.upload.id, rb.body.data.upload.id);
  });

  it('limits concurrent unfinished uploads per user (429), but still resumes an existing one', async () => {
    const { agent } = await signUp('limit@example.com');
    for (let n = 1; n <= 3; n++) await initiate(agent, makeFile(25, n), n).expect(201);
    const res = await initiate(agent, makeFile(25, 4), 4).expect(429);
    assert.equal(res.body.data.reason, 'too_many_active_uploads');
    await initiate(agent, makeFile(25, 1), 1).expect(200);
  });

  it('starts a fresh session when storage has forgotten the old one', async () => {
    const { agent } = await signUp('gone@example.com');
    const first = await initiate(agent, makeFile(45)).expect(201);
    suite.fakeS3.multiparts.clear();
    const second = await initiate(agent, makeFile(45)).expect(201);
    assert.notEqual(second.body.data.upload.id, first.body.data.upload.id);
    assert.equal((await dbRow(first.body.data.upload.id)).status, 'expired');
  });
});

describe('presigned part URLs and the part-hash manifest', () => {
  it('signs exactly the requested parts, binds the byte length, and has no checksum params', async () => {
    const { agent } = await signUp('sign@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    const res = await sign(agent, up.id, buf, [2, 5]).expect(200);
    assert.equal(res.body.data.parts.length, 2);
    assert.equal(res.body.data.expiresInSeconds, 900);
    for (const { partNumber, url } of res.body.data.parts) {
      const u = new URL(url);
      assert.equal(u.origin, suite.fakeS3.endpoint);
      assert.equal(u.searchParams.get('partNumber'), String(partNumber));
      assert.ok(u.searchParams.get('X-Amz-Signature'));
      assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host', 'the byte length is part of the signature');
      assert.ok(![...u.searchParams.keys()].some((k) => /checksum/i.test(k)), 'no checksum params by default (R2 compatibility)');
    }
  });

  it('rejects malformed sign requests', async () => {
    const { agent } = await signUp('bad@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    const h = sha256Hex('x');
    const post = (body) => api(agent).post(`/api/uploads/${up.id}/parts/sign`, body);
    await post({ parts: [{ partNumber: 0, sha256: h }] }).expect(400);
    await post({ parts: [{ partNumber: 6, sha256: h }] }).expect(400); // only 5 parts exist
    await post({ parts: [{ partNumber: 1, sha256: h }, { partNumber: 1, sha256: h }] }).expect(400);
    await post({ parts: [] }).expect(400);
    await post({ parts: range(1, 51).map((n) => ({ partNumber: n, sha256: h })) }).expect(400);
    await post({ parts: [{ partNumber: 1 }] }).expect(400); // the hash is required
    await post({ parts: [{ partNumber: 1, sha256: 'nothex' }] }).expect(400);
    await post({ parts: [{ partNumber: '1', sha256: h }] }).expect(400);
    await post({ partNumbers: [1] }).expect(400); // the old payload shape is gone
    await post({}).expect(400);
  });

  it('refuses to sign for aborted uploads (409)', async () => {
    const { agent } = await signUp('inactive@example.com');
    const buf = makeFile(25);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
    const res = await sign(agent, up.id, buf, [1]).expect(409);
    assert.equal(res.body.data.reason, 'not_active');
  });

  it('returns the stored parts\' hashes on resume so the client can prove it is the same file', async () => {
    const { agent } = await signUp('manifest@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 3]);
    await sign(agent, up.id, buf, [4]).expect(200); // announced but never uploaded: must NOT be reported as done

    const again = (await initiate(agent, buf).expect(200)).body.data.upload;
    assert.deepEqual(again.completedParts, [1, 3]);
    assert.deepEqual(again.partHashes, { 1: sha256Hex(sliceOf(buf, 1)), 3: sha256Hex(sliceOf(buf, 3)) });
    const status = (await api(agent).get(`/api/uploads/${up.id}`).expect(200)).body.data.upload;
    assert.deepEqual(status.partHashes, again.partHashes);
  });
});

describe('uploading, resuming and completing', () => {
  it('uploads all parts and assembles the exact bytes; records the part-manifest digest once, UNVERIFIED until read back', async () => {
    const { agent } = await signUp('full@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));

    const done = (await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.status, 'completed');
    assert.match(done.publicUrl, /^https:\/\/pub-test\.r2\.dev\/uploads\/[0-9a-f-]+\/[0-9a-f-]+\/episode-1\.mp4$/);
    const expectedDigest = sha256Hex(range(1, 5).map((n) => sha256Hex(sliceOf(buf, n))).join(''));
    assert.equal(done.partManifestDigest, expectedDigest);
    assert.equal(done.contentDigest, undefined, 'the old, misleading name is gone');
    assert.notEqual(done.partManifestDigest, sha256Hex(buf), 'the composite digest is NOT the SHA-256 of the video');
    assert.equal(done.fileSha256, undefined, 'no whole-file hash is claimed before the bytes were read back');
    assert.equal(done.integrity.state, 'pending', 'completed is not the same as verified');

    const row = await dbRow(up.id);
    assert.equal(md5(suite.fakeS3.objects.get(row.object_key).data), md5(buf), 'stored bytes identical to the source');
    assert.equal(row.part_manifest_digest, expectedDigest);
    assert.equal(suite.fakeS3.stats.complete, 1);
    assert.equal(suite.fakeS3.multiparts.size, 0);
  });

  it('RESUME: after a "crash", only the missing parts are uploaded; finished parts are never re-sent', async () => {
    const { agent } = await signUp('resume@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 3]);
    assert.equal(suite.fakeS3.stats.putPart, 2);

    const again = await initiate(agent, buf).expect(200);
    assert.equal(again.body.data.upload.id, up.id);
    assert.deepEqual(again.body.data.upload.completedParts, [1, 3]);

    await putPartsOk(agent, up.id, buf, [2, 4, 5]);
    assert.equal(suite.fakeS3.stats.putPart, 5, 'five parts sent in total, not seven');
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(md5(suite.fakeS3.objects.get((await dbRow(up.id)).object_key).data), md5(buf));
  });

  it('re-sending a stored part is harmless (idempotent) and does not change the result', async () => {
    const { agent } = await signUp('dupe@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    const first = await putPartsOk(agent, up.id, buf, range(1, 5));
    const second = await putPartsOk(agent, up.id, buf, [2, 5]);
    assert.equal(second[0].etag, first[1].etag, 'same bytes -> same ETag');
    const status = (await api(agent).get(`/api/uploads/${up.id}`).expect(200)).body.data.upload;
    assert.deepEqual(status.completedParts, range(1, 5));
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('refuses to complete while parts are missing, names them, and leaves the upload resumable', async () => {
    const { agent } = await signUp('missing@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 2, 4]);

    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.equal(res.body.data.reason, 'incomplete');
    assert.deepEqual(res.body.data.missingParts, [3, 5]);
    assert.equal((await dbRow(up.id)).status, 'uploading', 'claim was released');
    assert.equal(suite.fakeS3.stats.complete, 0);
    assert.equal(suite.fakeS3.objects.size, 0);

    await putPartsOk(agent, up.id, buf, [3, 5]);
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('detects a damaged (wrong-size) part that got into storage, and accepts the corrected re-upload', async () => {
    const { agent } = await signUp('damaged@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));
    suite.fakeS3.corruptPart((await dbRow(up.id)).storage_upload_id, 2, buf.subarray(10, 17)); // 7 bytes instead of 10

    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.deepEqual(res.body.data.missingParts, [2]);
    assert.equal(suite.fakeS3.stats.complete, 0);

    await putPartsOk(agent, up.id, buf, [2]);
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(md5(suite.fakeS3.objects.get((await dbRow(up.id)).object_key).data), md5(buf));
  });

  it('will not complete a part that was never announced in the manifest', async () => {
    const { agent } = await signUp('nomanifest@example.com');
    const buf = makeFile(25);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 2, 3]);
    await suite.pool.query('DELETE FROM upload_part_hashes WHERE upload_id = $1 AND part_number = 2', [up.id]);
    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.deepEqual(res.body.data.missingParts, [2]);
  });

  it('complete is idempotent, and concurrent completes finalize exactly once', async () => {
    const { agent } = await signUp('concurrent@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));

    const results = await Promise.all(Array.from({ length: 6 }, () => api(agent).post(`/api/uploads/${up.id}/complete`)));
    for (const r of results) assert.ok(r.status === 200 || (r.status === 409 && r.body.data.reason === 'in_progress'), `unexpected ${r.status}`);
    assert.ok(results.some((r) => r.status === 200));
    assert.equal(suite.fakeS3.stats.complete, 1);
    const again = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(again.body.data.upload.status, 'completed');
    assert.equal(suite.fakeS3.stats.complete, 1);
  });

  it('recovers when storage finished but the reply was lost (object exists, session gone)', async () => {
    const { agent } = await signUp('lostreply@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));
    suite.fakeS3.finishBehindTheScenes((await dbRow(up.id)).storage_upload_id);
    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(res.body.data.upload.status, 'completed');
    assert.equal(suite.fakeS3.stats.complete, 0);
  });

  it('a fresh "completing" claim blocks others; an abandoned one is taken over', async () => {
    const { agent } = await signUp('claim@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));
    await suite.pool.query(`UPDATE uploads SET status = 'completing' WHERE id = $1`, [up.id]);
    const blocked = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.equal(blocked.body.data.reason, 'in_progress');
    await backdate(up.id, '10 minutes');
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('returns a finished file instead of uploading it again', async () => {
    const { agent } = await signUp('dedupe@example.com');
    const buf = makeFile(45);
    const done = await H.uploadFully(suite, agent, buf);
    const again = await initiate(agent, buf).expect(200);
    assert.equal(again.body.data.upload.id, done.id);
    assert.equal(again.body.data.upload.status, 'completed');
    assert.equal(suite.fakeS3.stats.create, 1);
  });
});

describe('storage failures', () => {
  it('rides out transient storage errors (retried with backoff inside the SDK)', async () => {
    const { agent } = await signUp('transient@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 2]);
    suite.fakeS3.failNext('list', 2, 503);
    const res = await api(agent).get(`/api/uploads/${up.id}`).expect(200);
    assert.deepEqual(res.body.data.upload.completedParts, [1, 2]);
    assert.equal(suite.fakeS3.stats.list, 3);
  });

  it('reports a persistent outage as 502 and leaves the upload intact and resumable', async () => {
    const { agent } = await signUp('outage@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));
    suite.fakeS3.failNext('list', Infinity, 500);
    const res = await api(agent).post(`/api/uploads/${up.id}/complete`);
    assert.equal(res.status, 502);
    assert.equal(res.body.data.reason, 'storage_unavailable');
    assert.equal((await dbRow(up.id)).status, 'uploading');
    suite.fakeS3.clearFaults();
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('if assembling fails in storage, nothing is marked completed and a retry works', async () => {
    const { agent } = await signUp('assemblefail@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, range(1, 5));
    suite.fakeS3.failNext('complete', Infinity, 500);
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(502);
    const row = await dbRow(up.id);
    assert.equal(row.status, 'uploading');
    assert.equal(row.completed_at, null);
    suite.fakeS3.clearFaults();
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });
});

describe('cancel, expiry and isolation', () => {
  it('abort removes the storage upload, is idempotent, and stops further uploads', async () => {
    const { agent } = await signUp('abort@example.com');
    const buf = makeFile(45);
    const up = (await initiate(agent, buf).expect(201)).body.data.upload;
    await putPartsOk(agent, up.id, buf, [1, 2]);
    const res = await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
    assert.equal(res.body.data.upload.status, 'aborted');
    assert.equal(suite.fakeS3.multiparts.size, 0);
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
    assert.equal(suite.fakeS3.stats.abort, 1);
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    const fresh = await initiate(agent, buf).expect(201);
    assert.notEqual(fresh.body.data.upload.id, up.id);
  });

  it('a completed upload cannot be cancelled', async () => {
    const { agent } = await signUp('nocancel@example.com');
    const done = await H.uploadFully(suite, agent, makeFile(25));
    const res = await api(agent).post(`/api/uploads/${done.id}/abort`).expect(409);
    assert.equal(res.body.data.reason, 'already_completed');
  });

  it('a failed storage abort keeps the upload retryable instead of pretending it was cancelled', async () => {
    const { agent } = await signUp('abortfail@example.com');
    const up = (await initiate(agent, makeFile(25)).expect(201)).body.data.upload;
    suite.fakeS3.failNext('abort', Infinity, 500);
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(502);
    assert.equal((await dbRow(up.id)).status, 'uploading');
    suite.fakeS3.clearFaults();
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
  });

  it('GET reports "expired" when storage no longer knows the upload', async () => {
    const { agent } = await signUp('vanish@example.com');
    const up = (await initiate(agent, makeFile(45)).expect(201)).body.data.upload;
    suite.fakeS3.multiparts.clear();
    const res = await api(agent).get(`/api/uploads/${up.id}`).expect(200);
    assert.equal(res.body.data.upload.status, 'expired');
    assert.equal((await dbRow(up.id)).status, 'expired');
  });

  it('users cannot see or touch each other\'s uploads (404 everywhere)', async () => {
    const a = await signUp('owner@example.com');
    const b = await signUp('intruder@example.com');
    const buf = makeFile(45);
    const up = (await initiate(a.agent, buf).expect(201)).body.data.upload;
    await putPartsOk(a.agent, up.id, buf, range(1, 5));
    await api(b.agent).get(`/api/uploads/${up.id}`).expect(404);
    await sign(b.agent, up.id, buf, [1]).expect(404);
    await api(b.agent).post(`/api/uploads/${up.id}/complete`).expect(404);
    await api(b.agent).post(`/api/uploads/${up.id}/abort`).expect(404);
    assert.deepEqual((await api(b.agent).get('/api/uploads').expect(200)).body.data.uploads, []);
    assert.equal((await dbRow(up.id)).status, 'uploading');
  });

  it('lists only the caller\'s uploads, newest first, with publicUrl only for finished ones', async () => {
    const { agent } = await signUp('list@example.com');
    const u1 = await H.uploadFully(suite, agent, makeFile(25, 1), 1);
    const u2 = (await initiate(agent, makeFile(25, 2), 2).expect(201)).body.data.upload;
    const list = (await api(agent).get('/api/uploads').expect(200)).body.data.uploads;
    assert.deepEqual(list.map((u) => u.id), [u2.id, u1.id]);
    assert.equal(list[0].publicUrl, undefined);
    assert.ok(list[1].publicUrl);
  });

  it('expireStaleUploads aborts abandoned sessions in storage and leaves active ones alone', async () => {
    const { agent } = await signUp('stale@example.com');
    const stale = (await initiate(agent, makeFile(25, 1), 1).expect(201)).body.data.upload;
    const fresh = (await initiate(agent, makeFile(25, 2), 2).expect(201)).body.data.upload;
    await backdate(stale.id, '3 days');
    const uploadService = require('../src/services/uploadService');
    assert.equal(await uploadService.expireStaleUploads(), 1);
    assert.equal((await dbRow(stale.id)).status, 'expired');
    assert.equal((await dbRow(fresh.id)).status, 'uploading');
    assert.equal(suite.fakeS3.multiparts.size, 1);
    assert.equal(await uploadService.expireStaleUploads(), 0);
  });
});
