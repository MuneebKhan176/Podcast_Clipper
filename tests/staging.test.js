'use strict';

// NVMe staging: the automatic trigger after R2 verification, the sequential worker, capacity reservations, retries,
// crash recovery and path safety. Real Postgres + the in-memory S3 + a real temp directory standing in for the NVMe volume.
const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const H = require('./helpers/uploadHarness');
const S = require('./helpers/stagingHarness');

const { makeFile } = H;
const suite = S.setupStagingSuite();
const capacity = () => require('../src/services/stagingCapacityService');
const realStorage = () => require('../src/services/storageService');
const getCalls = () => suite.fakeS3.stats.getObject;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =============================================================================================================
describe('automatic trigger: R2 verification creates the staging job', () => {
  it('creates exactly one job when verification succeeds, and starts no download inside verification', async () => {
    const { agent } = await H.signUp(suite, 'trigger@example.com');
    const buf = makeFile(45);
    const up = await H.uploadFully(suite, agent, buf, 1);
    assert.equal(await S.jobCount(suite), 0, 'completing the R2 upload alone is not verification');

    await H.verifyAll();
    assert.equal(await S.jobCount(suite), 1);
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'PENDING');
    assert.equal(Number(job.expected_size_bytes), 45);
    assert.equal(job.expected_sha256, S.sha256(buf), 'the trusted whole-file SHA-256 recorded by R2 verification');
    assert.equal(job.object_key, (await H.dbRow(suite, up.id)).object_key);
    assert.deepEqual(fs.readdirSync(S.STAGING_ROOT), [], 'nothing was written to NVMe by the verification step');
  });

  it('is idempotent: duplicate verification / enqueue / backfill never create a second job', async () => {
    const { up, row } = await S.verifiedUpload(suite, 'dup@example.com');
    const upload = await require('../src/repositories/uploadRepository').findById(up.id);
    assert.equal(await S.repo().enqueueForUpload(upload), false);
    assert.equal(await S.repo().enqueueMissingVerified(), 0);
    await H.verifyAll();
    assert.equal(await S.jobCount(suite), 1);
    await assert.rejects(
      suite.pool.query(`INSERT INTO staging_jobs (upload_id, object_key, expected_size_bytes) VALUES ($1, $2, 45)`, [up.id, row.object_key]),
      (e) => e.code === '23505', 'the database itself enforces one job per upload');
  });

  it('a failed integrity check creates no job', async () => {
    const { agent } = await H.signUp(suite, 'corrupt@example.com');
    const up = await H.uploadFully(suite, agent, makeFile(45), 1);
    suite.fakeS3.corruptObject((await H.dbRow(suite, up.id)).object_key, 3);
    const r = await H.verifyAll();
    assert.equal(r.failed, 1);
    assert.equal(await S.jobCount(suite), 0);
  });

  it('the job is created in the same transaction as "verified": a failing enqueue rolls verification back', async () => {
    const { agent } = await H.signUp(suite, 'atomic@example.com');
    const up = await H.uploadFully(suite, agent, makeFile(45), 1);
    const m = mock.method(S.repo(), 'enqueueForUpload', async () => { throw new Error('db hiccup'); });
    await H.verifyAll(); // every attempt fails and is rescheduled
    m.mock.restore();
    const row = await H.dbRow(suite, up.id);
    assert.notEqual(row.integrity_state, 'verified', 'never "verified" without its staging job');
    assert.equal(await S.jobCount(suite), 0);
    await suite.pool.query(`UPDATE uploads SET integrity_next_at = NULL WHERE id = $1`, [up.id]);
    await H.verifyAll();
    assert.equal((await H.dbRow(suite, up.id)).integrity_state, 'verified');
    assert.equal(await S.jobCount(suite), 1);
  });

  it('the reconcile sweep enqueues verified uploads that have no job (pre-existing deployments)', async () => {
    const { up } = await S.verifiedUpload(suite, 'legacy@example.com');
    await suite.pool.query('DELETE FROM staging_jobs');
    const report = await S.makeWorker().maintenance();
    assert.equal(report.enqueued, 1);
    assert.equal((await S.jobRow(suite, up.id)).status, 'PENDING');
  });
});

