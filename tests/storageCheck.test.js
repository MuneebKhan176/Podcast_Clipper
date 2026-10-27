'use strict';

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { bootstrapWithStorage } = require('./helpers');
const { buildLifecycleRules, SOURCE_PREFIX, OUTPUT_PREFIX } = require('../src/utils/storageLayout');

let ctx;
before(async () => { ctx = await bootstrapWithStorage(); await ctx.runMigrations(); });
beforeEach(() => { ctx.fakeS3.reset(); ctx.fakeS3.cors = { origins: [ctx.origin], methods: ['PUT'] }; });
after(async () => { await ctx.pool.end(); await ctx.fakeS3.stop(); });

const run = (opts) => require('../scripts/check-storage').checkStorage({ expiryWaitMs: 50, ...opts });
const find = (results, text) => results.find((r) => r.name.includes(text));
const required = (results) => results.filter((r) => r.severity === 'required');

describe('npm run check:storage', () => {
  it('passes every required check against correctly configured storage, and cleans up after itself', async () => {
    ctx.fakeS3.clockSkewSeconds = 5; // so the 1-second-lifetime probe is already expired when it is used
    const results = await run();
    for (const r of required(results)) assert.ok(r.ok, `${r.name}: ${r.detail}`);
    assert.ok(find(results, 'REJECTS bytes').ok, 'storage that rejects a mismatching signed SHA-256 is detected');
    assert.ok(find(results, 'REPORTS the SHA-256').ok, 'storage that reports part checksums is detected');
    assert.equal(ctx.fakeS3.multiparts.size, 0, 'the test upload was aborted');
  });

  it('reports a missing CORS rule (the exact failure the browser showed) and says how to fix it', async () => {
    ctx.fakeS3.cors = null;
    const results = await run();
    const cors = find(results, 'CORS preflight');
    assert.equal(cors.ok, false);
    assert.match(cors.fix, new RegExp(ctx.origin.replace(/[.]/g, '\\.')));
    assert.match(cors.fix, /AllowedMethods/);
    assert.ok(find(results, 'Correctly sized part').ok, 'everything else still worked, so the cause is isolated');
  });

  it('reports a CORS rule for the wrong origin', async () => {
    ctx.fakeS3.cors = { origins: ['http://127.0.0.1:5173'], methods: ['PUT'] };
    assert.equal(find(await run(), 'CORS preflight').ok, false);
    assert.equal(find(await run({ origin: 'http://127.0.0.1:5173' }), 'CORS preflight').ok, true);
  });

  it('FAILS LOUDLY when storage does not enforce the signed length (do not accept public uploads)', async () => {
    ctx.fakeS3.enforceSignatures = false;
    const results = await run();
    const size = find(results, 'Oversized part is REJECTED');
    assert.equal(size.ok, false);
    assert.equal(size.severity, 'required');
    assert.match(size.fix, /Do NOT accept public uploads/);
    assert.equal(find(results, 'Expired URLs').ok, false);
  });

  it('stops early with a clear message when credentials / bucket are wrong', async () => {
    ctx.fakeS3.failNext('create', Infinity, 403);
    const results = await run();
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.match(results[0].fix, /CLOUD_ACCOUNT_ID.*ACCESS_KEY_ID/);
  });

  it('the checksum probes are informational (a NOTE), never a hard failure', async () => {
    ctx.fakeS3.enforceChecksums = false;
    ctx.fakeS3.clockSkewSeconds = 5; // so the short-lived expiry probe is already expired
    const results = await run();
    assert.equal(find(results, 'REJECTS bytes').ok, false);
    assert.equal(find(results, 'REJECTS bytes').severity, 'info');
    for (const r of required(results)) assert.ok(r.ok, r.name);
  });
});

describe('lifecycle safety net', () => {
  it('builds rules that abort stale multipart uploads and expire only forgotten SOURCES', () => {
    const rules = buildLifecycleRules({ abortIncompleteDays: 2, sourceExpiryDays: 30 });
    const abort = rules.find((r) => r.AbortIncompleteMultipartUpload);
    const expire = rules.find((r) => r.Expiration);
    assert.equal(abort.AbortIncompleteMultipartUpload.DaysAfterInitiation, 2);
    assert.equal(expire.Expiration.Days, 30);
    assert.equal(expire.Filter.Prefix, SOURCE_PREFIX);
    assert.ok(!expire.Filter.Prefix.startsWith(OUTPUT_PREFIX) && !OUTPUT_PREFIX.startsWith(expire.Filter.Prefix), 'outputs/ can never match the expiry rule');
    assert.ok(rules.every((r) => r.Status === 'Enabled'));
  });

  it('rejects nonsensical day counts', () => {
    assert.throws(() => buildLifecycleRules({ abortIncompleteDays: 0, sourceExpiryDays: 30 }), RangeError);
    assert.throws(() => buildLifecycleRules({ abortIncompleteDays: 1, sourceExpiryDays: 0 }), RangeError);
    assert.throws(() => buildLifecycleRules({ abortIncompleteDays: 1.5, sourceExpiryDays: 3 }), RangeError);
  });

  it('installs the rules in the bucket (scoped to uploads/, never outputs/)', async () => {
    const { applyLifecycle } = require('../scripts/configure-lifecycle');
    const rules = await applyLifecycle();
    assert.equal(rules.length, 2);
    const xml = ctx.fakeS3.lifecycle;
    assert.ok(xml, 'storage received a lifecycle configuration');
    assert.match(xml, /<AbortIncompleteMultipartUpload>\s*<DaysAfterInitiation>2</);
    assert.match(xml, /<Prefix>uploads\/<\/Prefix>/);
    assert.match(xml, /<Days>30</);
    assert.doesNotMatch(xml, /outputs\//);
  });
});
