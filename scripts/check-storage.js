'use strict';

// Verifies, against the REAL bucket in your .env, every storage behavior the upload system relies on.
// Run it after changing bucket/CORS settings and BEFORE accepting uploads from the public:
//
//     npm run check:storage
//
// It creates a throw-away multipart upload under uploads/_healthcheck/, probes it, and aborts it.
const crypto = require('crypto');
const config = require('../src/config/env');
const storage = require('../src/services/storageService');
const { SOURCE_PREFIX } = require('../src/utils/storageLayout');

const CORS_FIX =
  'Bucket > Settings > CORS policy: [{"AllowedOrigins":["<ORIGIN>"],"AllowedMethods":["PUT","GET","HEAD"],' +
  '"AllowedHeaders":["*"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":3600}]';

const put = (url, body) => fetch(url, { method: 'PUT', body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkStorage({ origin = config.frontendOrigin, expiryWaitMs = 2500 } = {}) {
  const results = [];
  const add = (name, ok, detail = '', fix = '', severity = 'required') => results.push({ name, ok, detail, fix, severity });

  const key = `${SOURCE_PREFIX}_healthcheck/${crypto.randomUUID()}.bin`;
  let uploadId;
  try {
    uploadId = await storage.createMultipartUpload({ key, contentType: 'application/octet-stream' });
    add('Credentials, account id and bucket name work (create multipart upload)', true);
  } catch (err) {
    add('Credentials, account id and bucket name work (create multipart upload)', false, `${err.name}: ${err.message}`,
      'Check CLOUD_ACCOUNT_ID, BUCKET_NAME, ACCESS_KEY_ID, SECRET_ACCESS_KEY, and that the R2 token has Object Read & Write on this bucket.');
    return results;
  }

  try {
    const body = Buffer.alloc(1024, 7);
    const url = await storage.presignUploadPart({ key, uploadId, partNumber: 1, contentLength: body.length, expiresInSeconds: 120 });

    // 1. Browser CORS preflight for the exact request the browser will make.
    try {
      const pre = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT' } });
      const allow = pre.headers.get('access-control-allow-origin');
      const methods = pre.headers.get('access-control-allow-methods');
      const ok = pre.ok && (allow === origin || allow === '*') && (!methods || /PUT/i.test(methods));
      add(`Browser CORS preflight for PUT from ${origin}`, ok, `HTTP ${pre.status}, allow-origin=${allow ?? 'none'}`, CORS_FIX.replace('<ORIGIN>', origin));
    } catch (err) {
      add(`Browser CORS preflight for PUT from ${origin}`, false, err.message, 'Cannot reach the storage endpoint: check CLOUD_ACCOUNT_ID / network.');
    }

    // 2. P0: a URL signed for 1 KiB must NOT accept more. If this passes, anyone can store arbitrary bytes.
    const tooBig = await put(url, Buffer.alloc(body.length * 2, 9));
    add('Oversized part is REJECTED (signed Content-Length is enforced)', !tooBig.ok, `HTTP ${tooBig.status}`,
      'Storage accepted more bytes than the signed length. Do NOT accept public uploads: put a validating upload gateway in front of storage.');

    // 3. A correct part is accepted.
    const good = await put(url, body);
    add('Correctly sized part is accepted', good.ok, `HTTP ${good.status}`, 'Check the R2 token permissions (Object Read & Write).');

    // 4. Repeating the same PUT is harmless (resume / retry safety).
    const again = await put(url, body);
    const sameEtag = good.headers.get('etag') === again.headers.get('etag');
    add('Re-sending the same part is idempotent', again.ok && sameEtag, `HTTP ${again.status}, same ETag: ${sameEtag}`);

    // 5. ListParts reflects the stored part exactly (this is the resume checkpoint).
    const parts = await storage.listAllParts({ key, uploadId });
    add('Stored parts are listed with exact sizes (resume checkpoint)', parts.length === 1 && parts[0].size === body.length,
      JSON.stringify(parts.map((p) => ({ n: p.partNumber, size: p.size }))));

    // 6. An expired URL is refused.
    const shortUrl = await storage.presignUploadPart({ key, uploadId, partNumber: 2, contentLength: body.length, expiresInSeconds: 1 });
    await sleep(expiryWaitMs);
    const expired = await put(shortUrl, body);
    add('Expired URLs are refused', !expired.ok, `HTTP ${expired.status}`, 'Storage accepted an expired URL: shorten UPLOAD_URL_TTL_SECONDS and review the token.');

    // 7. Informational: can the part's SHA-256 be bound into the URL? (needed for UPLOAD_SIGN_PART_CHECKSUM=true)
    try {
      const wrongHash = crypto.createHash('sha256').update('not the body').digest('hex');
      const hashedUrl = await storage.presignUploadPart({ key, uploadId, partNumber: 3, contentLength: body.length, sha256Hex: wrongHash, expiresInSeconds: 120 });
      const bad = await put(hashedUrl, body);
      add('Storage verifies a signed SHA-256 (optional: UPLOAD_SIGN_PART_CHECKSUM)', !bad.ok, `HTTP ${bad.status}`,
        'Storage ignored the checksum. Leave UPLOAD_SIGN_PART_CHECKSUM=false; integrity still relies on the client manifest + size checks.', 'info');
    } catch (err) {
      add('Storage verifies a signed SHA-256 (optional: UPLOAD_SIGN_PART_CHECKSUM)', false, err.message, 'Leave UPLOAD_SIGN_PART_CHECKSUM=false.', 'info');
    }
  } catch (err) {
    add('Unexpected error while probing storage', false, `${err.name}: ${err.message}`);
  } finally {
    try {
      await storage.abortMultipartUpload({ key, uploadId });
      add('Cleanup (abort the test upload)', true);
    } catch (err) {
      add('Cleanup (abort the test upload)', false, err.message, 'Abort it manually or rely on the lifecycle rule.', 'info');
    }
  }
  return results;
}

module.exports = { checkStorage };

if (require.main === module) {
  checkStorage()
    .then((results) => {
      for (const r of results) {
        const mark = r.ok ? 'PASS' : r.severity === 'info' ? 'NOTE' : 'FAIL';
        console.log(`${mark}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
        if (!r.ok && r.fix) console.log(`      -> ${r.fix}`);
      }
      const failed = results.filter((r) => !r.ok && r.severity === 'required');
      console.log(failed.length ? `\n${failed.length} required check(s) FAILED.` : '\nAll required checks passed.');
      process.exit(failed.length ? 1 : 0);
    })
    .catch((err) => { console.error('check:storage crashed:', err.message); process.exit(1); });
}
