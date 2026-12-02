'use strict';

// Startup safety, process independence and the streaming verifier. Env-dependent cases run in child processes so each
// gets a fresh, frozen configuration.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { StreamVerifier, StreamVerificationError } = require('../src/utils/streamVerifier');

const ROOT = path.join(__dirname, '..');
const BASE_ENV = {
  PATH: process.env.PATH, NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(48), CODE_HMAC_SECRET: 'c'.repeat(48),
  FRONTEND_ORIGIN: 'http://localhost:5173', EMAIL_MODE: 'test',
  DATABASE_URL: process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:1/none',
  CLOUD_ACCOUNT_ID: 'acct', BUCKET_NAME: 'b', CLOUD_PUBLIC_URI: 'https://x.example', ACCESS_KEY_ID: 'AKIATESTTESTTESTTEST',
  SECRET_ACCESS_KEY: 'secret', CLOUD_ENDPOINT: 'http://127.0.0.1:9',
};
const run = (code, env = {}, args = ['-e', code]) =>
  spawnSync(process.execPath, args, { cwd: ROOT, env: { ...BASE_ENV, ...env }, encoding: 'utf8', timeout: 20000 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-startup-'));
const check = (env) => run(`require('./src/services/stagingService').assertStagingRoot({writable: ${env.__writable ?? true}}).then(()=>console.log('OK'),e=>{console.error(e.message);process.exit(1)})`,
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('__'))));

describe('NVMe staging fails clearly at startup (never falls back to container-local storage)', () => {
  it('AUDIO_STAGING_ROOT is mandatory outside tests', () => {
    const r = run(`require('./src/config/env')`, { NODE_ENV: 'development' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /AUDIO_STAGING_ROOT/);
  });

  it('must be an absolute path', () => {
    const r = run(`require('./src/config/env')`, { AUDIO_STAGING_ROOT: 'relative/dir' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /absolute/);
  });

  it('a missing directory is refused with an explanation about the mount', () => {
    const r = check({ AUDIO_STAGING_ROOT: path.join(tmp(), 'nope') });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not accessible.*mounted/s);
  });

  it('a file instead of a directory is refused', () => {
    const f = path.join(tmp(), 'file');
    fs.writeFileSync(f, 'x');
    const r = check({ AUDIO_STAGING_ROOT: f });
    assert.match(r.stderr, /not a directory/);
  });

  it('requires the .staging-root marker so an unmounted (empty) mount point is detected', () => {
    const dir = tmp();
    let r = check({ AUDIO_STAGING_ROOT: dir, AUDIO_STAGING_REQUIRE_MARKER: 'true' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /\.staging-root marker/);
    fs.writeFileSync(path.join(dir, '.staging-root'), '');
    r = check({ AUDIO_STAGING_ROOT: dir, AUDIO_STAGING_REQUIRE_MARKER: 'true' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('a writable directory passes and the write probe leaves nothing behind', () => {
    const dir = tmp();
    const r = check({ AUDIO_STAGING_ROOT: dir, AUDIO_STAGING_REQUIRE_MARKER: 'false' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a read-only directory fails the worker check but passes the API (read-only) check', { skip: process.getuid?.() === 0 && 'root bypasses file permissions' }, () => {
    const dir = tmp();
    fs.chmodSync(dir, 0o555);
    assert.match(check({ AUDIO_STAGING_ROOT: dir, AUDIO_STAGING_REQUIRE_MARKER: 'false' }).stderr, /not writable/);
    assert.equal(check({ AUDIO_STAGING_ROOT: dir, AUDIO_STAGING_REQUIRE_MARKER: 'false', __writable: false }).status, 0);
  });

  it('the API process and the worker process both refuse to start on a bad mount', () => {
    const env = { AUDIO_STAGING_ROOT: path.join(tmp(), 'missing'), AUDIO_STAGING_REQUIRE_MARKER: 'false' };
    const api = run('', env, ['src/server.js']);
    assert.equal(api.status, 1);
    assert.match(api.stderr, /AUDIO_STAGING_ROOT .* not accessible/);
    const worker = run('', env, ['src/worker.js']);
    assert.equal(worker.status, 1);
    assert.match(worker.stderr, /Staging worker cannot start.*not accessible/);
  });
});

describe('the HTTP server and the worker have independent startup paths', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  it('neither entry point imports the other, and the worker is never imported by the app', () => {
    assert.doesNotMatch(read('src/worker.js'), /require\('\.\/(server|app)'\)/);
    assert.doesNotMatch(read('src/server.js'), /stagingWorker|require\('\.\/worker'\)/);
    const r = run(`require('./src/app'); console.log(Object.keys(require.cache).some((k) => k.endsWith('stagingWorker.js')))`);
    assert.equal(r.stdout.trim(), 'false', 'importing the Express app must not load (let alone start) a worker');
  });
});

describe('StreamVerifier (the hashing/counting pass-through)', () => {
  const feed = async (verifier, chunks) => {
    const out = [];
    verifier.on('data', (c) => out.push(c));
    for (const c of chunks) if (!verifier.write(c)) await new Promise((r) => verifier.once('drain', r));
    await new Promise((r) => verifier.end(r));
    return Buffer.concat(out);
  };

  it('passes bytes through unchanged and matches whole-file and per-part SHA-256 for any chunking', async () => {
    const data = crypto.randomBytes(1000);
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    for (const chunkSize of [1, 7, 10, 33, 999, 1000]) {
      const v = new StreamVerifier({ expectedBytes: 1000, partSizeBytes: 100 });
      const chunks = []; for (let o = 0; o < 1000; o += chunkSize) chunks.push(data.subarray(o, o + chunkSize));
      assert.ok((await feed(v, chunks)).equals(data));
      const r = v.result();
      assert.equal(r.bytes, 1000);
      assert.equal(r.sha256, sha(data));
      assert.deepEqual(r.partHashes, Array.from({ length: 10 }, (_, i) => sha(data.subarray(i * 100, (i + 1) * 100))), `chunk ${chunkSize}`);
    }
  });

  it('closes a short last part', async () => {
    const data = crypto.randomBytes(250);
    const v = new StreamVerifier({ expectedBytes: 250, partSizeBytes: 100 });
    await feed(v, [data]);
    const r = v.result();
    assert.equal(r.partHashes.length, 3);
    assert.equal(r.partHashes[2], crypto.createHash('sha256').update(data.subarray(200)).digest('hex'));
  });

  it('fails the stream as soon as more than the expected bytes arrive', async () => {
    const v = new StreamVerifier({ expectedBytes: 10 });
    const failed = new Promise((resolve) => v.on('error', resolve));
    v.on('data', () => {});
    v.write(Buffer.alloc(8));
    v.write(Buffer.alloc(8));
    const err = await failed;
    assert.ok(err instanceof StreamVerificationError);
    assert.equal(err.code, 'OVERSIZE');
  });
});
