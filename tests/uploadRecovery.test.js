'use strict';

// P1: sessions stuck in "completing" (the server died mid-finalization) are recovered by asking storage
// what actually happened before deciding to recover, release, or expire them.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { md5 } = require('./helpers/fakeS3');
const H = require('./helpers/uploadHarness');

const { range, makeFile, sha256Hex, sliceOf } = H;
const suite = H.setupSuite({ UPLOAD_SESSION_TTL_HOURS: '1', UPLOAD_COMPLETE_STALE_SECONDS: '120' });
const api = (agent) => H.api(suite, agent);
const dbRow = (id) => H.dbRow(suite, id);
const svc = () => require('../src/services/uploadService');

/** A fully uploaded session whose finalizer "crashed": status completing, clock older than the stale limit. */
async function crashedDuringCompletion(email, { age = '10 minutes' } = {}) {
  const { agent } = await H.signUp(suite, email);
  const buf = makeFile(45);
  const up = (await H.initiate(suite, agent, buf).expect(201)).body.data.upload;
  await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
  await suite.pool.query(`UPDATE uploads SET status = 'completing' WHERE id = $1`, [up.id]);
  await H.backdate(suite, up.id, age);
  return { agent, buf, up, row: await dbRow(up.id) };
}

describe('stuck "completing" sessions', () => {
  it('storage already created the final object -> recorded as completed (no second assemble)', async () => {
    const { buf, up, row } = await crashedDuringCompletion('rec1@example.com');
    suite.fakeS3.finishBehindTheScenes(row.storage_upload_id);
    const result = await svc().recoverStuckCompleting();
    assert.deepEqual(result, { recovered: 1, released: 0, expired: 0 });
    const done = await dbRow(up.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.integrity_state, 'pending', 'a recovered object is unproven until it is read back');
    assert.equal(done.part_manifest_digest, sha256Hex(range(1, 5).map((n) => sha256Hex(sliceOf(buf, n))).join('')));
    assert.equal(suite.fakeS3.stats.complete, 0);
    assert.equal(md5(suite.fakeS3.objects.get(done.object_key).data), md5(buf), 'the object is untouched');
  });

  it('final object exists but has the wrong size -> deleted and the session retired', async () => {
    const { up, row } = await crashedDuringCompletion('rec2@example.com');
    suite.fakeS3.putObject(row.object_key, Buffer.alloc(7)); // truncated garbage
    const result = await svc().recoverStuckCompleting();
    assert.equal(result.expired, 1);
    const after = await dbRow(up.id);
    assert.equal(after.status, 'expired');
    assert.equal(after.end_reason, 'final_object_size_mismatch');
    assert.equal(suite.fakeS3.objects.has(row.object_key), false);
  });

  it('no object but all parts still stored -> handed back to the client, who can simply complete', async () => {
    const { agent, up } = await crashedDuringCompletion('rec3@example.com');
    const result = await svc().recoverStuckCompleting();
    assert.deepEqual(result, { recovered: 0, released: 1, expired: 0 });
    assert.equal((await dbRow(up.id)).status, 'uploading');
    assert.equal(suite.fakeS3.multiparts.size, 1, 'the uploaded parts were NOT thrown away');
    await api(agent).post(`/api/uploads/${up.id}/complete`).expect(200);
  });

  it('no object and nothing in storage -> expired', async () => {
    const { up } = await crashedDuringCompletion('rec4@example.com');
    suite.fakeS3.multiparts.clear();
    const result = await svc().recoverStuckCompleting();
    assert.equal(result.expired, 1);
    assert.equal((await dbRow(up.id)).end_reason, 'completing_storage_session_missing');
  });

  it('abandoned for longer than the idle limit -> aborted in storage and expired', async () => {
    const { up } = await crashedDuringCompletion('rec5@example.com', { age: '3 hours' });
    const result = await svc().recoverStuckCompleting();
    assert.equal(result.expired, 1);
    assert.equal((await dbRow(up.id)).end_reason, 'stale_completing');
    assert.equal(suite.fakeS3.multiparts.size, 0, 'stored parts were freed');
  });

  it('leaves a FRESH completing session alone (a live finalizer is working on it)', async () => {
    const { agent } = await H.signUp(suite, 'fresh@example.com');
    const buf = makeFile(45);
    const up = (await H.initiate(suite, agent, buf).expect(201)).body.data.upload;
    await H.putPartsOk(suite, agent, up.id, buf, range(1, 5));
    await suite.pool.query(`UPDATE uploads SET status = 'completing' WHERE id = $1`, [up.id]);
    assert.deepEqual(await svc().recoverStuckCompleting(), { recovered: 0, released: 0, expired: 0 });
    assert.equal((await dbRow(up.id)).status, 'completing');
  });

  it('a storage error during recovery changes nothing and is retried by the next sweep', async () => {
    const { up, row } = await crashedDuringCompletion('rec6@example.com');
    suite.fakeS3.finishBehindTheScenes(row.storage_upload_id);
    suite.fakeS3.failNext('head', Infinity, 500);
    const first = await svc().recoverStuckCompleting();
    assert.deepEqual(first, { recovered: 0, released: 0, expired: 0 });
    assert.equal((await dbRow(up.id)).status, 'completing', 'untouched, not wrongly expired');
    suite.fakeS3.clearFaults();
    await H.backdate(suite, up.id, '10 minutes'); // the takeover refreshed the clock; let it age again
    assert.equal((await svc().recoverStuckCompleting()).recovered, 1);
  });

  it('two sweepers at once: exactly one acts', async () => {
    const { row } = await crashedDuringCompletion('rec7@example.com');
    suite.fakeS3.finishBehindTheScenes(row.storage_upload_id);
    const [a, b, c] = await Promise.all([svc().recoverStuckCompleting(), svc().recoverStuckCompleting(), svc().recoverStuckCompleting()]);
    assert.equal(a.recovered + b.recovered + c.recovered, 1);
  });

  it('a live client and the sweeper cannot both finalize the same session', async () => {
    const { agent, up } = await crashedDuringCompletion('rec8@example.com');
    const [client, sweep] = await Promise.all([api(agent).post(`/api/uploads/${up.id}/complete`), svc().recoverStuckCompleting()]);
    assert.ok([200, 409].includes(client.status));
    assert.equal((await dbRow(up.id)).status === 'completed' || (await dbRow(up.id)).status === 'uploading', true);
    assert.ok(suite.fakeS3.stats.complete <= 1, 'the object was assembled at most once');
    assert.ok(sweep.recovered + sweep.released + sweep.expired <= 1);
  });
});