// =============================================================================================================
describe('R2 -> NVMe staging', () => {
  it('downloads the verified object to NVMe; size and SHA-256 match; completed', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'happy@example.com');
    assert.equal(await S.makeWorker().tick(), 1);

    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'COMPLETED');
    assert.equal(job.final_path, `${up.id}/source.mp4`, 'stored relative to the staging root');
    assert.equal(Number(job.staged_bytes), 45);
    assert.equal(Number(job.reserved_bytes), 0, 'reservation released');
    assert.equal(job.lease_owner, null);
    const staged = fs.readFileSync(S.finalFile(up.id));
    assert.equal(staged.length, buf.length, 'file size matches');
    assert.equal(S.sha256(staged), S.sha256(buf), 'SHA-256 matches');
    assert.ok(staged.equals(buf));
    assert.equal(fs.existsSync(S.partFile(up.id)), false, 'no .part file left');
  });

  it('the R2 source and the R2 upload status are untouched', async () => {
    const { up, row } = await S.verifiedUpload(suite, 'keep@example.com');
    await S.makeWorker().tick();
    const after = await H.dbRow(suite, up.id);
    assert.equal(after.status, 'completed');
    assert.equal(after.source_state, 'retained');
    assert.ok(suite.fakeS3.objects.has(row.object_key));
    assert.equal(suite.fakeS3.stats.delete, 0);
  });

  it('derives the whole-file hash it verified onto the upload when R2 verification had none', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'hash@example.com');
    await suite.pool.query(`UPDATE staging_jobs SET expected_sha256 = NULL WHERE upload_id = $1`, [up.id]);
    await suite.pool.query(`UPDATE uploads SET file_sha256 = NULL WHERE id = $1`, [up.id]);
    await S.makeWorker().tick(); // trusts the complete per-part manifest instead
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
    assert.equal((await H.dbRow(suite, up.id)).file_sha256, S.sha256(buf));
  });

  it('a completed job is never downloaded again, and cannot be reset', async () => {
    const { up } = await S.verifiedUpload(suite, 'once@example.com');
    await S.makeWorker().tick();
    const before = getCalls();
    assert.equal(await S.makeWorker().tick(), 0);
    await S.makeWorker().maintenance();
    assert.equal(getCalls(), before, 'no second download');
    assert.equal(await S.repo().requestRetry(up.id), null, 'retry applies to FAILED/waiting jobs only');
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
  });

  it('adopts an already-valid final file instead of downloading (recovery after a crash before COMPLETED)', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'adopt@example.com');
    fs.mkdirSync(path.dirname(S.finalFile(up.id)), { recursive: true });
    fs.writeFileSync(S.finalFile(up.id), buf);
    const before = getCalls();
    await S.makeWorker().tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
    assert.equal(getCalls(), before, 'the valid file was adopted, not re-downloaded');
  });

  it('replaces a final file that does not verify', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'badfinal@example.com');
    fs.mkdirSync(path.dirname(S.finalFile(up.id)), { recursive: true });
    fs.writeFileSync(S.finalFile(up.id), Buffer.alloc(45, 9)); // right size, wrong bytes
    await S.makeWorker().tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf));
  });
});

// =============================================================================================================
describe('API status (the frontend only reads it; staging is automatic)', () => {
  it('shows R2_VERIFIED -> NVME_QUEUED -> NVME_COMPLETED and never leaks paths or error text', async () => {
    const { agent, up } = await S.verifiedUpload(suite, 'status@example.com');
    let res = await agent.get(`/api/uploads/${up.id}`).expect(200);
    assert.equal(res.body.data.upload.staging.status, 'NVME_QUEUED');

    await suite.pool.query('DELETE FROM staging_jobs');
    res = await agent.get(`/api/uploads/${up.id}`).expect(200);
    assert.equal(res.body.data.upload.staging.status, 'R2_VERIFIED');

    await S.makeWorker().maintenance();
    await S.makeWorker().tick();
    res = await agent.get(`/api/uploads/${up.id}`).expect(200);
    assert.equal(res.body.data.upload.staging.status, 'NVME_COMPLETED');
    const list = await agent.get('/api/uploads').expect(200);
    assert.equal(list.body.data.uploads[0].staging.status, 'NVME_COMPLETED');
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes('source.mp4') && !text.includes(S.STAGING_ROOT), 'no filesystem path in API responses');
    assert.equal(res.body.data.upload.status, 'completed', 'the R2 status field keeps its own meaning');
  });

  it('shows NVME_WAITING_FOR_SPACE with a retry endpoint for the owner only', async () => {
    const { agent, up } = await S.verifiedUpload(suite, 'wait@example.com');
    capacity().setAvailableBytesProbe(async () => 5);
    await S.makeWorker().tick();
    const res = await agent.get(`/api/uploads/${up.id}`).expect(200);
    assert.equal(res.body.data.upload.staging.status, 'NVME_WAITING_FOR_SPACE');
    assert.equal(res.body.data.upload.staging.reason, 'INSUFFICIENT_SPACE');
    assert.equal(res.body.data.upload.staging.retryable, true);

    const { agent: other } = await H.signUp(suite, 'other@example.com');
    await other.post(`/api/uploads/${up.id}/staging/retry`).set('Origin', suite.origin).expect(404);
    await agent.post(`/api/uploads/${up.id}/staging/retry`).set('Origin', suite.origin).expect(202);
    assert.equal((await S.jobRow(suite, up.id)).status, 'PENDING');
  });
});

