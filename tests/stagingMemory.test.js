'use strict';

// The download must be a bounded-memory stream: R2 read stream -> hash/count -> NVMe write stream.
// A 192 MiB object is staged while process memory is sampled; buffering the file would add >= 192 MiB.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const crypto = require('crypto');
const H = require('./helpers/uploadHarness');
const S = require('./helpers/stagingHarness');

const suite = S.setupStagingSuite();
const MiB = 1024 * 1024;

describe('streaming does not buffer the video in memory', () => {
  it('stages a 192 MiB object with a small, bounded memory footprint and a correct hash', async () => {
    const size = 192 * MiB;
    // Build the "video" in 4 MiB blocks so the test itself holds the source only once (inside the fake S3).
    const block = crypto.randomBytes(4 * MiB);
    const data = Buffer.alloc(size);
    for (let o = 0; o < size; o += block.length) block.copy(data, o);
    const expectedSha = S.sha256(data);

    const { agent, user } = await H.signUp(suite, 'big@example.com');
    const key = `uploads/${user.id}/big/episode.mp4`;
    suite.fakeS3.putObject(key, data);
    const id = crypto.randomUUID();
    await suite.pool.query(
      `INSERT INTO uploads (id, user_id, fingerprint, original_filename, content_type, size_bytes, part_size_bytes, total_parts,
                            object_key, status, integrity_state, integrity_method, integrity_verified_at, file_sha256, completed_at)
       VALUES ($1, $2, $3, 'episode.mp4', 'video/mp4', $4, $5, 24, $6, 'completed', 'verified', 'read-back', now(), $7, now())`,
      [id, user.id, H.fingerprint(99), size, 8 * MiB, key, expectedSha]);
    await S.repo().enqueueMissingVerified();
    assert.equal(agent && true, true);

    global.gc?.();
    const base = process.memoryUsage().rss;
    let peak = base;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    await S.makeWorker().tick();
    clearInterval(sampler);

    const job = await S.jobRow(suite, id);
    assert.equal(job.status, 'COMPLETED', job.last_error);
    assert.equal(fs.statSync(S.finalFile(id)).size, size);
    const stagedSha = crypto.createHash('sha256');
    await new Promise((res, rej) => fs.createReadStream(S.finalFile(id)).on('data', (c) => stagedSha.update(c)).on('end', res).on('error', rej));
    assert.equal(stagedSha.digest('hex'), expectedSha);

    const growthMiB = (peak - base) / MiB;
    assert.ok(growthMiB < 96, `peak RSS grew by ${growthMiB.toFixed(1)} MiB while staging 192 MiB (a buffered download would grow >= 192 MiB)`);
  });
});
