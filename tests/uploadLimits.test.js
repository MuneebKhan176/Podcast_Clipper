'use strict';

// P0: a signed URL must not allow a part larger than its expected size, and abuse must be contained
// even if storage were lenient. These tests use a fake storage that verifies the REAL SigV4 signature.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { md5 } = require('./helpers/fakeS3');
const H = require('./helpers/uploadHarness');

const { PART, range, makeFile, sha256Hex, sliceOf } = H;
const suite = H.setupSuite();
const api = (agent) => H.api(suite, agent);
const initiate = (agent, buf, n, extra) => H.initiate(suite, agent, buf, n, extra);
const signUp = (email) => H.signUp(suite, email);
const dbRow = (id) => H.dbRow(suite, id);

async function startUpload(email, size = 45) {
  const { agent } = await signUp(email);
  const buf = makeFile(size);
  const up = (await initiate(agent, buf).expect(201)).body.data.upload;
  return { agent, buf, up };
}
const urlFor = async (agent, up, buf, n) =>
  (await H.sign(suite, agent, up.id, buf, [n]).expect(200)).body.data.parts[0].url;
const storedBytes = async (up) => suite.fakeS3.storedBytes((await dbRow(up.id)).storage_upload_id);

describe('signed URLs enforce the exact part size (storage rejects the rest)', () => {
  it('rejects a body LARGER than the signed length, and stores nothing', async () => {
    const { agent, buf, up } = await startUpload('big@example.com');
    const url = await urlFor(agent, up, buf, 1);
    const res = await fetch(url, { method: 'PUT', body: Buffer.alloc(PART * 1000, 1) });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /SignatureDoesNotMatch/);
    assert.equal(await storedBytes(up), 0, 'not a single byte of the oversized body was stored');
  });

  it('rejects a body one byte larger or smaller', async () => {
    const { agent, buf, up } = await startUpload('onebyte@example.com');
    const url = await urlFor(agent, up, buf, 2);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(PART + 1) })).status, 403);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(PART - 1) })).status, 403);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(0) })).status, 403);
    assert.equal(await storedBytes(up), 0);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(PART) })).status, 200);
  });

  it('the short last part is bound to ITS length (5 bytes), not the full part size', async () => {
    const { agent, buf, up } = await startUpload('last@example.com');
    const url = await urlFor(agent, up, buf, 5);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(PART) })).status, 403);
    assert.equal((await fetch(url, { method: 'PUT', body: sliceOf(buf, 5) })).status, 200);
  });

  it('a URL cannot be repointed at another part number or another upload', async () => {
    const { agent, buf, up } = await startUpload('swap@example.com');
    const url = new URL(await urlFor(agent, up, buf, 2));
    url.searchParams.set('partNumber', '3');
    assert.equal((await fetch(url, { method: 'PUT', body: sliceOf(buf, 3) })).status, 403);
    const other = new URL(await urlFor(agent, up, buf, 2));
    other.searchParams.set('uploadId', 'mpu-doesnotexist');
    assert.equal((await fetch(other, { method: 'PUT', body: sliceOf(buf, 2) })).status, 403);
    assert.equal(await storedBytes(up), 0);
  });

  it('refuses an unsigned or tampered URL', async () => {
    const { agent, buf, up } = await startUpload('unsigned@example.com');
    const url = new URL(await urlFor(agent, up, buf, 1));
    const noSig = new URL(url); noSig.searchParams.delete('X-Amz-Signature');
    assert.equal((await fetch(noSig, { method: 'PUT', body: sliceOf(buf, 1) })).status, 403);
    const tampered = new URL(url); tampered.searchParams.set('X-Amz-Signature', 'a'.repeat(64));
    assert.equal((await fetch(tampered, { method: 'PUT', body: sliceOf(buf, 1) })).status, 403);
  });

  it('refuses to even create an unbounded URL (no length = programming error, not a silent hole)', async () => {
    const storage = require('../src/services/storageService');
    assert.throws(() => storage.presignUploadPart({ key: 'k', uploadId: 'u', partNumber: 1, expiresInSeconds: 60 }), RangeError);
    assert.throws(() => storage.presignUploadPart({ key: 'k', uploadId: 'u', partNumber: 1, contentLength: 0, expiresInSeconds: 60 }), RangeError);
  });

  it('with checksum signing enabled, storage also rejects altered bytes', async () => {
    // Exercise the opt-in path directly: the SHA-256 is bound into the signed URL.
    const storage = require('../src/services/storageService');
    const { agent, buf, up } = await startUpload('checksum@example.com');
    const row = await dbRow(up.id);
    const good = await storage.presignUploadPart({ key: row.object_key, uploadId: row.storage_upload_id, partNumber: 1, contentLength: PART, sha256Hex: sha256Hex(sliceOf(buf, 1)), expiresInSeconds: 60 });
    const evil = Buffer.alloc(PART, 9);
    assert.equal((await fetch(good, { method: 'PUT', body: evil })).status, 400, 'same size, different bytes: rejected as BadDigest');
    assert.equal((await fetch(good, { method: 'PUT', body: sliceOf(buf, 1) })).status, 200);
  });
});