// =============================================================================================================
describe('capacity validation and reservations', () => {
  it('rejects a new upload BEFORE anything is uploaded when the NVMe cannot take it', async () => {
    const { agent } = await H.signUp(suite, 'full@example.com');
    capacity().setAvailableBytesProbe(async () => 20);
    const res = await H.initiate(suite, agent, makeFile(45), 1).expect(507);
    assert.equal(res.body.data.reason, 'staging_capacity_insufficient');
    assert.equal(suite.fakeS3.stats.create, 0, 'nothing was created in R2');
    assert.equal(Number((await suite.pool.query('SELECT count(*) FROM uploads')).rows[0].count), 0, 'the quota reservation was given back');

    capacity().setAvailableBytesProbe(async () => 1000);
    await H.initiate(suite, agent, makeFile(45), 1).expect(201);
  });

  it('does not block resuming or re-initiating an upload that already exists', async () => {
    const { agent } = await H.signUp(suite, 'resume@example.com');
    capacity().setAvailableBytesProbe(async () => 1000);
    await H.initiate(suite, agent, makeFile(45), 1).expect(201);
    capacity().setAvailableBytesProbe(async () => 1);
    await H.initiate(suite, agent, makeFile(45), 1).expect(200);
  });

  it('fails closed when free space cannot be read', async () => {
    const { agent } = await H.signUp(suite, 'probe@example.com');
    capacity().setAvailableBytesProbe(async () => { throw new Error('statfs failed'); });
    const res = await H.initiate(suite, agent, makeFile(45), 1).expect(503);
    assert.equal(res.body.data.reason, 'staging_unavailable');
  });

  it('re-checks right before staging: insufficient space -> REJECTED_INSUFFICIENT_SPACE, R2 object kept, no download', async () => {
    const { up, row } = await S.verifiedUpload(suite, 'reject@example.com');
    capacity().setAvailableBytesProbe(async () => 44); // one byte short
    const before = getCalls();
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'REJECTED_INSUFFICIENT_SPACE');
    assert.equal(job.last_error_code, 'INSUFFICIENT_SPACE');
    assert.equal(Number(job.reserved_bytes), 0);
    assert.equal(job.capacity_info.requiredBytes, 45);
    assert.equal(job.capacity_info.availableBytes, 44);
    assert.equal(getCalls(), before, 'nothing was downloaded');
    assert.ok(suite.fakeS3.objects.has(row.object_key), 'the verified R2 object is kept');
    const upload = await H.dbRow(suite, up.id);
    assert.equal(upload.status, 'completed', 'the R2 upload is NOT marked failed');
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
  });

  it('retries automatically once space appears (and the safety margin is honoured)', async () => {
    const { up } = await S.verifiedUpload(suite, 'later@example.com');
    capacity().setAvailableBytesProbe(async () => 44);
    await S.makeWorker().tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'REJECTED_INSUFFICIENT_SPACE');
    assert.equal((await S.jobRow(suite, up.id)).attempts, 0, 'waiting for disk is not a failed attempt');

    await S.makeDue(suite, up.id);
    capacity().setAvailableBytesProbe(async () => 45);
    await S.makeWorker().tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
  });

  it('concurrent reservations can never over-allocate', async () => {
    await S.verifiedUpload(suite, 'alpha@example.com', 45, 1);
    await S.verifiedUpload(suite, 'bravo@example.com', 45, 2);
    await S.verifiedUpload(suite, 'charlie@example.com', 45, 3);
    capacity().setAvailableBytesProbe(async () => 100); // room for two 45-byte files, not three
    const jobs = await S.repo().claimNext('w1', 30, 3);
    assert.equal(jobs.length, 3);
    const results = await Promise.all(jobs.map((j) => capacity().reserve(j, 'w1')));
    assert.equal(results.filter((r) => r.ok === true).length, 2);
    assert.equal(results.filter((r) => r.ok === false).length, 1);
    const { rows } = await suite.pool.query(`SELECT coalesce(sum(reserved_bytes), 0) AS total FROM staging_jobs`);
    assert.ok(Number(rows[0].total) <= 100, `reserved ${rows[0].total} of 100`);
  });

  it('a reservation whose worker lease expired stops counting (stale jobs never pin disk forever)', async () => {
    const { up } = await S.verifiedUpload(suite, 'stale@example.com', 45, 1);
    await S.verifiedUpload(suite, 'new@example.com', 45, 2);
    capacity().setAvailableBytesProbe(async () => 50);
    const [first] = await S.repo().claimNext('dead-worker', 30, 1);
    assert.equal((await capacity().reserve(first, 'dead-worker')).ok, true);
    const [second] = await S.repo().claimNext('w2', 30, 1);
    assert.equal((await capacity().reserve(second, 'w2')).ok, false, 'the live reservation blocks it');
    await S.expireLease(suite, first.uploadId);
    assert.equal((await capacity().reserve(second, 'w2')).ok, true, 'the dead worker no longer pins the space');
    assert.ok(up);
  });

  it('counts only the NOT-YET-WRITTEN part of a reservation (bytes already on disk are in the filesystem figure)', async () => {
    const { up } = await S.verifiedUpload(suite, 'partial@example.com');
    const [job] = await S.repo().claimNext('w1', 30, 1);
    capacity().setAvailableBytesProbe(async () => 1000);
    await capacity().reserve(job, 'w1');
    assert.equal(await capacity().outstandingReservedBytes(), 45);
    fs.mkdirSync(path.dirname(S.partFile(up.id)), { recursive: true });
    fs.writeFileSync(S.partFile(up.id), Buffer.alloc(30));
    assert.equal(await capacity().outstandingReservedBytes(), 15);
  });
});

