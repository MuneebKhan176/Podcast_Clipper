'use strict';

// The same failure and abuse cases, runnable against REAL storage:
//
//   R2_LIVE_TEST=1    uses your real bucket from the environment (CLOUD_ACCOUNT_ID, BUCKET_NAME, ACCESS_KEY_ID,
//                     SECRET_ACCESS_KEY, ...). Use a dedicated TEST bucket: it creates and deletes objects under
//                     uploads/ and outputs/.
//   R2_LIVE_TEST=fake runs the identical tests against the in-memory fake (to validate the tests themselves).
//   (unset)           skipped.
//
//   R2_LIVE_TEST=1 TEST_DATABASE_URL=postgres://.../podcast_clipper_test npm run test:r2
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { bootstrapLive, bootstrapWithStorage } = require('./helpers');

const MODE = process.env.R2_LIVE_TEST;
const MiB = 1024 * 1024;
const PART = 5 * MiB; // the smallest part size real S3/R2 accepts for non-final parts

describe(`real-storage failure and abuse cases (${MODE || 'skipped'})`, { skip: !MODE }, () => {
  const suite = { sent: [] };
  const H = require('./helpers/uploadHarness');
  const created = []; // upload ids to clean up
  let aws;

  const bytes = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 4099) b[i] = (i + seed) % 251; return b; };
  const api = (agent) => H.api(suite, agent);
  const fp = () => crypto.randomBytes(32).toString('hex');
  const body = (name, buf, fingerprint = fp()) => ({ filename: name, size: buf.length, contentType: 'video/mp4', fingerprint });
  const partOf = (buf, n) => buf.subarray((n - 1) * PART, Math.min(n * PART, buf.length));
  const signed = async (agent, id, buf, nums) => (await api(agent).post(`/api/uploads/${id}/parts/sign`,
    { parts: nums.map((n) => ({ partNumber: n, sha256: H.sha256Hex(partOf(buf, n)) })) }).expect(200)).body.data.parts;
  const start = async (agent, buf, fingerprint) => {
    const up = (await api(agent).post('/api/uploads', body('live.mp4', buf, fingerprint)).expect(201)).body.data.upload;
    created.push({ id: up.id, agent });
    return up;
  };

  before(async () => {
    const env = { UPLOAD_PART_SIZE_BYTES: String(PART), UPLOAD_MAX_BYTES: String(100 * MiB), UPLOAD_MAX_ACTIVE_PER_USER: '3',
      UPLOAD_URL_TTL_SECONDS: '3', UPLOAD_USER_QUOTA_BYTES: String(1024 * MiB), UPLOAD_GLOBAL_QUOTA_BYTES: String(1024 * MiB) };
    Object.assign(suite, MODE === 'fake' ? await bootstrapWithStorage(env) : bootstrapLive(env));
    if (MODE === 'fake') suite.fakeS3.cors = { origins: [suite.origin], methods: ['PUT'] };
    await suite.runMigrations();
    await suite.pool.query('TRUNCATE users, pending_users CASCADE');
    mock.method(suite.emailService, 'sendVerificationEmail', async (email, code) => { suite.sent.push({ email, code }); });
    aws = require('@aws-sdk/client-s3');
  });
  after(async () => {
    for (const { id, agent } of created) await api(agent).post(`/api/uploads/${id}/abort`).catch(() => {});
    mock.restoreAll();
    await suite.pool.end();
    if (suite.fakeS3) await suite.fakeS3.stop();
  });

  it('the storage self-check passes (CORS, signed length, idempotent PUT, expiry)', async () => {
    const results = await require('../scripts/check-storage').checkStorage({ origin: suite.origin });
    for (const r of results.filter((x) => x.severity === 'required')) assert.ok(r.ok, `${r.name}: ${r.detail} -> ${r.fix}`);
  });

  it('an oversized part is rejected by storage and nothing is stored', async () => {
    const { agent } = await H.signUp(suite, 'live1@example.com');
    const buf = bytes(PART * 2 + 1000, 1);
    const up = await start(agent, buf);
    const [p1] = await signed(agent, up.id, buf, [1]);
    const res = await fetch(p1.url, { method: 'PUT', body: Buffer.alloc(PART + 1, 7) });
    assert.ok(res.status >= 400 && res.status < 500, `expected a 4xx rejection, got ${res.status}`);
    const state = (await api(agent).get(`/api/uploads/${up.id}`).expect(200)).body.data.upload;
    assert.deepEqual(state.completedParts, []);
  });

  it('repeated PUTs are idempotent and a partial upload resumes from the checkpoint', async () => {
    const { agent } = await H.signUp(suite, 'live2@example.com');
    const buf = bytes(PART * 2 + 1234, 2);
    const f = fp();
    const up = await start(agent, buf, f);
    const [p1] = await signed(agent, up.id, buf, [1]);
    const a = await fetch(p1.url, { method: 'PUT', body: partOf(buf, 1) });
    const b = await fetch(p1.url, { method: 'PUT', body: partOf(buf, 1) });
    assert.ok(a.ok && b.ok);
    assert.equal(a.headers.get('etag'), b.headers.get('etag'));

    const again = (await api(agent).post('/api/uploads', body('live.mp4', buf, f)).expect(200)).body.data.upload; // "new session"
    assert.equal(again.id, up.id);
    assert.deepEqual(again.completedParts, [1]);
    for (const p of await signed(agent, up.id, buf, [2, 3])) {
      assert.ok((await fetch(p.url, { method: 'PUT', body: partOf(buf, p.partNumber) })).ok);
    }
    const done = (await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200)).body.data.upload;
    assert.equal(done.status, 'completed');
    assert.match(done.partManifestDigest, /^[0-9a-f]{64}$/);
  });

  it('expired URLs are refused', async () => {
    const { agent } = await H.signUp(suite, 'live3@example.com');
    const buf = bytes(PART + 10, 3);
    const up = await start(agent, buf);
    const [p1] = await signed(agent, up.id, buf, [1]);
    await new Promise((r) => setTimeout(r, 4500)); // lifetime is 3 s
    const res = await fetch(p1.url, { method: 'PUT', body: partOf(buf, 1) });
    assert.ok(res.status >= 400 && res.status < 500, `expected an expiry rejection, got ${res.status}`);
  });

  it('cancelling frees the upload; the old URL no longer stores anything', async () => {
    const { agent } = await H.signUp(suite, 'live4@example.com');
    const buf = bytes(PART + 10, 4);
    const up = await start(agent, buf);
    const [p1] = await signed(agent, up.id, buf, [1]);
    await fetch(p1.url, { method: 'PUT', body: partOf(buf, 1) });
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
    const late = await fetch(p1.url, { method: 'PUT', body: partOf(buf, 1) });
    assert.ok(late.status >= 400, `a cancelled upload must not accept parts (got ${late.status})`);
  });

  it('concurrent starts cannot exceed the active-upload limit', async () => {
    const { agent } = await H.signUp(suite, 'live5@example.com');
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      api(agent).post('/api/uploads', body(`c${i}.mp4`, bytes(PART + 5, i)))));
    for (const r of results.filter((x) => x.status === 201)) created.push({ id: r.body.data.upload.id, agent });
    assert.equal(results.filter((r) => r.status === 201).length, 3);
    assert.equal(results.filter((r) => r.status === 429).length, 3);
  });

  it('a verified output lets the source be deleted for real; the output survives', async () => {
    const { agent } = await H.signUp(suite, 'live6@example.com');
    const buf = bytes(PART + 4321, 6);
    const up = await start(agent, buf);
    for (const p of await signed(agent, up.id, buf, [1, 2])) {
      assert.ok((await fetch(p.url, { method: 'PUT', body: partOf(buf, p.partNumber) })).ok);
    }
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);

    const row = await H.dbRow(suite, up.id);
    const s3 = new aws.S3Client({ region: 'auto', forcePathStyle: true,
      endpoint: process.env.CLOUD_ENDPOINT || `https://${process.env.CLOUD_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: process.env.ACCESS_KEY_ID, secretAccessKey: process.env.SECRET_ACCESS_KEY },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
    const outKey = `outputs/${up.id}/clip.mp4`;
    await s3.send(new aws.PutObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: outKey, Body: Buffer.alloc(2048, 1) }));

    const retention = require('../src/services/sourceRetentionService');
    await require('./helpers/uploadHarness').verifyAll(); // read the REAL stored object back and prove it
    await retention.recordProcessingSuccess(up.id, [{ key: outKey, sizeBytes: 2048 }]);
    assert.equal((await retention.deleteProcessedSources()).deleted, 1);

    const head = (key) => s3.send(new aws.HeadObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: key })).then(() => true, () => false);
    assert.equal(await head(row.object_key), false, 'source deleted');
    assert.equal(await head(outKey), true, 'output untouched');
    await s3.send(new aws.DeleteObjectCommand({ Bucket: process.env.BUCKET_NAME, Key: outKey }));
  });
});
