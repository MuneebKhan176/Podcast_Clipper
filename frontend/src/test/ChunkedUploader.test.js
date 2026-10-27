import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/httpClient.js';
import { ChunkedUploader, UploadState, wakeableSleep } from '../upload/ChunkedUploader.js';
import { computeFingerprint, samplePlan } from '../upload/fingerprint.js';
import { sha256Hex, sha256HexOfBytes } from '../upload/sha256.js';

// ---- A fake of the backend + cloud storage ------------------------------------------------------
// `stored` = parts the storage service holds (the resume checkpoint); `hashes` = the server's manifest.
const bytesOf = (size, seed = 1) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) % 251);
const makeFile = (size, seed = 1, name = 'talk.mp4') => new File([bytesOf(size, seed)], name, { type: 'video/mp4', lastModified: 1_700_000_000_000 });

async function createWorld({ size = 45, partSize = 10, stored = [], status = 'uploading', previous = makeFile(size, 1) } = {}) {
  const totalParts = Math.ceil(size / partSize);
  const partOf = (file, n) => file.slice((n - 1) * partSize, Math.min(n * partSize, size));
  const world = {
    size, partSize, totalParts, status, clock: 0,
    stored: new Set(stored),
    hashes: new Map(), // the server-side manifest: partNumber -> sha256
    storedHash: new Map(), // sha256 of the bytes that REALLY reached storage, per part
    puts: [], signCalls: [], signedHashes: [], initiateCalls: [], completeCalls: 0, abortCalls: 0, sleeps: [],
    active: 0, peakActive: 0,
    putFailures: {}, down: false, gate: null,
    completeScript: [], initiateFailures: [], signFailures: [], notices: [],
    completeIntegrity: undefined, // 'pending' => the server verifies after assembling
    verifyScript: [], getFailures: [], getCalls: 0, initiateIntegrity: undefined,
    expiresInMs: 900_000,
  };
  for (const n of stored) {
    const h = await sha256Hex(partOf(previous, n));
    world.hashes.set(n, h);
    world.storedHash.set(n, h);
  }

  world.api = {
    initiate: async (body) => {
      world.initiateCalls.push(body);
      if (world.initiateFailures.length) throw world.initiateFailures.shift();
      const completedParts = [...world.stored].sort((a, b) => a - b);
      return {
        upload: {
          id: 'up-1', status: world.status, sizeBytes: size, partSizeBytes: partSize, totalParts, completedParts,
          ...(world.initiateIntegrity ? { integrity: { state: world.initiateIntegrity } } : {}),
          partHashes: Object.fromEntries(completedParts.filter((n) => world.hashes.has(n)).map((n) => [n, world.hashes.get(n)])),
        },
      };
    },
    signParts: async (id, parts) => {
      world.signCalls.push(parts.map((p) => p.partNumber));
      world.signedHashes.push(...parts);
      if (world.signFailures.length) throw world.signFailures.shift();
      for (const p of parts) world.hashes.set(p.partNumber, p.sha256);
      return {
        parts: parts.map((p) => ({ partNumber: p.partNumber, url: `https://storage.test/${p.partNumber}` })),
        expiresAt: new Date(Date.now() + world.expiresInMs).toISOString(),
        expiresInSeconds: world.expiresInMs / 1000,
      };
    },
    complete: async () => {
      world.completeCalls++;
      if (world.completeScript.length) throw world.completeScript.shift();
      const missing = [];
      for (let n = 1; n <= totalParts; n++) if (!world.stored.has(n) || !world.hashes.has(n)) missing.push(n);
      if (missing.length) throw new ApiError(409, 'Upload is incomplete', { reason: 'incomplete', missingParts: missing });
      world.status = 'completed';
      return {
        id: 'up-1', status: 'completed', publicUrl: 'https://pub.test/video.mp4',
        ...(world.completeIntegrity ? { integrity: { state: world.completeIntegrity } } : {}),
      };
    },
    getUpload: async () => {
      world.getCalls++;
      if (world.getFailures.length) throw world.getFailures.shift();
      const next = world.verifyScript.shift() ?? { status: 'completed', integrity: { state: 'verified' } };
      return { id: 'up-1', publicUrl: 'https://pub.test/video.mp4', ...next };
    },
    abort: async () => { world.abortCalls++; },
  };

  world.putPart = async (url, blob, { signal, onProgress }) => {
    const n = Number(url.split('/').pop());
    world.active++;
    world.peakActive = Math.max(world.peakActive, world.active);
    try {
      if (world.gate) await world.gate(n, signal);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (world.down) throw netError({ sentBytes: 100 });
      const failure = world.putFailures[n]?.shift();
      if (failure) throw failure;
      onProgress?.(Math.floor(blob.size / 2));
      world.puts.push({ n, bytes: blob.size });
      world.stored.add(n);
      world.storedHash.set(n, await sha256Hex(blob));
      onProgress?.(blob.size);
    } finally {
      world.active--;
    }
  };

  world.sleep = async (ms) => { world.sleeps.push(ms); world.clock += ms; }; // sleeping advances the fake clock
  world.partHash = (file, n) => sha256Hex(partOf(file, n));
  return world;
}

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { name: 'PartUploadError', status, sentBytes: 0, kind: 'http' });
// A failure with no HTTP status. sentBytes > 0 means the connection had been working (a real drop);
// sentBytes 0 means the request never started (CORS block / blocked host / no internet).
const netError = ({ sentBytes = 0, kind = 'network' } = {}) => Object.assign(new Error('Network error'), { name: 'PartUploadError', sentBytes, kind });