// =============================================================================================================
describe('retries and failure handling', () => {
  const flaky = (failures) => {
    let calls = 0;
    return {
      get calls() { return calls; },
      getObjectStream: async (...a) => {
        calls++;
        if (calls <= failures) throw new Error('R2 connection reset');
        return realStorage().getObjectStream(...a);
      },
    };
  };

  it('a failed download is retried with backoff and then succeeds', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'retry@example.com');
    const storage = flaky(1);
    await S.makeWorker({ storage }).tick();
    let job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'RETRY_WAIT');
    assert.equal(job.attempts, 1);
    assert.match(job.last_error, /connection reset/);
    assert.ok(new Date(job.next_attempt_at) > new Date(), 'backoff applied');
    assert.equal(await S.makeWorker({ storage }).tick(), 0, 'not retried before its backoff passes');

    await S.makeDue(suite, up.id);
    await S.makeWorker({ storage }).tick();
    job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'COMPLETED');
    assert.equal(job.attempts, 2);
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf));
    assert.equal(S.sha256(fs.readFileSync(S.finalFile(up.id))), S.sha256(buf), 'one final file, no duplicates');
  });

  it('gives up after the retry limit with a persisted reason', async () => {
    const { up } = await S.verifiedUpload(suite, 'giveup@example.com');
    const storage = flaky(99);
    for (let i = 0; i < 3; i++) { await S.makeWorker({ storage }).tick(); await S.makeDue(suite, up.id); }
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.attempts, 3);
    assert.match(job.last_error, /retry limit reached/);
    assert.equal(Number(job.reserved_bytes), 0);
    assert.ok(suite.fakeS3.objects.has((await H.dbRow(suite, up.id)).object_key), 'R2 source kept');
    await S.makeDue(suite, up.id);
    assert.equal(await S.makeWorker({ storage }).tick(), 0, 'FAILED jobs are not retried automatically');
  });

  it('a connection that dies mid-stream leaves no .part file and is retried', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'midstream@example.com');
    const storage = { getObjectStream: async () => ({
      contentLength: 45,
      body: Readable.from((async function* () { yield buf.subarray(0, 20); throw new Error('socket hang up'); })()),
    }) };
    await S.makeWorker({ storage }).tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'RETRY_WAIT');
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
  });

  it('a truncated response (clean end, too few bytes) is detected', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'trunc@example.com');
    const storage = { getObjectStream: async () => ({ contentLength: null, body: Readable.from([buf.subarray(0, 20)]) }) };
    await S.makeWorker({ storage }).tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'RETRY_WAIT');
    assert.equal(job.last_error_code, 'SIZE_MISMATCH');
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('an oversized response is cut off', async () => {
    const { up } = await S.verifiedUpload(suite, 'over@example.com');
    const storage = { getObjectStream: async () => ({ contentLength: null, body: Readable.from([Buffer.alloc(30), Buffer.alloc(30)]) }) };
    await S.makeWorker({ storage }).tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'RETRY_WAIT');
    assert.equal(job.last_error_code, 'OVERSIZE');
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('R2 announcing a different size than the verified one is a permanent failure', async () => {
    const { up } = await S.verifiedUpload(suite, 'announce@example.com');
    const storage = { getObjectStream: async () => ({ contentLength: 99, body: Readable.from([Buffer.alloc(99)]) }) };
    await S.makeWorker({ storage }).tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.last_error_code, 'R2_SIZE_MISMATCH');
  });

  it('a checksum mismatch never produces a final file (and becomes FAILED after the retry limit)', async () => {
    const { up, row } = await S.verifiedUpload(suite, 'sum@example.com');
    suite.fakeS3.corruptObject(row.object_key, 7); // same size, different bytes
    for (let i = 0; i < 3; i++) { await S.makeWorker().tick(); await S.makeDue(suite, up.id); }
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.last_error_code, 'CHECKSUM_MISMATCH');
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('a missing R2 object is a clean permanent failure; nothing is staged or reserved', async () => {
    const { up, row } = await S.verifiedUpload(suite, 'gone@example.com');
    suite.fakeS3.objects.delete(row.object_key);
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.last_error_code, 'R2_OBJECT_MISSING');
    assert.equal(Number(job.reserved_bytes), 0);
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('filesystem write errors are handled: EIO retries, ENOSPC waits for space; no partial file survives', async () => {
    const { up } = await S.verifiedUpload(suite, 'fswrite@example.com');
    const { Writable } = require('stream');
    const failWith = (code) => mock.method(fs, 'createWriteStream', () => new Writable({
      write(_c, _e, cb) { cb(Object.assign(new Error(`${code}: injected`), { code })); },
    }));

    let m = failWith('EIO');
    await S.makeWorker().tick();
    m.mock.restore();
    assert.equal((await S.jobRow(suite, up.id)).status, 'RETRY_WAIT');

    await S.makeDue(suite, up.id);
    m = failWith('ENOSPC');
    await S.makeWorker().tick();
    m.mock.restore();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'REJECTED_INSUFFICIENT_SPACE');
    assert.equal(Number(job.reserved_bytes), 0);
    assert.equal(fs.existsSync(S.finalFile(up.id)), false);
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('a database failure while recording completion never marks the job COMPLETED, and recovery adopts the file without re-downloading', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'dbfail@example.com');
    const before = getCalls();
    const m = mock.method(S.repo(), 'markCompleted', async () => { throw new Error('connection terminated'); });
    await S.makeWorker().tick();
    m.mock.restore();

    let job = await S.jobRow(suite, up.id);
    assert.notEqual(job.status, 'COMPLETED');
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf), 'the verified file is in place');

    await S.expireLease(suite, up.id); // in case the failure could not even be recorded
    await S.makeDue(suite, up.id);
    await S.makeWorker().tick();
    job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'COMPLETED');
    assert.equal(getCalls() - before, 1, 'downloaded exactly once overall');
  });

  it('an upload whose source is no longer verified / available is CANCELLED, not retried', async () => {
    const { up } = await S.verifiedUpload(suite, 'cancel@example.com');
    await suite.pool.query(`UPDATE uploads SET source_state = 'deleted', source_deleted_at = now(),
      processing_state = 'succeeded', outputs_verified_at = now(), outputs = '[]' WHERE id = $1`, [up.id]);
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'CANCELLED');
    assert.equal(job.last_error_code, 'SOURCE_UNAVAILABLE');
  });
});

