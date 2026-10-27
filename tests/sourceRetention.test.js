'use strict';

// P1: after processing succeeds and its outputs are verified, the raw source is deleted, the result is
// recorded, failed deletions are retried, and active/failed jobs or outputs are never touched.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers/uploadHarness');

const { makeFile } = H;
const suite = H.setupSuite();
const api = (agent) => H.api(suite, agent);
const dbRow = (id) => H.dbRow(suite, id);
const retention = () => require('../src/services/sourceRetentionService');

async function completedUpload(email, n = 1) {
  const { agent } = await H.signUp(suite, email);
  const up = await H.uploadFully(suite, agent, makeFile(45, n), n);
  await H.verifyAll(); // a source is only processed once its bytes were independently verified
  return { agent, up, row: await dbRow(up.id) };
}
const putOutput = (id, name = 'clip-1.mp4', bytes = 30) => {
  suite.fakeS3.putObject(`outputs/${id}/${name}`, Buffer.alloc(bytes, 5));
  return { key: `outputs/${id}/${name}`, sizeBytes: bytes };
};
const sweep = () => retention().deleteProcessedSources();
const reschedule = (id) => suite.pool.query(`UPDATE uploads SET delete_next_at = now() - interval '1 second' WHERE id = $1`, [id]);

describe('nothing is deleted unless processing succeeded and outputs are verified', () => {
  it('sources of queued, running, failed or unprocessed jobs are never deleted', async () => {
    const { up, row } = await completedUpload('keep@example.com');
    for (const state of [undefined, 'queued', 'processing', 'failed']) {
      if (state) await retention().setProcessingState(up.id, state);
      assert.deepEqual(await sweep(), { deleted: 0, failed: 0, requeued: 0 }, `state ${state}`);
      assert.ok(suite.fakeS3.objects.has(row.object_key), `source kept while ${state ?? 'unprocessed'}`);
    }
    assert.equal(suite.fakeS3.stats.delete, 0);
  });

  it('a missing or wrong-size output blocks deletion and keeps the source', async () => {
    const { up, row } = await completedUpload('missing-out@example.com');
    await assert.rejects(retention().recordProcessingSuccess(up.id, [{ key: `outputs/${up.id}/nope.mp4` }]), /missing or has the wrong size/);
    putOutput(up.id, 'small.mp4', 10);
    await assert.rejects(retention().recordProcessingSuccess(up.id, [{ key: `outputs/${up.id}/small.mp4`, sizeBytes: 999 }]), /wrong size/);
    await assert.rejects(retention().recordProcessingSuccess(up.id, []), /At least one verified output/);
    const after = await dbRow(up.id);
    assert.equal(after.source_state, 'retained');
    assert.equal(after.processing_state, 'none');
    assert.deepEqual(await sweep(), { deleted: 0, failed: 0, requeued: 0 });
    assert.ok(suite.fakeS3.objects.has(row.object_key));
  });

  it('outputs may not live inside the source area (so deleting/expiring sources can never remove them)', async () => {
    const { up, row } = await completedUpload('bad-out@example.com');
    suite.fakeS3.putObject('uploads/sneaky/out.mp4', Buffer.alloc(10));
    await assert.rejects(retention().recordProcessingSuccess(up.id, [{ key: 'uploads/sneaky/out.mp4' }]), /source area/);
    await assert.rejects(retention().recordProcessingSuccess(up.id, [{ key: row.object_key }]), /source area/);
  });

  it('the database itself refuses a deletion that skipped verification', async () => {
    const { up } = await completedUpload('constraint@example.com');
    await assert.rejects(
      suite.pool.query(`UPDATE uploads SET source_state = 'delete_pending' WHERE id = $1`, [up.id]),
      /uploads_source_delete_requires_verified_outputs/);
    await assert.rejects(
      suite.pool.query(`UPDATE uploads SET source_state = 'deleted', processing_state = 'processing' WHERE id = $1`, [up.id]),
      /uploads_source_delete_requires_verified_outputs/);
  });

  it('cannot record success twice, or for an upload that is not completed', async () => {
    const { up } = await completedUpload('twice@example.com');
    const out = putOutput(up.id);
    await retention().recordProcessingSuccess(up.id, [out]);
    await assert.rejects(retention().recordProcessingSuccess(up.id, [out]), /already processed|already being removed/);
    await assert.rejects(retention().setProcessingState(up.id, 'processing'), /already processed/);
    const { agent } = await H.signUp(suite, 'notdone@example.com');
    const inflight = (await H.initiate(suite, agent, makeFile(25, 7), 7).expect(201)).body.data.upload;
    await assert.rejects(retention().recordProcessingSuccess(inflight.id, [out]), /not completed/);
  });
});