function makeUploader(world, extra = {}, file = makeFile(world.size)) {
  const states = [];
  const snapshots = [];
  const uploader = new ChunkedUploader(file, {
    api: world.api, putPart: world.putPart, sleep: world.sleep,
    now: () => Date.now() + world.clock,
    random: () => 1, // no jitter: delay = the full exponential value
    waitForOnline: async () => {},
    probeStorage: async () => false, // by default: "storage host unreachable" (internet down)
    baseDelayMs: 100, maxDelayMs: 10_000, maxAttempts: 4, concurrency: 3,
    giveUpAfterMs: 1e12, verifyPollMs: 100, maxVerifyPollMs: 1000, verifyTimeoutMs: 1e12,
    onChange: (s) => { snapshots.push(s); if (states.at(-1) !== s.state) states.push(s.state); },
    ...extra,
  });
  return { uploader, states, snapshots };
}
const putsFor = (world, n) => world.puts.filter((p) => p.n === n).length;

// ------------------------------------------------------------------------------------------------
describe('happy path', () => {
  it('uploads every part with the right sizes, then completes once', async () => {
    const world = await createWorld({ size: 45, partSize: 10 });
    const { uploader, states } = makeUploader(world);
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(result.percent).toBe(100);
    expect(result.upload.publicUrl).toBe('https://pub.test/video.mp4');
    expect(world.puts.map((p) => p.n).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(world.puts.find((p) => p.n === 5).bytes).toBe(5);
    expect(world.completeCalls).toBe(1);
    expect(world.initiateCalls).toHaveLength(1);
    expect(states).toEqual([UploadState.PREPARING, UploadState.UPLOADING, UploadState.COMPLETING, UploadState.COMPLETED]);
  });

  it('announces the SHA-256 of every part when asking for upload URLs (the integrity manifest)', async () => {
    const file = makeFile(45);
    const world = await createWorld({ size: 45 });
    await makeUploader(world, {}, file).uploader.start();
    const signed = new Map(world.signedHashes.map((p) => [p.partNumber, p.sha256]));
    expect([...signed.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
    for (const n of [1, 2, 3, 4, 5]) expect(signed.get(n)).toBe(await world.partHash(file, n));
    // and what really reached storage is what was announced
    for (const n of [1, 2, 3, 4, 5]) expect(world.storedHash.get(n)).toBe(signed.get(n));
  });

  it('sends the content fingerprint the server needs for idempotent initiate', async () => {
    const world = await createWorld({ size: 45 });
    await makeUploader(world).uploader.start();
    expect(world.initiateCalls[0]).toMatchObject({ filename: 'talk.mp4', size: 45, contentType: 'video/mp4' });
    expect(world.initiateCalls[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never has more than `concurrency` parts in flight, and does use the parallelism', async () => {
    const world = await createWorld({ size: 100, partSize: 10 });
    world.gate = () => new Promise((r) => setTimeout(r, 5));
    await makeUploader(world, { concurrency: 3 }).uploader.start();
    expect(world.peakActive).toBe(3);
    expect(world.puts).toHaveLength(10);
  });

  it('asks for upload URLs in batches, not one request per part', async () => {
    const world = await createWorld({ size: 100, partSize: 10 });
    await makeUploader(world, { signBatchSize: 4, concurrency: 1 }).uploader.start();
    expect(world.signCalls.length).toBeLessThanOrEqual(3);
    expect(world.signCalls.flat().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('reports monotonic progress that ends at exactly 100%', async () => {
    const world = await createWorld({ size: 45 });
    const { uploader, snapshots } = makeUploader(world, { concurrency: 1 });
    await uploader.start();
    const seen = snapshots.map((s) => s.uploadedBytes);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen.at(-1)).toBe(45);
  });
});

describe('resuming: the checkpoint is verified against THIS file', () => {
  it('uploads only the missing parts when the stored parts match the file', async () => {
    const world = await createWorld({ size: 45, stored: [1, 2, 3] });
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.puts.map((p) => p.n).sort()).toEqual([4, 5]);
    expect(result.resumedBytes).toBe(30);
  });

  it('re-sends a stored part whose content differs (same name/size/fingerprint, edited in an unsampled region)', async () => {
    const original = makeFile(45, 1);
    const edited = new File([(() => { const b = bytesOf(45, 1); b[15] ^= 0xff; return b; })()], 'talk.mp4', { type: 'video/mp4' }); // byte inside part 2
    const world = await createWorld({ size: 45, stored: [1, 2, 3], previous: original });
    const sameFingerprint = async () => 'a'.repeat(64);
    const { uploader } = makeUploader(world, { computeFingerprint: sameFingerprint }, edited);
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.puts.map((p) => p.n).sort()).toEqual([2, 4, 5]); // 1 and 3 matched; 2 was different; 4, 5 were missing
    expect(world.storedHash.get(2)).toBe(await world.partHash(edited, 2));
    expect(result.resumedBytes).toBe(20);
  });

  it('a completely different video can never inherit another video\'s parts', async () => {
    const world = await createWorld({ size: 45, stored: [1, 2, 3, 4], previous: makeFile(45, 1) });
    const other = makeFile(45, 7);
    const { uploader } = makeUploader(world, { computeFingerprint: async () => 'b'.repeat(64) }, other);
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.puts.map((p) => p.n).sort()).toEqual([1, 2, 3, 4, 5]);
    for (let n = 1; n <= 5; n++) expect(world.storedHash.get(n)).toBe(await world.partHash(other, n));
    expect(result.resumedBytes).toBe(0);
  });

  it('does not trust a stored part the server has no recorded hash for', async () => {
    const world = await createWorld({ size: 45, stored: [1, 2, 3] });
    world.hashes.delete(2);
    await makeUploader(world).uploader.start();
    expect(world.puts.map((p) => p.n).sort()).toEqual([2, 4, 5]);
  });

  it('tells the user it is verifying, and when parts did not match', async () => {
    const world = await createWorld({ size: 45, stored: [1, 2], previous: makeFile(45, 9) });
    const { uploader, snapshots } = makeUploader(world, { computeFingerprint: async () => 'c'.repeat(64) });
    await uploader.start();
    expect(snapshots.some((s) => /Verifying previous progress/.test(s.notice))).toBe(true);
    expect(snapshots.some((s) => /did not match this file/.test(s.notice))).toBe(true);
  });

  it('returns immediately when the file was already uploaded (nothing is sent or hashed)', async () => {
    const world = await createWorld({ size: 45, status: 'completed' });
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.puts).toHaveLength(0);
    expect(world.completeCalls).toBe(0);
  });

  it('a brand-new uploader for the same file (page reload) continues where the old one stopped', async () => {
    const world = await createWorld({ size: 45 });
    world.putFailures[4] = [httpError(400)]; // part 4 is rejected for good: the first run ends in an error
    const first = makeUploader(world, { concurrency: 1 });
    expect((await first.uploader.start()).state).toBe(UploadState.ERROR);
    expect(world.puts.map((p) => p.n)).toEqual([1, 2, 3]);

    const second = makeUploader(world, { concurrency: 1 }); // "reload the page": new object, same file
    const result = await second.uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    for (const n of [1, 2, 3]) expect(putsFor(world, n)).toBe(1);
    expect(world.puts.map((p) => p.n).slice(3)).toEqual([4, 5]);
  });
});

describe('a lost connection never ends the upload', () => {
  it('rides out a LONG outage on one part (60 consecutive failures) and still finishes', async () => {
    const world = await createWorld({ size: 45 });
    world.putFailures[2] = Array.from({ length: 60 }, () => netError({ sentBytes: 4096 }));
    const { uploader, states } = makeUploader(world, { concurrency: 1 });
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(states).not.toContain(UploadState.ERROR);
    expect(world.sleeps.length).toBe(60);
    expect(Math.max(...world.sleeps)).toBe(10_000); // backoff is capped, not unbounded
    expect(putsFor(world, 2)).toBe(1);
  });

  it('backoff is exponential, capped, and jittered', async () => {
    const world = await createWorld({ size: 10, partSize: 10 });
    world.putFailures[1] = Array.from({ length: 6 }, () => httpError(503));
    await makeUploader(world, { baseDelayMs: 1000, maxDelayMs: 3000, random: () => 0 }).uploader.start();
    expect(world.sleeps).toEqual([500, 1000, 1500, 1500, 1500, 1500]); // 50% of min(cap, base*2^(n-1))
  });

  it('a whole-network outage hitting ALL in-flight parts at once is waited out, then everything finishes', async () => {
    const world = await createWorld({ size: 100, partSize: 10 });
    world.down = true;
    world.sleep = async (ms) => { world.sleeps.push(ms); world.clock += ms; if (world.sleeps.length >= 25) world.down = false; };
    const { uploader, states } = makeUploader(world, { concurrency: 3 });
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(states).not.toContain(UploadState.ERROR);
    expect(world.sleeps.length).toBeGreaterThanOrEqual(25);
    for (let n = 1; n <= 10; n++) expect(putsFor(world, n)).toBe(1); // each part stored exactly once
  });

  it('shows "reconnecting" while waiting and clears it as soon as data flows again', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[2] = [netError({ sentBytes: 10 }), netError({ sentBytes: 10 })];
    const { uploader, snapshots } = makeUploader(world, { concurrency: 1 });
    await uploader.start();
    const waiting = snapshots.filter((s) => s.reconnecting);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting[0].notice).toMatch(/Connection lost.*Retrying in 0\.1s|Retrying in 1s/);
    expect(waiting[0].notice).toMatch(/progress is saved/);
    expect(snapshots.at(-1).reconnecting).toBe(false);
    expect(snapshots.at(-1).retries).toBe(2);
  });

  it('keeps going through repeated outages: success between outages resets the failure streak', async () => {
    const world = await createWorld({ size: 60, partSize: 10 });
    for (const n of [1, 3, 5]) world.putFailures[n] = Array.from({ length: 6 }, () => netError({ sentBytes: 50 }));
    const result = await makeUploader(world, { concurrency: 1, giveUpAfterMs: 30_000 }).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED); // three outages, each shorter than giveUpAfterMs, none fatal
  });

  it('retries 5xx and 429 from storage the same patient way', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[1] = [httpError(500), httpError(502), httpError(503), httpError(429), httpError(408)];
    expect((await makeUploader(world, { concurrency: 1 }).uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('does not burn retry attempts while the browser is offline; continues when it is back', async () => {
    const world = await createWorld({ size: 30 });
    let online = false;
    const waiting = [];
    const { uploader } = makeUploader(world, { waitForOnline: () => (online ? Promise.resolve() : new Promise((r) => waiting.push(r))) });
    const run = uploader.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(world.puts).toHaveLength(0);
    expect(world.initiateCalls).toHaveLength(0);
    online = true;
    waiting.forEach((r) => r());
    expect((await run).state).toBe(UploadState.COMPLETED);
    expect(world.sleeps).toEqual([]);
  });

  it('wakes from a backoff sleep the moment the browser comes back online', async () => {
    vi.useFakeTimers();
    try {
      let woke = false;
      const sleeping = wakeableSleep(60_000).then(() => { woke = true; });
      await vi.advanceTimersByTimeAsync(1000);
      expect(woke).toBe(false);
      window.dispatchEvent(new Event('online'));
      await sleeping;
      expect(woke).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakeableSleep also ends when the run is stopped', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let woke = false;
      const sleeping = wakeableSleep(60_000, controller.signal).then(() => { woke = true; });
      controller.abort();
      await sleeping;
      expect(woke).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only a very long continuous outage with NO progress ends the run, and Resume then continues from the checkpoint', async () => {
    const world = await createWorld({ size: 45 });
    world.down = true;
    const first = makeUploader(world, { concurrency: 1, giveUpAfterMs: 5_000 });
    const r1 = await first.uploader.start();
    expect(r1.state).toBe(UploadState.ERROR);
    expect(r1.error).toMatch(/progress is saved.*Resume/);
    expect(world.puts).toHaveLength(0);

    world.down = false; // connectivity returns later
    const r2 = await first.uploader.start();
    expect(r2.state).toBe(UploadState.COMPLETED);
    for (let n = 1; n <= 5; n++) expect(putsFor(world, n)).toBe(1);
  });
});

describe('setup problems are reported at once instead of retried forever (e.g. a missing CORS rule)', () => {
  it('first part never works, request never starts, storage host IS reachable -> fail fast with the likely cause', async () => {
    const world = await createWorld({ size: 45 });
    world.putFailures[1] = Array.from({ length: 50 }, () => netError({ sentBytes: 0 }));
    const probe = vi.fn(async () => true);
    const { uploader } = makeUploader(world, { concurrency: 1, probeStorage: probe });
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/refusing to send the video/);
    expect(result.error).toMatch(/CORS/);
    expect(result.error).toMatch(/check:storage/);
    expect(world.sleeps).toHaveLength(3); // 4 attempts, not 50
    expect(probe).toHaveBeenCalledWith('https://storage.test');
  });

  it('the same symptom with storage unreachable (no internet) is waited out instead of blamed on setup', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[1] = Array.from({ length: 12 }, () => netError({ sentBytes: 0 }));
    const { uploader, snapshots } = makeUploader(world, { concurrency: 1, probeStorage: async () => false });
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(snapshots.some((s) => /check your internet connection/.test(s.notice))).toBe(true);
  });

  it('never blames the setup once a part has been stored in this run (the path is proven to work)', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[2] = Array.from({ length: 20 }, () => netError({ sentBytes: 0 }));
    const { uploader } = makeUploader(world, { concurrency: 1, probeStorage: async () => true });
    expect((await uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('a stalled connection (bytes were flowing) is a network problem, never a setup problem', async () => {
    const world = await createWorld({ size: 10, partSize: 10 });
    world.putFailures[1] = Array.from({ length: 9 }, () => netError({ sentBytes: 0, kind: 'stalled' }));
    const { uploader } = makeUploader(world, { probeStorage: async () => true });
    expect((await uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('a request that sent bytes before failing is a network problem, never a setup problem', async () => {
    const world = await createWorld({ size: 10, partSize: 10 });
    world.putFailures[1] = Array.from({ length: 9 }, () => netError({ sentBytes: 1 }));
    expect((await makeUploader(world, { probeStorage: async () => true }).uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('after the CORS fix, pressing Resume simply works', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[1] = Array.from({ length: 4 }, () => netError({ sentBytes: 0 }));
    const { uploader } = makeUploader(world, { concurrency: 1, probeStorage: async () => true });
    expect((await uploader.start()).state).toBe(UploadState.ERROR);
    expect((await uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('persistent 403s (bad token permissions / clock) are bounded and name the likely cause', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[1] = Array.from({ length: 50 }, () => httpError(403));
    const result = await makeUploader(world, { concurrency: 1, maxAttempts: 4 }).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/refused part 1 \(HTTP 403\).*Object Read & Write/);
    expect(world.signCalls.flat().filter((n) => n === 1).length).toBe(4); // a FRESH URL each time
  });

  it('refreshes an expired presigned URL (one 403) and retries immediately without backoff', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[1] = [httpError(403)];
    const result = await makeUploader(world, { concurrency: 1, signBatchSize: 1 }).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.signCalls.flat().filter((n) => n === 1)).toHaveLength(2);
    expect(world.sleeps).toEqual([]);
  });

  it('does not retry other permanent storage rejections (4xx)', async () => {
    const world = await createWorld({ size: 30 });
    world.putFailures[2] = [httpError(400), httpError(400)];
    const result = await makeUploader(world, { concurrency: 1 }).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/rejected part 2 \(HTTP 400\)/);
    expect(world.sleeps).toEqual([]);
  });

  it('stops all workers promptly when one part fails fatally', async () => {
    const world = await createWorld({ size: 100, partSize: 10 });
    world.putFailures[1] = [httpError(400)];
    world.gate = () => new Promise((r) => setTimeout(r, 5));
    const result = await makeUploader(world, { concurrency: 2 }).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(world.puts.length).toBeLessThan(10);
  });
});

describe('server calls (start / sign / finish)', () => {
  it('fails fast, with a clear message, if the API was never reachable', async () => {
    const world = await createWorld({ size: 30 });
    world.initiateFailures = Array.from({ length: 10 }, () => new ApiError(0, 'Unable to reach the server'));
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/Could not reach the server/);
    expect(world.initiateCalls).toHaveLength(4);
  });

  it('retries the initial call on a couple of transient errors', async () => {
    const world = await createWorld({ size: 30 });
    world.initiateFailures = [new ApiError(0, 'down'), new ApiError(503, 'down')];
    expect((await makeUploader(world).uploader.start()).state).toBe(UploadState.COMPLETED);
    expect(world.sleeps).toEqual([100, 200]);
  });

  it('once the API has answered, a later outage on sign or finish is waited out, not fatal', async () => {
    const world = await createWorld({ size: 30 });
    world.signFailures = Array.from({ length: 12 }, () => new ApiError(0, 'offline'));
    world.completeScript = Array.from({ length: 9 }, () => new ApiError(503, 'down'));
    const result = await makeUploader(world, { concurrency: 1, signBatchSize: 1 }).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.sleeps.length).toBe(21);
  });

  it('waits for a session that another request is still creating (409 initiating)', async () => {
    const world = await createWorld({ size: 30 });
    world.initiateFailures = [new ApiError(409, 'still being set up', { reason: 'initiating' })];
    expect((await makeUploader(world).uploader.start()).state).toBe(UploadState.COMPLETED);
  });

  it('fails clearly (no retry storm) on a rule violation like too many active uploads', async () => {
    const world = await createWorld({ size: 30 });
    world.initiateFailures = [new ApiError(429, 'You already have 3 uploads in progress.', { reason: 'too_many_active_uploads' })];
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/3 uploads in progress/);
    expect(world.initiateCalls).toHaveLength(1);
  });

  it('surfaces quota errors from the server without retrying', async () => {
    const world = await createWorld({ size: 30 });
    world.initiateFailures = [new ApiError(413, 'This file would exceed your upload storage quota.', { reason: 'user_quota_exceeded' })];
    const result = await makeUploader(world).uploader.start();
    expect(result.error).toMatch(/storage quota/);
    expect(world.initiateCalls).toHaveLength(1);
  });

  it('stops with the server\'s message if the upload was terminated for a size violation', async () => {
    const world = await createWorld({ size: 30 });
    world.signFailures = [new ApiError(409, 'stopped: a part exceeded its allowed size', { reason: 'part_size_violation' })];
    const result = await makeUploader(world, { concurrency: 1 }).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/exceeded its allowed size/);
  });

  it('re-sends parts the server reports missing or damaged, then completes', async () => {
    const world = await createWorld({ size: 45 });
    const realComplete = world.api.complete;
    let first = true;
    world.api.complete = async (...args) => {
      if (first) {
        first = false; world.completeCalls++; world.stored.delete(2);
        throw new ApiError(409, 'Upload is incomplete', { reason: 'incomplete', missingParts: [2] });
      }
      return realComplete(...args);
    };
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(putsFor(world, 2)).toBe(2);
    for (const n of [1, 3, 4, 5]) expect(putsFor(world, n)).toBe(1);
  });

  it('waits and asks again while another request is finalizing (409 in_progress)', async () => {
    const world = await createWorld({ size: 30 });
    world.completeScript = [new ApiError(409, 'finalizing', { reason: 'in_progress' }), new ApiError(409, 'finalizing', { reason: 'in_progress' })];
    expect((await makeUploader(world).uploader.start()).state).toBe(UploadState.COMPLETED);
    expect(world.completeCalls).toBe(3);
    expect(world.sleeps).toEqual([100, 200]);
  });

  it('reports an error if the file on disk no longer matches the session', async () => {
    const world = await createWorld({ size: 45 });
    const result = await makeUploader(world, {}, makeFile(30)).uploader.start();
    expect(result.state).toBe(UploadState.ERROR);
    expect(result.error).toMatch(/changed on disk/);
  });
});

describe('pause, resume and cancel', () => {
  it('pause stops sending; resume continues without re-sending finished parts', async () => {
    const world = await createWorld({ size: 60, partSize: 10 });
    let release;
    const hold = new Promise((r) => { release = r; });
    world.gate = async (n, signal) => {
      if (n === 3) await new Promise((resolve) => { signal?.addEventListener('abort', resolve, { once: true }); hold.then(resolve); });
    };
    const { uploader } = makeUploader(world, { concurrency: 1 });
    const run = uploader.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(world.puts.map((p) => p.n)).toEqual([1, 2]);
    uploader.pause();
    expect(uploader.state).toBe(UploadState.PAUSED);
    await run;
    const sent = world.puts.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(world.puts).toHaveLength(sent);
    world.gate = null;
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(putsFor(world, 1)).toBe(1);
    expect(putsFor(world, 2)).toBe(1);
    release();
  });

  it('pause also interrupts a backoff wait during an outage', async () => {
    const world = await createWorld({ size: 30 });
    world.down = true;
    let reachedSleep;
    const sleeping = new Promise((r) => { reachedSleep = r; });
    world.sleep = (ms, signal) => new Promise((resolve) => { reachedSleep(); signal?.addEventListener('abort', resolve, { once: true }); });
    const { uploader } = makeUploader(world, { concurrency: 1 });
    const run = uploader.start();
    await sleeping;
    uploader.pause();
    await run;
    expect(uploader.state).toBe(UploadState.PAUSED);
  });

  it('cancel stops uploading and tells the server to discard the upload', async () => {
    const world = await createWorld({ size: 100, partSize: 10 });
    world.gate = (n, signal) => new Promise((resolve) => { setTimeout(resolve, 25); signal?.addEventListener('abort', resolve, { once: true }); });
    const { uploader } = makeUploader(world, { concurrency: 1 });
    const run = uploader.start();
    await new Promise((r) => setTimeout(r, 70)); // a few parts are done; most are not
    expect(world.puts.length).toBeGreaterThan(0);
    expect(world.puts.length).toBeLessThan(10);
    await uploader.cancel();
    expect(uploader.state).toBe(UploadState.CANCELLED);
    expect(world.abortCalls).toBe(1);
    await run;
    const count = world.puts.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(world.puts).toHaveLength(count);
    expect(world.completeCalls).toBe(0);
  });

  it('calling start() twice does not start two uploads', async () => {
    const world = await createWorld({ size: 45 });
    const { uploader } = makeUploader(world);
    const a = uploader.start();
    expect(uploader.start()).toBe(a);
    await a;
    expect(world.initiateCalls).toHaveLength(1);
    expect(world.puts).toHaveLength(5);
  });
});

describe('completed is not the same as intact: the uploader waits for the server\'s verification', () => {
  const pending = { status: 'completed', integrity: { state: 'pending' } };
  const verifying = { status: 'completed', integrity: { state: 'verifying' } };
  const verified = { status: 'completed', integrity: { state: 'verified', method: 'read-back' }, fileSha256: 'a'.repeat(64) };

  it('after the last part it enters VERIFYING, polls, and only then reports COMPLETED', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = [pending, verifying, verified];
    const { uploader, states } = makeUploader(world);
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(states).toEqual([UploadState.PREPARING, UploadState.UPLOADING, UploadState.COMPLETING, UploadState.VERIFYING, UploadState.COMPLETED]);
    expect(world.getCalls).toBe(3);
    expect(result.upload.integrity.state).toBe('verified');
    expect(result.upload.fileSha256).toBe('a'.repeat(64));
    expect(world.sleeps).toEqual([100, 150, 225]); // gentle, growing poll interval
  });

  it('is never COMPLETED while the verdict is still pending', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = [pending, pending];
    const { uploader, snapshots } = makeUploader(world);
    await uploader.start();
    const completedSnapshots = snapshots.filter((s) => s.state === UploadState.COMPLETED);
    expect(completedSnapshots.length).toBeGreaterThan(0);
    expect(completedSnapshots.every((s) => s.upload.integrity.state === 'verified')).toBe(true);
  });

  it('a FAILED verification is an error (the stored copy was discarded); Resume then uploads the file again from scratch', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = [pending, { status: 'expired', integrity: { state: 'failed' } }];
    const { uploader } = makeUploader(world);
    const failed = await uploader.start();
    expect(failed.state).toBe(UploadState.ERROR);
    expect(failed.error).toMatch(/did not match your file, so it was discarded/);

    // the server threw the old copy away: a new session starts with nothing stored
    world.stored.clear(); world.hashes.clear(); world.status = 'uploading'; world.puts.length = 0; world.completeIntegrity = undefined;
    const second = await uploader.start();
    expect(second.state).toBe(UploadState.COMPLETED);
    expect(world.puts.map((p) => p.n).sort()).toEqual([1, 2, 3]); // every part sent again
  });

  it('retries the status check through network trouble instead of failing', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.getFailures = [new ApiError(0, 'offline'), new ApiError(503, 'down')];
    world.verifyScript = [verified];
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.getCalls).toBe(3);
  });

  it('stops waiting after verifyTimeoutMs, and says verification is still running (it is NOT claimed verified)', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = Array.from({ length: 50 }, () => pending);
    const { uploader } = makeUploader(world, { verifyTimeoutMs: 1000 });
    const result = await uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(result.upload.integrity.state).toBe('pending');
    expect(result.notice).toMatch(/still running on the server/);
  });

  it('a file that was already uploaded but is not verified yet also waits for the verdict', async () => {
    const world = await createWorld({ size: 30, status: 'completed' });
    world.initiateIntegrity = 'pending';
    world.verifyScript = [pending, verified];
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.puts).toHaveLength(0);
    expect(world.getCalls).toBe(2);
  });

  it('servers that report no integrity block (older versions) are treated as done immediately', async () => {
    const world = await createWorld({ size: 30 });
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(world.getCalls).toBe(0);
  });

  it('a legacy "unverifiable" upload is accepted but not presented as verified', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = [{ status: 'completed', integrity: { state: 'unverifiable' } }];
    const result = await makeUploader(world).uploader.start();
    expect(result.state).toBe(UploadState.COMPLETED);
    expect(result.upload.integrity.state).toBe('unverifiable');
  });

  it('pause is ignored while verifying (the file is already uploaded), and a stop request still ends the wait', async () => {
    const world = await createWorld({ size: 30 });
    world.completeIntegrity = 'pending';
    world.verifyScript = Array.from({ length: 5 }, () => pending);
    let reachedSleep;
    const inSleep = new Promise((r) => { reachedSleep = r; });
    let polls = 0;
    world.sleep = (ms, signal) => new Promise((resolve) => { if (++polls === 2) reachedSleep(); signal?.addEventListener('abort', resolve, { once: true }); if (polls < 2) resolve(); });
    const { uploader } = makeUploader(world);
    const run = uploader.start();
    await inSleep;
    expect(uploader.state).toBe(UploadState.VERIFYING);
    uploader.pause();
    expect(uploader.state).toBe(UploadState.VERIFYING);
    await uploader.cancel();
    await run;
    expect(uploader.state).toBe(UploadState.CANCELLED);
  });
});