// =============================================================================================================
describe('worker restart, leases and duplicate workers', () => {
  it('a restarted worker recovers a job abandoned mid-download (expired lease): reservation released, .part removed, job completed', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'crash@example.com');
    const [job] = await S.repo().claimNext('old-worker', 30, 1);
    capacity().setAvailableBytesProbe(async () => 1000);
    await capacity().reserve(job, 'old-worker');
    await S.repo().markDownloading(job.id, 'old-worker');
    fs.mkdirSync(path.dirname(S.partFile(up.id)), { recursive: true });
    fs.writeFileSync(S.partFile(up.id), buf.subarray(0, 17)); // the crashed worker's half-written file
    assert.equal((await S.jobRow(suite, up.id)).status, 'DOWNLOADING');

    // The lease is still alive: nobody may steal the job yet.
    assert.equal(await S.makeWorker().tick(), 0);
    assert.equal((await S.jobRow(suite, up.id)).status, 'DOWNLOADING');

    await S.expireLease(suite, up.id);
    const report = await S.makeWorker().maintenance();
    assert.equal(report.recovered, 1);
    let row = await S.jobRow(suite, up.id);
    assert.equal(row.status, 'PENDING');
    assert.equal(Number(row.reserved_bytes), 0, 'reservation released');
    assert.equal(fs.existsSync(S.partFile(up.id)), false, 'incomplete file removed');

    await S.makeWorker().tick();
    row = await S.jobRow(suite, up.id);
    assert.equal(row.status, 'COMPLETED');
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf));
  });

  it('a job that keeps losing its worker ends FAILED instead of crash-looping forever', async () => {
    const { up } = await S.verifiedUpload(suite, 'poison@example.com');
    for (let i = 0; i < 3; i++) {
      await S.repo().claimNext('doomed', 30, 1);
      await S.expireLease(suite, up.id);
      await S.repo().recoverExpiredLeases(3);
    }
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.last_error_code, 'RETRIES_EXHAUSTED');
  });

  it('two workers can never process the same job: exactly one downloads', async () => {
    await S.verifiedUpload(suite, 'race@example.com');
    const before = getCalls();
    const started = await Promise.all([S.makeWorker({ workerId: 'A' }).tick(), S.makeWorker({ workerId: 'B' }).tick()]);
    assert.equal(started[0] + started[1], 1);
    assert.equal(getCalls() - before, 1);
    assert.equal(await S.jobCount(suite), 1);
  });

  it('all state changes are lease-guarded: a worker that lost the job cannot change it', async () => {
    const { up } = await S.verifiedUpload(suite, 'guard@example.com');
    const [job] = await S.repo().claimNext('owner', 30, 1);
    assert.equal(await S.repo().markQueued(job.id, 'intruder', { reservedBytes: 1 }), null);
    assert.equal(await S.repo().markFailed(job.id, 'intruder', { message: 'x' }), null);
    assert.equal(await S.repo().markCompleted(job.id, 'intruder', { finalPath: 'x', stagedBytes: 1, sha256: 'x' }), null);
    assert.equal(await S.repo().heartbeat(job.id, 'intruder', 30), false);
    assert.equal(await S.repo().heartbeat(job.id, 'owner', 30), true);
    assert.equal((await S.jobRow(suite, up.id)).status, 'CHECKING_SPACE');
  });

  it('graceful shutdown aborts the download, removes the .part file and hands the job back without counting an attempt', async () => {
    const { up } = await S.verifiedUpload(suite, 'sigterm@example.com');
    const hang = new Readable({ read() {} });
    hang.push(Buffer.alloc(10));
    const worker = S.makeWorker({ storage: { getObjectStream: async () => ({ contentLength: 45, body: hang }) } });
    const run = worker.tick();
    for (let i = 0; i < 100 && (await S.jobRow(suite, up.id)).status !== 'DOWNLOADING'; i++) await sleep(20);
    assert.equal((await S.jobRow(suite, up.id)).status, 'DOWNLOADING');
    await sleep(50);
    await worker.stop();
    await run;
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'PENDING');
    assert.equal(job.attempts, 0);
    assert.equal(job.lease_owner, null);
    assert.equal(Number(job.reserved_bytes), 0);
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('a stale .part file from an earlier attempt is never resumed: it is replaced by a fresh download', async () => {
    const { up, buf } = await S.verifiedUpload(suite, 'stalepart@example.com');
    fs.mkdirSync(path.dirname(S.partFile(up.id)), { recursive: true });
    fs.writeFileSync(S.partFile(up.id), Buffer.alloc(30, 7));
    await S.makeWorker().tick();
    assert.equal((await S.jobRow(suite, up.id)).status, 'COMPLETED');
    assert.ok(fs.readFileSync(S.finalFile(up.id)).equals(buf));
    assert.equal(fs.existsSync(S.partFile(up.id)), false);
  });

  it('reconcile removes idle orphan .part files, keeps fresh ones, and NEVER deletes a final file', async () => {
    const mk = (id, file, ageSeconds) => {
      fs.mkdirSync(path.join(S.STAGING_ROOT, id), { recursive: true });
      const f = path.join(S.STAGING_ROOT, id, file);
      fs.writeFileSync(f, 'x');
      const t = new Date(Date.now() - ageSeconds * 1000);
      fs.utimesSync(f, t, t);
      return f;
    };
    const oldPart = mk('11111111-1111-4111-8111-111111111111', 'source.mp4.part', 3600);
    const freshPart = mk('22222222-2222-4222-8222-222222222222', 'source.mp4.part', 1);
    const orphanFinal = mk('33333333-3333-4333-8333-333333333333', 'source.mp4', 3600);
    fs.mkdirSync(path.join(S.STAGING_ROOT, 'not-a-uuid'), { recursive: true });
    fs.writeFileSync(path.join(S.STAGING_ROOT, 'not-a-uuid', 'source.mp4.part'), 'x');

    const result = await S.makeWorker().reconcileFiles();
    assert.equal(result.partsRemoved, 1);
    assert.equal(result.orphanFinals, 1);
    assert.equal(fs.existsSync(oldPart), false);
    assert.equal(fs.existsSync(freshPart), true);
    assert.equal(fs.existsSync(orphanFinal), true, 'a final file is never deleted automatically');
    assert.equal(fs.existsSync(path.join(S.STAGING_ROOT, 'not-a-uuid', 'source.mp4.part')), true, 'only UUID directories are managed');
  });
});