describe('maintenance orchestration', () => {
  it('one failing step never stops the others, and the report says what happened', async () => {
    const { runMaintenance } = require('../src/services/uploadMaintenance');
    const uploadService = svc();
    const original = uploadService.enforceByteLimits;
    uploadService.enforceByteLimits = async () => { throw new Error('boom'); };
    try {
      const { agent } = await H.signUp(suite, 'maint@example.com');
      const up = (await H.initiate(suite, agent, makeFile(25)).expect(201)).body.data.upload;
      await H.backdate(suite, up.id, '3 hours'); // idle past the 1 h limit
      const report = await runMaintenance();
      assert.equal(report.byteAudit.error, 'boom');
      assert.equal(report.idleSessions, 1, 'later steps still ran');
      assert.equal((await dbRow(up.id)).status, 'expired');
      assert.ok('sourceDeletion' in report && 'stuckCompleting' in report && 'staleInitiating' in report);
    } finally {
      uploadService.enforceByteLimits = original;
    }
  });

  it('is safe to run repeatedly and concurrently on a quiet system', async () => {
    const { runMaintenance } = require('../src/services/uploadMaintenance');
    const reports = await Promise.all([runMaintenance(), runMaintenance(), runMaintenance()]);
    for (const r of reports) for (const v of Object.values(r)) assert.ok(!(v && v.error), JSON.stringify(r));
  });
});
