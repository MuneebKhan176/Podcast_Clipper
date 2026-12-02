'use strict';

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Writable } = require('stream');

const config = require('../config/env');
const stagingRepository = require('../repositories/stagingRepository');
const uploadRepository = require('../repositories/uploadRepository');
const capacity = require('./stagingCapacityService');
const stagingService = require('./stagingService');
const realStorage = require('./storageService');
const paths = require('../utils/stagingPaths');
const { StreamVerifier } = require('../utils/streamVerifier');

// ---------------------------------------------------------------------------------------------
// The NVMe staging worker. PostgreSQL is the only coordinator (no broker):
//
//   claim (FOR UPDATE SKIP LOCKED + lease)  ->  CHECKING_SPACE
//   re-use an already-valid final file?     ->  COMPLETED (never downloads twice)
//   capacity check + reservation (locked)   ->  QUEUED          | REJECTED_INSUFFICIENT_SPACE (R2 source untouched)
//   R2 read stream -> hash/count -> NVMe    ->  DOWNLOADING     (bounded memory, backpressure via stream.pipeline)
//   size + SHA-256 (+ per-part) verified    ->  VERIFYING
//   atomic rename .part -> source.mp4       ->  COMPLETED
//
// Every state change is guarded by `lease_owner`, so a worker that lost its lease can never overwrite the new owner.
// ---------------------------------------------------------------------------------------------

class StagingError extends Error {
  constructor(code, message, { retryable = true, cancel = false } = {}) {
    super(message);
    this.name = 'StagingError';
    this.code = code;
    this.retryable = retryable;
    this.cancel = cancel; // the job is not wrong, it is simply no longer wanted (source gone / no longer verified)
  }
}
class LeaseLostError extends Error { constructor() { super('worker lease lost'); this.name = 'LeaseLostError'; } }
class ShutdownSignal extends Error { constructor() { super('worker shutting down'); this.name = 'ShutdownSignal'; } }

const devNull = () => new Writable({ write(_c, _e, cb) { cb(); } });

const hasFullManifest = (upload, manifest) => {
  for (let n = 1; n <= upload.totalParts; n++) if (!manifest[n]) return false;
  return true;
};

const backoffSeconds = (attempts) =>
  Math.min(config.staging.retryMaxBackoffSeconds, config.staging.retryBaseSeconds * 2 ** Math.max(0, attempts - 1));

/** Proves the bytes against everything we trust: size, whole-file SHA-256 (if recorded) and per-part hashes (if known). */
function assertVerified(result, expected) {
  if (result.bytes !== expected.sizeBytes) {
    throw new StagingError('SIZE_MISMATCH', `received ${result.bytes} bytes, expected ${expected.sizeBytes}`);
  }
  if (expected.sha256 && result.sha256 !== expected.sha256) {
    throw new StagingError('CHECKSUM_MISMATCH', 'SHA-256 of the staged bytes does not match the verified upload checksum');
  }
  if (expected.manifest) {
    for (let n = 1; n <= expected.totalParts; n++) {
      if (result.partHashes[n - 1] !== expected.manifest[n]) {
        throw new StagingError('CHECKSUM_MISMATCH', `staged bytes do not match the verified hash of part ${n}`);
      }
    }
  }
}

async function fsyncFile(file) {
  const fh = await fs.promises.open(file, 'r+');
  try { await fh.sync(); } finally { await fh.close(); }
}
async function fsyncDir(dir) {
  try {
    const fh = await fs.promises.open(dir, 'r');
    try { await fh.sync(); } finally { await fh.close(); }
  } catch { /* best effort: some filesystems cannot fsync a directory */ }
}

/** Streams an existing file through the verifier (bounded memory). */
async function hashFile(file, expected, signal) {
  const verifier = new StreamVerifier({ expectedBytes: expected.sizeBytes, partSizeBytes: expected.manifest ? expected.partSizeBytes : undefined });
  await pipeline(fs.createReadStream(file), verifier, devNull(), { signal });
  return verifier.result();
}

