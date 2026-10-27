'use strict';

// Shared plumbing for the upload test suites: a real app + Postgres + FakeS3 per test file.
const { before, beforeEach, after, mock } = require('node:test');
const crypto = require('crypto');
const request = require('supertest');
const { bootstrapWithStorage } = require('../helpers');

const PART = 10; // bytes per part in tests (production default is 8 MiB)

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fingerprint = (n) => sha256Hex(`file-${n}`);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Deterministic "video" bytes, so assembled objects can be compared byte-for-byte. */
function makeFile(size, seed = 1) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) % 251;
  return buf;
}
const sliceOf = (buf, n) => buf.subarray((n - 1) * PART, Math.min(n * PART, buf.length));

/** Registers the hooks that start the app, Postgres and FakeS3, and resets state between tests. */
function setupSuite(envOverrides = {}) {
  const suite = { sent: [] };
  before(async () => {
    Object.assign(suite, await bootstrapWithStorage({
      UPLOAD_PART_SIZE_BYTES: String(PART),
      UPLOAD_MAX_BYTES: '10000',
      UPLOAD_MAX_ACTIVE_PER_USER: '3',
      UPLOAD_COMPLETE_STALE_SECONDS: '120',
      UPLOAD_URL_TTL_SECONDS: '900',
      UPLOAD_BYTE_CHECK_INTERVAL_SECONDS: '0',
      ...envOverrides,
    }));
    await suite.runMigrations();
    mock.method(suite.emailService, 'sendVerificationEmail', async (email, code) => { suite.sent.push({ email, code }); });
  });
  beforeEach(async () => {
    suite.sent.length = 0;
    suite.fakeS3.reset();
    await suite.pool.query('TRUNCATE users, pending_users CASCADE');
  });
  after(async () => {
    mock.restoreAll();
    await suite.pool.end();
    await suite.fakeS3.stop();
  });
  return suite;
}

async function signUp(suite, email) {
  const username = email.split('@')[0];
  await request(suite.app).post('/api/auth/register').set('Origin', suite.origin)
    .send({ username, email, password: 'Str0ngPass!', confirmPassword: 'Str0ngPass!' }).expect(201);
  const agent = request.agent(suite.app);
  const res = await agent.post('/api/auth/verify-email').set('Origin', suite.origin)
    .send({ email, code: suite.sent.at(-1).code }).expect(201);
  return { agent, user: res.body.data.user };
}

const api = (suite, agent) => ({
  post: (path, body) => agent.post(path).set('Origin', suite.origin).send(body),
  get: (path) => agent.get(path),
});

const initiateBody = (buf, n = 1, extra = {}) => ({
  filename: `episode-${n}.mp4`, size: buf.length, contentType: 'video/mp4', fingerprint: fingerprint(n), ...extra,
});
// NOT async on purpose: it must return the chainable supertest request so callers can .expect(...).
const initiate = (suite, agent, buf, n = 1, extra = {}) => api(suite, agent).post('/api/uploads', initiateBody(buf, n, extra));

const signBody = (buf, partNumbers, hashOverrides = {}) => ({
  parts: partNumbers.map((n) => ({ partNumber: n, sha256: hashOverrides[n] ?? sha256Hex(sliceOf(buf, n)) })),
});
const sign = (suite, agent, uploadId, buf, partNumbers, hashOverrides) =>
  api(suite, agent).post(`/api/uploads/${uploadId}/parts/sign`, signBody(buf, partNumbers, hashOverrides));

/** Signs the parts and PUTs their bytes straight to "storage", exactly like the browser does. */
async function putParts(suite, agent, uploadId, buf, partNumbers, { bytes } = {}) {
  const res = await sign(suite, agent, uploadId, buf, partNumbers).expect(200);
  const out = [];
  for (const { partNumber, url } of res.body.data.parts) {
    const body = bytes?.[partNumber] ?? sliceOf(buf, partNumber);
    const r = await fetch(url, { method: 'PUT', body });
    out.push({ partNumber, status: r.status, etag: r.headers.get('etag'), url });
  }
  return out;
}
async function putPartsOk(...args) {
  const out = await putParts(...args);
  for (const r of out) if (r.status !== 200) throw new Error(`part ${r.partNumber} PUT returned ${r.status}`);
  return out;
}

/** Full happy path: start, send every part, complete. Returns the completed upload. */
async function uploadFully(suite, agent, buf, n = 1) {
  const up = (await initiate(suite, agent, buf, n).expect(201)).body.data.upload;
  await putPartsOk(suite, agent, up.id, buf, range(1, up.totalParts));
  const res = await api(suite, agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  return res.body.data.upload;
}

/** Runs the independent read-back verification (what the background sweep does) until nothing is left to verify. */
async function verifyAll() {
  const integrity = require('../../src/services/integrityService');
  const total = { verified: 0, failed: 0, retried: 0, unverifiable: 0, requeued: 0 };
  for (let i = 0; i < 20; i++) {
    const r = await integrity.verifyCompletedUploads();
    for (const k of Object.keys(total)) total[k] += r[k];
    if (r.verified + r.failed + r.retried + r.unverifiable === 0) break;
  }
  return total;
}

const dbRow = async (suite, id) => (await suite.pool.query('SELECT * FROM uploads WHERE id = $1', [id])).rows[0];

// The updated_at trigger rewrites the column on every UPDATE, so disable it while faking an old timestamp.
const backdate = (suite, id, interval, column = 'updated_at') =>
  suite.pool.query(`
    ALTER TABLE uploads DISABLE TRIGGER uploads_set_updated_at;
    UPDATE uploads SET ${column} = now() - interval '${interval}' WHERE id = '${id}';
    ALTER TABLE uploads ENABLE TRIGGER uploads_set_updated_at;`);

module.exports = {
  PART, sha256Hex, fingerprint, range, makeFile, sliceOf, setupSuite, signUp, api, initiateBody, initiate,
  signBody, sign, putParts, putPartsOk, uploadFully, verifyAll, dbRow, backdate,
};