describe('fingerprint (content-based identity)', () => {
  const file = (bytes, name = 'a.mp4', lastModified = 1) => new File([bytes], name, { lastModified });
  afterEach(() => vi.unstubAllGlobals());

  it('is a stable 64-char hex string', async () => {
    const f = await computeFingerprint(file(bytesOf(100)));
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeFingerprint(file(bytesOf(100)))).toBe(f);
  });

  it('is the same for the same CONTENT even if renamed or re-saved (resume still finds its upload)', async () => {
    expect(await computeFingerprint(file(bytesOf(100), 'a.mp4', 1))).toBe(await computeFingerprint(file(bytesOf(100), 'renamed.mp4', 999)));
  });

  it('differs for different content, even with identical name, size and modified time', async () => {
    const a = bytesOf(100, 1);
    const b = bytesOf(100, 2);
    expect(await computeFingerprint(file(a, 'same.mp4', 5))).not.toBe(await computeFingerprint(file(b, 'same.mp4', 5)));
  });

  it('differs when only the size differs', async () => {
    expect(await computeFingerprint(file(new Uint8Array(100)))).not.toBe(await computeFingerprint(file(new Uint8Array(101))));
  });

  it('samples the head, tail and 32 middle windows of a large file (reads 4 MiB, not the whole 5 GiB)', () => {
    const MiB = 1024 * 1024;
    const size = 5 * 1024 * MiB; // 5 GiB
    const plan = samplePlan(size);
    expect(plan).toHaveLength(34);
    expect(plan[0]).toEqual([0, MiB]);
    expect(plan[1]).toEqual([size - MiB, size]);
    const read = plan.reduce((s, [a, b]) => s + (b - a), 0);
    expect(read).toBe(4 * MiB);
    for (const [a, b] of plan.slice(2)) expect(a >= MiB && b <= size - MiB).toBe(true);
    for (let i = 3; i < plan.length; i++) expect(plan[i][0]).toBeGreaterThan(plan[i - 1][0]); // spread evenly, in order
  });

  it('changes when a SAMPLED byte of a large file changes (head, tail, middle window)', async () => {
    const MiB = 1024 * 1024;
    const base = new Uint8Array(6 * MiB);
    const fp = (mutate) => { const b = base.slice(); mutate(b); return computeFingerprint(file(b)); };
    const original = await fp(() => {});
    expect(await fp((b) => { b[10] = 1; })).not.toBe(original);
    expect(await fp((b) => { b[b.length - 5] = 1; })).not.toBe(original);
    const [from] = samplePlan(base.length)[5];
    expect(await fp((b) => { b[from + 100] = 1; })).not.toBe(original);
  });

  it('falls back to a pure-JS SHA-256 where crypto.subtle is unavailable (plain http), with identical output', async () => {
    const f = file(bytesOf(5000));
    const native = await computeFingerprint(f);
    vi.stubGlobal('crypto', {});
    expect(await computeFingerprint(f)).toBe(native);
  });
});

describe('sha256', () => {
  const enc = (s) => new TextEncoder().encode(s);
  it('matches the standard test vectors', () => {
    expect(sha256HexOfBytes(enc(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256HexOfBytes(enc('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256HexOfBytes(enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256HexOfBytes(new Uint8Array(1_000_000).fill(97))).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
  });
  it('the JS fallback agrees with the native implementation on varied lengths', async () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 65537]) {
      const bytes = bytesOf(len, len);
      expect(sha256HexOfBytes(bytes)).toBe(await sha256Hex(bytes));
    }
  });
  it('hashes Blobs', async () => {
    expect(await sha256Hex(new Blob([enc('abc')]))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
