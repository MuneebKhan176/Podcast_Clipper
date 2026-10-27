'use strict';

// In-memory, S3-compatible server (path-style) used by the tests. It runs the REAL AWS SDK code paths and
// verifies the SigV4 signature of presigned URLs the way R2/S3 do: signed headers (notably content-length)
// must match the request, and the URL must not be expired. It also supports fault injection, CORS,
// object deletion and lifecycle rules, so the failure/abuse tests exercise realistic behavior.
const http = require('http');
const crypto = require('crypto');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xmlUnescape = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

class FakeS3 {
  constructor({ bucket = 'test-bucket', accessKeyId = 'AKIATESTTESTTESTTEST', secretAccessKey = 'test-secret-access-key', region = 'auto' } = {}) {
    Object.assign(this, { bucket, accessKeyId, secretAccessKey, region });
    this.multiparts = new Map(); // uploadId -> { key, parts: Map(n -> { etag, data, checksum }) }
    this.objects = new Map(); // key -> { data, etag }
    this.lifecycle = null; // last lifecycle XML received
    this.cors = null; // { origins: [...] }  (null = no CORS rule configured, like a fresh R2 bucket)
    this.enforceChecksums = true; // false = storage ignores a signed SHA-256 (like a service that does not support it)
    this.reportChecksums = true; // false = ListParts omits per-part SHA-256 (like a service that does not return them)
    this.enforceSignatures = true; // false = lenient storage that ignores signed headers (to test our 2nd layer)
    this.clockSkewSeconds = 0; // pretend time has passed (expired URL tests)
    this.stats = this.freshStats();
    this.faults = [];
  }

  freshStats() {
    return { create: 0, putPart: 0, list: 0, complete: 0, abort: 0, head: 0, delete: 0, getObject: 0, rejected: 0 };
  }
  resetStats() { this.stats = this.freshStats(); }
  reset() {
    this.multiparts.clear(); this.objects.clear(); this.faults = []; this.lifecycle = null;
    this.cors = null; this.enforceSignatures = true; this.enforceChecksums = true; this.reportChecksums = true; this.clockSkewSeconds = 0; this.resetStats();
  }

  /** Make the next `count` calls of `op` fail with an HTTP status (Infinity = until clearFaults). */
  failNext(op, count = 1, status = 503) { this.faults.push({ op, remaining: count, status }); }
  clearFaults() { this.faults = []; }
  activeUploadIds() { return [...this.multiparts.keys()]; }

