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
const uploadRepository = require('../src/repositories/uploadRepository');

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

    // 7. Signed SHA-256 (needed ONLY for UPLOAD_INTEGRITY_MODE=storage-checksum). Two separate facts must hold:
    //    (a) storage REJECTS bytes that do not match the signed hash, and
    //    (b) storage REPORTS the stored part's SHA-256 back, so completion can prove it instead of guessing.
    try {
      const wrongHash = crypto.createHash('sha256').update('not the body').digest('hex');
      const hashedUrl = await storage.presignUploadPart({ key, uploadId, partNumber: 3, contentLength: body.length, sha256Hex: wrongHash, expiresInSeconds: 120 });
      const bad = await put(hashedUrl, body);
      add('Storage REJECTS bytes that do not match a signed SHA-256', !bad.ok, `HTTP ${bad.status}`,
        'Storage ignored the signed checksum: UPLOAD_INTEGRITY_MODE=storage-checksum is NOT safe here. Keep the default (read-back).', 'info');

      const rightHash = crypto.createHash('sha256').update(body).digest('hex');
      const rightUrl = await storage.presignUploadPart({ key, uploadId, partNumber: 4, contentLength: body.length, sha256Hex: rightHash, expiresInSeconds: 120 });
      const okPut = await put(rightUrl, body);
      const listed = (await storage.listAllParts({ key, uploadId })).find((p) => p.partNumber === 4);
      const reported = listed?.checksumSha256 === Buffer.from(rightHash, 'hex').toString('base64');
      add('Storage REPORTS the SHA-256 of a stored part (ListParts)', okPut.ok && reported, `PUT HTTP ${okPut.status}, reported: ${listed?.checksumSha256 ?? 'nothing'}`,
        'Storage does not return part checksums: UPLOAD_INTEGRITY_MODE=storage-checksum cannot prove integrity here. Keep the default (read-back).', 'info');
    } catch (err) {
      add('Storage verifies signed SHA-256 checksums', false, err.message, 'Keep UPLOAD_INTEGRITY_MODE=read-back.', 'info');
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

/**
 * Remembers what was just proven, so the strict integrity mode can only ever run on storage that passed.
 * Never throws: a missing database must not break the check itself.
 */
async function recordVerification(results, origin) {
  const ok = (text) => results.find((r) => r.name.includes(text))?.ok === true;
  const record = {
    accountId: config.storage.accountId,
    bucket: config.storage.bucket,
    endpoint: config.storage.endpoint,
    lengthEnforced: ok('Oversized part is REJECTED'),
    checksumEnforced: ok('Storage REJECTS bytes that do not match a signed SHA-256') && ok('Storage REPORTS the SHA-256'),
    corsOk: ok('Browser CORS preflight'),
    details: { origin, results: results.map((r) => ({ name: r.name, ok: r.ok })) },
  };
  try {
    await uploadRepository.upsertStorageVerification(record);
    return record;
  } catch (err) {
    return { ...record, notRecorded: err.message };
  }
}

module.exports = { checkStorage, recordVerification };

if (require.main === module) {
  checkStorage()
    .then(async (results) => {
      for (const r of results) {
        const mark = r.ok ? 'PASS' : r.severity === 'info' ? 'NOTE' : 'FAIL';
        console.log(`${mark}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
        if (!r.ok && r.fix) console.log(`      -> ${r.fix}`);
      }
      const rec = await recordVerification(results, config.frontendOrigin);
      console.log(rec.notRecorded
        ? `\n(Result NOT recorded: ${rec.notRecorded})`
        : `\nRecorded for this bucket: signed lengths enforced = ${rec.lengthEnforced}, SHA-256 enforced + reported = ${rec.checksumEnforced}.`);
      console.log(rec.checksumEnforced && rec.lengthEnforced
        ? 'UPLOAD_INTEGRITY_MODE=storage-checksum is ALLOWED on this bucket (default read-back also works).'
        : 'Use UPLOAD_INTEGRITY_MODE=read-back (the default): storage-checksum is NOT allowed on this bucket.');
      const failed = results.filter((r) => !r.ok && r.severity === 'required');
      console.log(failed.length ? `${failed.length} required check(s) FAILED.` : 'All required checks passed.');
      await require('../src/config/db').pool.end().catch(() => {});
      process.exit(failed.length ? 1 : 0);
    })
    .catch((err) => { console.error('check:storage crashed:', err.message); process.exit(1); });
}