describe('deleting the source and recording the result', () => {
  it('deletes the source, keeps the outputs, records the result, hides the public link, frees the quota', async () => {
    const { agent, up, row } = await completedUpload('delete@example.com');
    const out = putOutput(up.id);
    await retention().recordProcessingSuccess(up.id, [out]);
    assert.equal((await dbRow(up.id)).source_state, 'delete_pending');

    assert.deepEqual(await sweep(), { deleted: 1, failed: 0, requeued: 0 });
    const after = await dbRow(up.id);
    assert.equal(after.source_state, 'deleted');
    assert.ok(after.source_deleted_at);
    assert.equal(after.processing_state, 'succeeded');
    assert.deepEqual(after.outputs, [{ key: out.key, sizeBytes: 30 }]);
    assert.equal(after.delete_last_error, null);
    assert.equal(suite.fakeS3.objects.has(row.object_key), false, 'source object is gone');
    assert.equal(suite.fakeS3.objects.has(out.key), true, 'the verified output is untouched');

    const listed = (await api(agent).get('/api/uploads').expect(200)).body.data.uploads.find((u) => u.id === up.id);
    assert.equal(listed.sourceDeleted, true);
    assert.equal(listed.publicUrl, undefined, 'no link to a file that no longer exists');
  });

  it('the same file can be uploaded again after its source was deleted (no stale dedupe)', async () => {
    const { agent, up } = await completedUpload('again@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    await sweep();
    const res = await H.initiate(suite, agent, makeFile(45, 1), 1).expect(201);
    assert.notEqual(res.body.data.upload.id, up.id);
  });

  it('deleting is idempotent: an object that is already gone counts as deleted', async () => {
    const { up, row } = await completedUpload('gone@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    suite.fakeS3.objects.delete(row.object_key); // removed by something else (e.g. the lifecycle net)
    assert.equal((await sweep()).deleted, 1);
    assert.equal((await dbRow(up.id)).source_state, 'deleted');
    assert.deepEqual(await sweep(), { deleted: 0, failed: 0, requeued: 0 }, 'a second sweep has nothing to do');
  });

  it('two sweeps at once delete the source exactly once', async () => {
    const { up } = await completedUpload('parallel@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    const results = await Promise.all([sweep(), sweep(), sweep()]);
    assert.equal(results.reduce((s, r) => s + r.deleted, 0), 1);
    assert.equal(suite.fakeS3.stats.delete, 1);
  });
});

describe('failed deletions are retried', () => {
  it('records the failure, backs off, retries, and eventually succeeds', async () => {
    const { up, row } = await completedUpload('retry@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    suite.fakeS3.failNext('delete', Infinity, 500);

    const r1 = await sweep();
    assert.equal(r1.failed, 1);
    let state = await dbRow(up.id);
    assert.equal(state.source_state, 'delete_pending');
    assert.equal(state.delete_attempts, 1);
    assert.match(state.delete_last_error, /./);
    assert.ok(new Date(state.delete_next_at) > new Date(), 'next attempt is scheduled in the future');
    assert.deepEqual(await sweep(), { deleted: 0, failed: 0, requeued: 0 }, 'not retried before the backoff elapses');

    await reschedule(up.id);
    assert.equal((await sweep()).failed, 1);
    state = await dbRow(up.id);
    assert.equal(state.delete_attempts, 2);
    assert.ok(suite.fakeS3.objects.has(row.object_key), 'source still safely present while deletion keeps failing');

    suite.fakeS3.clearFaults();
    await reschedule(up.id);
    assert.equal((await sweep()).deleted, 1);
    state = await dbRow(up.id);
    assert.equal(state.source_state, 'deleted');
    assert.equal(state.delete_last_error, null);
    assert.equal(state.delete_attempts, 3);
  });

  it('backoff grows exponentially and is capped', () => {
    const { backoffSeconds } = retention();
    assert.deepEqual([1, 2, 3, 4, 5].map(backoffSeconds), [60, 120, 240, 480, 960]);
    assert.equal(backoffSeconds(30), 6 * 3600);
  });

  it('a delete that "succeeds" but leaves the object in place is treated as a failure', async () => {
    const { up, row } = await completedUpload('liar@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    const storage = require('../src/services/storageService');
    const original = storage.deleteObject;
    storage.deleteObject = async () => {}; // storage says OK but nothing happened
    try {
      assert.equal((await sweep()).failed, 1);
      assert.match((await dbRow(up.id)).delete_last_error, /still exists/);
      assert.equal((await dbRow(up.id)).source_state, 'delete_pending');
    } finally {
      storage.deleteObject = original;
    }
    await reschedule(up.id);
    assert.equal((await sweep()).deleted, 1);
    assert.equal(suite.fakeS3.objects.has(row.object_key), false);
  });

  it('a sweeper that died mid-delete leaves "deleting" rows that are put back in the queue', async () => {
    const { up } = await completedUpload('crashdel@example.com');
    await retention().recordProcessingSuccess(up.id, [putOutput(up.id)]);
    await suite.pool.query(`UPDATE uploads SET source_state = 'deleting' WHERE id = $1`, [up.id]);
    assert.deepEqual(await sweep(), { deleted: 0, failed: 0, requeued: 0 }, 'a fresh claim is respected');
    await H.backdate(suite, up.id, '1 hour');
    const result = await sweep();
    assert.equal(result.requeued, 1);
    await sweep();
    assert.equal((await dbRow(up.id)).source_state, 'deleted');
  });

  it('refuses to delete anything outside the uploads/ area, even if a row was tampered with', async () => {
    const { up } = await completedUpload('tamper@example.com');
    const out = putOutput(up.id);
    await retention().recordProcessingSuccess(up.id, [out]);
    await suite.pool.query(`UPDATE uploads SET object_key = $2 WHERE id = $1`, [up.id, out.key]);
    const result = await sweep();
    assert.equal(result.failed, 1);
    assert.match((await dbRow(up.id)).delete_last_error, /outside uploads\//);
    assert.ok(suite.fakeS3.objects.has(out.key), 'the output was NOT deleted');
    assert.equal(suite.fakeS3.stats.delete, 0);
  });

  it('only the due batch is processed, and failures do not block other uploads', async () => {
    const a = await completedUpload('batch-a@example.com', 1);
    const b = await completedUpload('batch-b@example.com', 2);
    await retention().recordProcessingSuccess(a.up.id, [putOutput(a.up.id)]);
    await retention().recordProcessingSuccess(b.up.id, [putOutput(b.up.id)]);
    suite.fakeS3.failNext('delete', 4, 500); // outlasts the SDK's own 4 attempts for ONE delete; the next one is healthy
    const result = await sweep();
    assert.equal(result.deleted + result.failed, 2);
    assert.equal(result.deleted, 1);
    assert.equal(result.failed, 1);
  });
});