describe('repeated, expired, partial and cancelled uploads', () => {
  it('repeating the same PUT many times is idempotent: one part, same ETag, correct final file', async () => {
    const { agent, buf, up } = await startUpload('repeat@example.com');
    const url = await urlFor(agent, up, buf, 1);
    const etags = [];
    for (let i = 0; i < 5; i++) etags.push((await fetch(url, { method: 'PUT', body: sliceOf(buf, 1) })).headers.get('etag'));
    assert.equal(new Set(etags).size, 1);
    assert.equal(await storedBytes(up), PART, 'no growth from repetition');
    await H.putPartsOk(suite, agent, up.id, buf, range(2, 5));
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(md5(suite.fakeS3.objects.get((await dbRow(up.id)).object_key).data), md5(buf));
  });

  it('re-sending different bytes of the right size replaces the part (last write wins, size stays bounded)', async () => {
    const { agent, buf, up } = await startUpload('replace@example.com');
    const url = await urlFor(agent, up, buf, 1);
    await fetch(url, { method: 'PUT', body: Buffer.alloc(PART, 1) });
    await fetch(url, { method: 'PUT', body: sliceOf(buf, 1) });
    assert.equal(await storedBytes(up), PART);
    await H.putPartsOk(suite, agent, up.id, buf, range(2, 5));
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
    assert.equal(md5(suite.fakeS3.objects.get((await dbRow(up.id)).object_key).data), md5(buf));
  });

  it('expired URLs are refused; fresh ones work and the upload carries on', async () => {
    const { agent, buf, up } = await startUpload('expired@example.com');
    const old = await urlFor(agent, up, buf, 1);
    suite.fakeS3.clockSkewSeconds = 901; // time passes: past the 900 s lifetime
    const res = await fetch(old, { method: 'PUT', body: sliceOf(buf, 1) });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /expired/i);
    suite.fakeS3.clockSkewSeconds = 0;
    const fresh = await urlFor(agent, up, buf, 1);
    assert.equal((await fetch(fresh, { method: 'PUT', body: sliceOf(buf, 1) })).status, 200);
  });

  it('a connection that dies mid-body stores nothing, and the part is reported as still missing', async () => {
    const { agent, buf, up } = await startUpload('partial@example.com');
    const url = new URL(await urlFor(agent, up, buf, 1));
    await new Promise((resolve) => {
      const req = http.request({ method: 'PUT', hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers: { 'Content-Length': PART } });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.write(sliceOf(buf, 1).subarray(0, 4)); // only 4 of 10 bytes
      setTimeout(() => req.destroy(), 30);
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await storedBytes(up), 0);
    const status = (await api(agent).get(`/api/uploads/${up.id}`).expect(200)).body.data.upload;
    assert.deepEqual(status.completedParts, []);
  });

  it('cancelling mid-upload frees everything stored, and old URLs stop working', async () => {
    const { agent, buf, up } = await startUpload('cancel@example.com');
    const url = await urlFor(agent, up, buf, 1);
    await fetch(url, { method: 'PUT', body: sliceOf(buf, 1) });
    await api(agent).post(`/api/uploads/${up.id}/abort`).expect(200);
    assert.equal(suite.fakeS3.multiparts.size, 0);
    const late = await fetch(url, { method: 'PUT', body: sliceOf(buf, 1) });
    assert.equal(late.status, 404, 'the multipart upload no longer exists: nothing can be stored');
  });

  it('a part number outside 1..N can never be signed, so it can never be stored', async () => {
    const { agent, up } = await startUpload('range@example.com');
    const h = sha256Hex('x');
    await api(agent).post(`/api/uploads/${up.id}/parts/sign`, { parts: [{ partNumber: 6, sha256: h }] }).expect(400);
    await api(agent).post(`/api/uploads/${up.id}/parts/sign`, { parts: [{ partNumber: 10000, sha256: h }] }).expect(400);
  });
});