class StagingWorker {
  /**
   * @param {object} [opts]
   * @param {string} [opts.workerId]  unique per process (lease ownership)
   * @param {object} [opts.storage]   R2 access; defaults to the existing storageService (tests inject faults)
   */
  constructor({ workerId, storage = realStorage } = {}) {
    this.workerId = workerId || `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
    this.storage = storage;
    this.running = false;
    this.active = new Map(); // jobId -> { controller, promise }
    this.wake = null;
    this.lastMaintenance = 0;
  }

  log(msg, extra) { console.log(`[staging-worker ${this.workerId}] ${msg}`, extra ? JSON.stringify(extra) : ''); }
  logError(msg, extra) { console.error(`[staging-worker ${this.workerId}] ${msg}`, extra ? JSON.stringify(extra) : ''); }

  // ------------------------------------------------------------------ main loop

  async start() {
    await stagingService.assertStagingRoot({ writable: true });
    this.running = true;
    this.log(`started (concurrency ${config.staging.maxConcurrentJobs}, root ${config.staging.root})`);
    while (this.running) {
      try {
        await this.maintenanceIfDue();
        const claimed = await this.claimAvailable();
        if (this.active.size >= config.staging.maxConcurrentJobs || claimed === 0) {
          await Promise.race([this.interruptibleSleep(config.staging.pollIntervalSeconds * 1000), ...[...this.active.values()].map((a) => a.promise)]);
        }
      } catch (err) {
        this.logError('loop error', { message: err.message });
        await this.interruptibleSleep(config.staging.pollIntervalSeconds * 1000);
      }
    }
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
    this.log('stopped');
  }

  /** Graceful shutdown: stop claiming, abort in-flight downloads, hand their jobs back to the queue, wait for it. */
  async stop() {
    this.running = false;
    for (const { controller } of this.active.values()) controller.abort(new ShutdownSignal());
    this.wake?.();
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
  }

  interruptibleSleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      const self = this;
      function done() { clearTimeout(t); self.wake = null; resolve(); }
      this.wake = done;
    });
  }

  /** Claims as many due jobs as there is free concurrency and starts them. Returns how many were started. */
  async claimAvailable() {
    const free = config.staging.maxConcurrentJobs - this.active.size;
    if (free <= 0 || !this.running) return 0;
    const jobs = await stagingRepository.claimNext(this.workerId, config.staging.leaseSeconds, free);
    for (const job of jobs) this.launch(job);
    return jobs.length;
  }

  /** One deterministic pass for tests/CLI: maintenance, claim up to the free concurrency, wait until those jobs settle. */
  async tick() {
    await this.maintenance();
    this.running = true;
    const started = await this.claimAvailable();
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
    this.running = false;
    return started;
  }

  launch(job) {
    const controller = new AbortController();
    const promise = this.processJob(job, controller)
      .catch((err) => this.logError('unexpected error escaped processJob', { jobId: job.id, message: err.message }))
      .finally(() => this.active.delete(job.id));
    this.active.set(job.id, { controller, promise });
  }

  // ------------------------------------------------------------------ maintenance

  async maintenanceIfDue() {
    if (Date.now() - this.lastMaintenance < config.staging.maintenanceIntervalSeconds * 1000) return;
    await this.maintenance();
  }

  /**
   * 1. jobs whose worker died (expired lease) go back to the queue with their reservation released and temp file removed
   * 2. verified uploads without a job (legacy / missed) get one
   * 3. stale .part files and orphan directories are reconciled against the database
   */
  async maintenance() {
    this.lastMaintenance = Date.now();
    const report = { recovered: 0, failedPermanently: 0, enqueued: 0, partsRemoved: 0, orphanFinals: 0 };
    try {
      const recovered = await stagingRepository.recoverExpiredLeases(config.staging.maxAttempts);
      for (const job of recovered) {
        if (job.status === 'FAILED') report.failedPermanently++; else report.recovered++;
        await this.removePart(job.uploadId); // its worker is gone: the incomplete file is garbage
      }
    } catch (err) { this.logError('lease recovery failed', { message: err.message }); }
    if (config.staging.backfill) {
      try { report.enqueued = await stagingRepository.enqueueMissingVerified(); } catch (err) { this.logError('backfill failed', { message: err.message }); }
    }
    try { Object.assign(report, await this.reconcileFiles()); } catch (err) { this.logError('file reconcile failed', { message: err.message }); }
    if (Object.values(report).some(Boolean)) this.log('maintenance', report);
    return report;
  }

  /**
   * Reconciles the staging directory with the database. NEVER deletes a final file (completed or not): it only removes
   * `.part` files that nothing is writing to any more, and counts final files that have no completed job (orphans).
   */
  async reconcileFiles() {
    const result = { partsRemoved: 0, orphanFinals: 0 };
    const root = config.staging.root;
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory() && paths.UUID_RE.test(e.name)).map((e) => e.name);
    const jobs = await stagingRepository.findByIds(dirs);
    const idleMs = config.staging.leaseSeconds * 1000;
    for (const id of dirs) {
      const job = jobs.get(id);
      const part = paths.partPath(id);
      const final = paths.finalPath(id);
      try {
        const st = await fs.promises.stat(part).catch(() => null);
        if (st) {
          const live = job && ['DOWNLOADING', 'VERIFYING'].includes(job.status) && job.leaseExpiresAt && new Date(job.leaseExpiresAt) > new Date();
          if (!live && Date.now() - st.mtimeMs > idleMs) { await fs.promises.rm(part, { force: true }); result.partsRemoved++; }
        }
        if ((await fs.promises.stat(final).catch(() => null)) && (!job || job.status !== 'COMPLETED')) {
          if (!job) result.orphanFinals++; // kept: only an operator decides about a verified video
        }
      } catch (err) { this.logError('reconcile entry failed', { uploadId: id, message: err.message }); }
    }
    return result;
  }

  async removePart(uploadId) {
    try { await fs.promises.rm(paths.partPath(uploadId), { force: true }); } catch (err) { this.logError('could not remove part file', { uploadId, code: err.code }); }
  }

  // ------------------------------------------------------------------ one job

  async processJob(job, controller) {
    const { signal } = controller;
    const hb = setInterval(async () => {
      try {
        if (!(await stagingRepository.heartbeat(job.id, this.workerId, config.staging.leaseSeconds))) controller.abort(new LeaseLostError());
      } catch (err) { this.logError('heartbeat failed', { jobId: job.id, message: err.message }); }
    }, config.staging.heartbeatSeconds * 1000);
    hb.unref?.();
    try {
      await this.run(job, signal);
    } catch (err) {
      await this.handleFailure(job, err, signal);
    } finally {
      clearInterval(hb);
    }
  }

  async run(job, signal) {
    const check = () => { if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new ShutdownSignal(); };

    // ---- 1. is the R2 source still something we may stage?
    const upload = await uploadRepository.findById(job.uploadId);
    if (!upload || upload.status !== 'completed' || upload.sourceState === 'deleted') {
      throw new StagingError('SOURCE_UNAVAILABLE', 'the upload no longer exists or its R2 source was removed', { retryable: false, cancel: true });
    }
    if (upload.integrityState !== 'verified') {
      throw new StagingError('SOURCE_NOT_VERIFIED', `the R2 object is not verified (state: ${upload.integrityState})`, { retryable: false, cancel: true });
    }

    // ---- 2. what do we trust? (never the R2 ETag)
    const manifest = await uploadRepository.getPartHashes(upload.id);
    const full = hasFullManifest(upload, manifest);
    const sha256 = job.expectedSha256 || upload.fileSha256 || null;
    if (!sha256 && !full) throw new StagingError('NO_TRUSTED_CHECKSUM', 'no verified SHA-256 or complete part manifest is recorded for this upload', { retryable: false });
    const expected = {
      sizeBytes: upload.sizeBytes, sha256, manifest: full ? manifest : null, totalParts: upload.totalParts, partSizeBytes: upload.partSizeBytes,
    };

    // ---- 3. directory (never a symlink), then re-use a valid final file instead of downloading again
    const dir = paths.uploadDir(job.uploadId);
    const final = paths.finalPath(job.uploadId);
    const part = paths.partPath(job.uploadId);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o750 });
    if ((await fs.promises.lstat(dir)).isSymbolicLink()) throw new StagingError('UNSAFE_PATH', 'staging directory is a symlink', { retryable: false });
    check();

    if (await fs.promises.stat(final).then((s) => s.isFile(), () => false)) {
      let reusable = null;
      try {
        const r = await hashFile(final, expected, signal);
        assertVerified(r, expected);
        reusable = r;
      } catch (err) {
        if (signal.aborted) throw err;
        this.log('existing final file failed verification; replacing it', { jobId: job.id, code: err.code });
        await fs.promises.rm(final, { force: true });
      }
      if (reusable) {
        const done = await stagingRepository.markCompleted(job.id, this.workerId, {
          finalPath: paths.relativeFinalPath(job.uploadId), stagedBytes: reusable.bytes, sha256: reusable.sha256 });
        if (!done) throw new LeaseLostError();
        this.log('existing verified file adopted (no download)', { jobId: job.id });
        return;
      }
    }
    await fs.promises.rm(part, { force: true }); // an incomplete file from an earlier attempt is never resumed
    check();

    // ---- 4. capacity: authoritative check + atomic reservation
    const reservation = await capacity.reserve(job, this.workerId);
    if (reservation.ok === 'lost') throw new LeaseLostError();
    if (!reservation.ok) {
      const i = reservation.info;
      const row = await stagingRepository.markRejectedSpace(job.id, this.workerId, {
        message: `not enough NVMe space: need ${i.requiredBytes} bytes, ${Math.max(0, i.usableBytes)} usable`,
        capacityInfo: i, retryInSeconds: config.staging.spaceRetrySeconds });
      if (!row) throw new LeaseLostError();
      this.log('rejected: insufficient NVMe space (R2 source kept)', { jobId: job.id, ...i });
      return;
    }
    check();

    // ---- 5. R2 -> NVMe, streaming
    if (!(await stagingRepository.markDownloading(job.id, this.workerId))) throw new LeaseLostError();
    const verifier = await this.download(job, expected, part, signal);
    check();

    // ---- 6. verify, then publish atomically
    if (!(await stagingRepository.markVerifying(job.id, this.workerId))) throw new LeaseLostError();
    const result = verifier.result();
    assertVerified(result, expected);
    await fsyncFile(part);
    const st = await fs.promises.stat(part);
    if (st.size !== expected.sizeBytes) throw new StagingError('SIZE_MISMATCH', `file on disk is ${st.size} bytes, expected ${expected.sizeBytes}`);
    await fs.promises.access(part, fs.constants.R_OK);
    check();
    // Last look at the lease before publishing: a worker that lost it must not rename over the new owner's work.
    if (!(await stagingRepository.heartbeat(job.id, this.workerId, config.staging.leaseSeconds))) throw new LeaseLostError();
    await fs.promises.rename(part, final);
    await fsyncDir(dir);
    await fs.promises.access(final, fs.constants.R_OK);

    const done = await stagingRepository.markCompleted(job.id, this.workerId, {
      finalPath: paths.relativeFinalPath(job.uploadId), stagedBytes: result.bytes, sha256: result.sha256 });
    // If this write failed (thrown above) or lost the race, the final file stays: the recovery path re-verifies and adopts it.
    if (!done) throw new LeaseLostError();
    this.log('staged', { jobId: job.id, bytes: result.bytes });
  }

  /** R2 read stream -> StreamVerifier (hash + count + oversize guard) -> NVMe write stream. Never buffers the file. */
  async download(job, expected, part, signal) {
    let body;
    try {
      ({ body } = await this.openR2(job, expected, signal));
    } catch (err) {
      if (err?.name === 'NoSuchKey' || err?.Code === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
        throw new StagingError('R2_OBJECT_MISSING', 'the verified object is missing from R2', { retryable: false });
      }
      throw err;
    }
    const verifier = new StreamVerifier({ expectedBytes: expected.sizeBytes, partSizeBytes: expected.manifest ? expected.partSizeBytes : undefined });
    const out = fs.createWriteStream(part, { flags: 'wx', mode: 0o640 });
    await pipeline(body, verifier, out, { signal });
    return verifier;
  }

  async openR2(job, expected, signal) {
    const res = await this.storage.getObjectStream(job.objectKey, { signal });
    if (res.contentLength !== null && res.contentLength !== expected.sizeBytes) {
      res.body.destroy?.();
      throw new StagingError('R2_SIZE_MISMATCH', `R2 reports ${res.contentLength} bytes, expected ${expected.sizeBytes}`, { retryable: false });
    }
    return res;
  }

  // ------------------------------------------------------------------ failure handling

  async handleFailure(job, rawErr, signal) {
    const err = signal.aborted && signal.reason instanceof Error ? signal.reason : rawErr;

    // The lease is gone: another worker owns the job and its files. Touch nothing.
    if (err instanceof LeaseLostError) { this.logError('lease lost; abandoning job', { jobId: job.id }); return; }

    await this.removePart(job.uploadId); // we hold the lease, so the incomplete file is ours to remove
    try {
      if (err instanceof ShutdownSignal) {
        await stagingRepository.releaseForShutdown(job.id, this.workerId);
        this.log('shutdown: job returned to the queue', { jobId: job.id });
      } else if (err.cancel) {
        await stagingRepository.markCancelled(job.id, this.workerId, { message: err.message, code: err.code });
      } else if (err.code === 'ENOSPC') {
        await stagingRepository.markRejectedSpace(job.id, this.workerId, {
          message: 'the NVMe volume ran out of space while staging', retryInSeconds: config.staging.spaceRetrySeconds,
          capacityInfo: { requiredBytes: job.expectedSizeBytes } });
      } else if (err instanceof StagingError && !err.retryable) {
        await stagingRepository.markFailed(job.id, this.workerId, { message: err.message, code: err.code });
      } else if (job.attempts >= config.staging.maxAttempts) {
        await stagingRepository.markFailed(job.id, this.workerId, { message: `retry limit reached: ${err.message}`, code: err.code || 'RETRIES_EXHAUSTED' });
      } else {
        await stagingRepository.scheduleRetry(job.id, this.workerId, {
          message: err.message, code: err.code || err.name || 'DOWNLOAD_ERROR', backoffSeconds: backoffSeconds(job.attempts) });
      }
      if (!(err instanceof ShutdownSignal)) this.logError('job did not complete', { jobId: job.id, code: err.code || err.name, message: err.message });
    } catch (dbErr) {
      // Could not even record the failure: the lease will expire and recovery re-queues the job. Never mark it completed.
      this.logError('could not record job failure (lease will expire and the job is recovered)', { jobId: job.id, message: dbErr.message });
    }
  }
}

module.exports = { StagingWorker, StagingError, LeaseLostError, ShutdownSignal, backoffSeconds, assertVerified };