  // ---- backdoors that let tests create situations the API itself would never allow
  putObject(key, data) { const buf = Buffer.from(data); this.objects.set(key, { data: buf, etag: `"${md5(buf)}"` }); }
  corruptPart(uploadId, partNumber, data) {
    const buf = Buffer.from(data);
    this.multiparts.get(uploadId).parts.set(partNumber, { etag: `"${md5(buf)}"`, data: buf });
  }
  corruptObject(key, offset) { const o = this.objects.get(key); o.data[offset] ^= 0xff; }
  storedBytes(uploadId) { return [...this.multiparts.get(uploadId).parts.values()].reduce((s, p) => s + p.data.length, 0); }
  /** As if storage finished a "complete" whose answer never reached us (crash / network). */
  finishBehindTheScenes(uploadId) {
    const mp = this.multiparts.get(uploadId);
    const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]);
    const data = Buffer.concat(ordered.map(([, p]) => p.data));
    this.objects.set(mp.key, { data, etag: `"${md5(data)}-${ordered.length}"` });
    this.multiparts.delete(uploadId);
  }

  start() {
    this.server = http.createServer((req, res) => this.handle(req, res).catch((e) => { console.error('fakeS3 crash', e); res.writeHead(500); res.end(); }));
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.endpoint = `http://127.0.0.1:${this.server.address().port}`;
        resolve(this);
      });
    });
  }
  stop() {
    return new Promise((resolve) => { this.server.closeAllConnections?.(); this.server.close(() => resolve()); });
  }

  consumeFault(op) {
    const fault = this.faults.find((f) => f.op === op && f.remaining > 0);
    if (!fault) return null;
    fault.remaining -= 1;
    return fault.status;
  }
  send(res, status, body = '', headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/xml', 'Content-Length': Buffer.byteLength(body), ...headers });
    res.end(body);
  }
  error(res, status, code, message) {
    this.stats.rejected += status === 403 || status === 400 ? 1 : 0;
    this.send(res, status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message></Error>`);
  }

  /** Verifies a presigned URL exactly like S3 does. Returns null when valid, else { status, code, message }. */
  verifyPresigned(req, url) {
    const q = url.searchParams;
    if (!q.has('X-Amz-Signature')) return { status: 403, code: 'AccessDenied', message: 'Request is not signed' };
    const [accessKey, date, region, service] = (q.get('X-Amz-Credential') || '').split('/');
    if (accessKey !== this.accessKeyId) return { status: 403, code: 'InvalidAccessKeyId', message: 'unknown key' };

    const amzDate = q.get('X-Amz-Date') || '';
    const signedAt = Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15));
    const nowMs = Date.now() + this.clockSkewSeconds * 1000;
    if (nowMs > signedAt + Number(q.get('X-Amz-Expires')) * 1000) return { status: 403, code: 'AccessDenied', message: 'Request has expired' };

    const signedHeaders = (q.get('X-Amz-SignedHeaders') || '').split(';');
    const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(req.headers[h] ?? '').trim()}\n`).join('');
    const pairs = [...url.searchParams.entries()]
      .filter(([k]) => k !== 'X-Amz-Signature')
      .map(([k, v]) => [rfc3986(k), rfc3986(v)])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join('&');
    const rawPath = req.url.split('?')[0];
    const payloadHash = q.get('X-Amz-Content-Sha256') || 'UNSIGNED-PAYLOAD';
    const canonicalRequest = [req.method, rawPath, canonicalQuery, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\n');
    const scope = `${date}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest).toString('hex')].join('\n');
    const key = hmac(hmac(hmac(hmac(`AWS4${this.secretAccessKey}`, date), region), service), 'aws4_request');
    const expected = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
    if (expected !== q.get('X-Amz-Signature')) return { status: 403, code: 'SignatureDoesNotMatch', message: 'The request signature we calculated does not match' };
    return null;
  }

  async handle(req, res) {
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      return; // the client vanished mid-body: nothing is stored, exactly like real storage
    }
    const body = Buffer.concat(chunks);

    const url = new URL(req.url, 'http://fake');
    const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/');
    const key = rest.join('/');
    const q = url.searchParams;
    const uploadId = q.get('uploadId');

    // ---- CORS preflight (a fresh bucket has no rule: the browser's PUT would be blocked)
    if (req.method === 'OPTIONS') {
      const origin = req.headers.origin;
      const wanted = req.headers['access-control-request-method'];
      if (this.cors && this.cors.origins.includes(origin) && (this.cors.methods || ['PUT']).includes(wanted)) {
        res.writeHead(200, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': (this.cors.methods || ['PUT']).join(', '),
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Max-Age': '3600',
        });
        return res.end();
      }
      res.writeHead(403);
      return res.end();
    }

    if (bucket !== this.bucket) return this.error(res, 404, 'NoSuchBucket', 'bucket');

    // ---- Bucket lifecycle configuration
    if (!key && q.has('lifecycle')) {
      if (req.method === 'PUT') { this.lifecycle = body.toString('utf8'); return this.send(res, 200); }
      if (req.method === 'GET') return this.lifecycle ? this.send(res, 200, this.lifecycle) : this.error(res, 404, 'NoSuchLifecycleConfiguration', 'none');
    }

    // ---- CreateMultipartUpload
    if (req.method === 'POST' && q.has('uploads')) {
      this.stats.create++;
      const f = this.consumeFault('create');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      const id = `mpu-${crypto.randomBytes(8).toString('hex')}`;
      this.multiparts.set(id, { key, parts: new Map() });
      return this.send(res, 200, `<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }

    // ---- UploadPart (browser PUT to a presigned URL)
    if (req.method === 'PUT' && q.has('partNumber')) {
      this.stats.putPart++;
      const f = this.consumeFault('putPart');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      if (this.enforceSignatures) {
        const bad = this.verifyPresigned(req, url);
        if (bad) return this.error(res, bad.status, bad.code, bad.message);
      }
      const mp = this.multiparts.get(uploadId);
      if (!mp) return this.error(res, 404, 'NoSuchUpload', 'The specified upload does not exist.');
      const claimed = q.get('x-amz-checksum-sha256');
      if (claimed && this.enforceChecksums && crypto.createHash('sha256').update(body).digest('base64') !== claimed) {
        return this.error(res, 400, 'BadDigest', 'The SHA-256 you specified did not match the calculated checksum.');
      }
      const etag = `"${md5(body)}"`;
      mp.parts.set(Number(q.get('partNumber')), { etag, data: body, checksum: claimed || null });
      return this.send(res, 200, '', { ETag: etag });
    }

    // ---- PutObject (single-shot upload, used by tests to create processing outputs)
    if (req.method === 'PUT' && key && !q.has('partNumber') && !q.has('lifecycle')) {
      const f = this.consumeFault('putObject');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      this.putObject(key, body);
      return this.send(res, 200, '', { ETag: this.objects.get(key).etag });
    }

    // ---- ListParts
    if (req.method === 'GET' && uploadId) {
      this.stats.list++;
      const f = this.consumeFault('list');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      const mp = this.multiparts.get(uploadId);
      if (!mp) return this.error(res, 404, 'NoSuchUpload', 'The specified upload does not exist.');
      const marker = Number(q.get('part-number-marker') || 0);
      const max = Number(q.get('max-parts') || 1000);
      const all = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]).filter(([n]) => n > marker);
      const page = all.slice(0, max);
      const truncated = all.length > page.length;
      const next = page.length ? page[page.length - 1][0] : marker;
      const partsXml = page
        .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><LastModified>${new Date().toISOString()}</LastModified><ETag>${xmlEscape(p.etag)}</ETag><Size>${p.data.length}</Size>${p.checksum && this.reportChecksums ? `<ChecksumSHA256>${p.checksum}</ChecksumSHA256>` : ''}</Part>`)
        .join('');
      return this.send(res, 200, `<?xml version="1.0"?><ListPartsResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${uploadId}</UploadId><PartNumberMarker>${marker}</PartNumberMarker><NextPartNumberMarker>${next}</NextPartNumberMarker><MaxParts>${max}</MaxParts><IsTruncated>${truncated}</IsTruncated>${partsXml}</ListPartsResult>`);
    }

    // ---- CompleteMultipartUpload
    if (req.method === 'POST' && uploadId) {
      this.stats.complete++;
      const f = this.consumeFault('complete');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      const mp = this.multiparts.get(uploadId);
      if (!mp) return this.error(res, 404, 'NoSuchUpload', 'The specified upload does not exist.');
      const requested = [...body.toString('utf8').matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((m) => ({
        n: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(m[1])[1]),
        etag: xmlUnescape(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1])[1]),
      }));
      for (let i = 0; i < requested.length; i++) {
        const stored = mp.parts.get(requested[i].n);
        if (!stored || stored.etag !== requested[i].etag) return this.error(res, 400, 'InvalidPart', `part ${requested[i].n}`);
        if (i > 0 && requested[i].n <= requested[i - 1].n) return this.error(res, 400, 'InvalidPartOrder', 'order');
      }
      const data = Buffer.concat(requested.map((r) => mp.parts.get(r.n).data));
      const etag = `"${md5(data)}-${requested.length}"`;
      this.objects.set(mp.key, { data, etag });
      this.multiparts.delete(uploadId);
      return this.send(res, 200, `<?xml version="1.0"?><CompleteMultipartUploadResult><Location>x</Location><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><ETag>${xmlEscape(etag)}</ETag></CompleteMultipartUploadResult>`);
    }

    // ---- AbortMultipartUpload
    if (req.method === 'DELETE' && uploadId) {
      this.stats.abort++;
      const f = this.consumeFault('abort');
      if (f) return this.error(res, f, 'ServiceUnavailable', 'injected');
      if (!this.multiparts.has(uploadId)) return this.error(res, 404, 'NoSuchUpload', 'The specified upload does not exist.');
      this.multiparts.delete(uploadId);
      return this.send(res, 204);
    }

    // ---- DeleteObject (idempotent: missing keys are not an error, like S3)
    if (req.method === 'DELETE') {
      this.stats.delete++;
      const f = this.consumeFault('delete');
      if (f) return this.error(res, f, 'InternalError', 'injected');
      this.objects.delete(key);
      return this.send(res, 204);
    }

    // ---- GetObject (supports Range, which is how the server reads the stored file back to verify it)
    if (req.method === 'GET' && key && !uploadId) {
      this.stats.getObject++;
      const f = this.consumeFault('getObject');
      if (f) return this.error(res, f, 'InternalError', 'injected');
      const obj = this.objects.get(key);
      if (!obj) return this.error(res, 404, 'NoSuchKey', 'The specified key does not exist.');
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      const [from, to] = range ? [Number(range[1]), Math.min(Number(range[2]), obj.data.length - 1)] : [0, obj.data.length - 1];
      const slice = obj.data.subarray(from, to + 1);
      res.writeHead(range ? 206 : 200, { 'Content-Length': slice.length, 'Content-Range': `bytes ${from}-${to}/${obj.data.length}`, ETag: obj.etag, 'Content-Type': 'application/octet-stream' });
      return res.end(slice);
    }

    // ---- HeadObject
    if (req.method === 'HEAD') {
      this.stats.head++;
      const f = this.consumeFault('head');
      if (f) { res.writeHead(f); return res.end(); }
      const obj = this.objects.get(key);
      if (!obj) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Length': obj.data.length, ETag: obj.etag });
      return res.end();
    }

    return this.error(res, 400, 'NotImplemented', `${req.method} ${req.url}`);
  }
}

module.exports = { FakeS3, md5, sha256 };