describe('second layer: what storage really holds is audited (storage that does NOT enforce signatures)', () => {
  // These simulate a storage service that ignores the signed length, to prove the app still contains the damage.
  async function lenientOversizedUpload(email) {
    const ctx = await startUpload(email);
    suite.fakeS3.enforceSignatures = false;
    const url = await urlFor(ctx.agent, ctx.up, ctx.buf, 1);
    assert.equal((await fetch(url, { method: 'PUT', body: Buffer.alloc(PART * 50, 3) })).status, 200, 'lenient storage accepted the oversized part');
    suite.fakeS3.enforceSignatures = true;
    return ctx;
  }

  it('complete() refuses oversized stored parts and terminates the session, freeing the bytes', async () => {
    const { agent, buf, up } = await lenientOversizedUpload('lenient1@example.com');
    await H.putPartsOk(suite, agent, up.id, buf, range(2, 5));
    const res = await api(agent).post(`/api/uploads/${up.id}/complete`).expect(409);
    assert.equal(res.body.data.reason, 'part_size_violation');
    const row = await dbRow(up.id);
    assert.equal(row.status, 'aborted');
    assert.equal(row.end_reason, 'part_size_violation');
    assert.equal(suite.fakeS3.multiparts.size, 0, 'the oversized bytes were freed');
    assert.equal(suite.fakeS3.objects.size, 0, 'nothing was assembled');
    await H.sign(suite, agent, up.id, buf, [1]).expect(409); // and no more can be added
  });

  it('the background byte audit finds and terminates it without any client request', async () => {
    const { agent, buf, up } = await lenientOversizedUpload('lenient2@example.com');
    const healthy = (await initiate(agent, makeFile(25, 2), 2).expect(201)).body.data.upload;
    const uploadService = require('../src/services/uploadService');
    assert.equal(await uploadService.enforceByteLimits(), 1);
    assert.equal((await dbRow(up.id)).status, 'aborted');
    assert.equal((await dbRow(healthy.id)).status, 'uploading', 'healthy sessions are left alone');
    assert.ok((await dbRow(healthy.id)).bytes_checked_at, 'and are marked as audited');
    assert.equal(suite.fakeS3.multiparts.size, 1);
    assert.equal(await uploadService.enforceByteLimits(), 0);
  });

  it('GET and resume also stop an oversized session (409) instead of reporting progress', async () => {
    const { agent, buf, up } = await lenientOversizedUpload('lenient3@example.com');
    const res = await api(agent).get(`/api/uploads/${up.id}`).expect(409);
    assert.equal(res.body.data.reason, 'part_size_violation');
    assert.equal(suite.fakeS3.multiparts.size, 0);
    const fresh = await initiate(agent, buf).expect(201); // a clean session can be started again
    assert.notEqual(fresh.body.data.upload.id, up.id);
  });
});