// =============================================================================================================
describe('path safety', () => {
  it('upload ids that are not canonical UUIDs can never become paths', () => {
    const p = S.paths();
    for (const bad of ['../../etc/passwd', '..', '.', '/etc/passwd', '', 'a/b', '11111111-1111-4111-8111-111111111111/../x',
      '11111111-1111-4111-8111-11111111111', '%2e%2e%2f', 'C:\\windows', null, undefined, 42]) {
      assert.throws(() => p.uploadDir(bad), RangeError, String(bad));
      assert.throws(() => p.partPath(bad), RangeError);
      assert.throws(() => p.finalPath(bad), RangeError);
    }
    const ok = p.finalPath('11111111-1111-4111-8111-111111111111');
    assert.ok(ok.startsWith(S.STAGING_ROOT + path.sep));
    assert.equal(path.basename(ok), 'source.mp4');
  });

  it('stored relative paths cannot escape the root either', () => {
    const p = S.paths();
    assert.throws(() => p.resolveStored('../outside/source.mp4'), RangeError);
    assert.throws(() => p.resolveStored('/etc/passwd'), RangeError);
    assert.throws(() => p.resolveStored(''), RangeError);
    assert.ok(p.resolveStored('11111111-1111-4111-8111-111111111111/source.mp4').startsWith(S.STAGING_ROOT));
  });

  it('a staging directory that is a symlink is refused (nothing is written through it)', async () => {
    const { up } = await S.verifiedUpload(suite, 'symlink@example.com');
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-elsewhere-'));
    fs.symlinkSync(elsewhere, path.join(S.STAGING_ROOT, up.id));
    await S.makeWorker().tick();
    const job = await S.jobRow(suite, up.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.last_error_code, 'UNSAFE_PATH');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
});
