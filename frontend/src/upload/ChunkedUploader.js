import * as defaultApi from '../api/uploadApi.js';
import { ApiError } from '../api/httpClient.js';
import { computeFingerprint } from './fingerprint.js';
import { putPart as defaultPutPart } from './putPart.js';
import { sha256Hex } from './sha256.js';

export const UploadState = Object.freeze({
  IDLE: 'idle',
  PREPARING: 'preparing', // asking the server for a session / the resume checkpoint
  UPLOADING: 'uploading',
  PAUSED: 'paused',
  COMPLETING: 'completing', // all parts sent; server verifies and assembles the file
  VERIFYING: 'verifying', // assembled; the server is reading the stored file back to prove it is intact
  COMPLETED: 'completed',
  ERROR: 'error', // gave up after retries; call start() to resume from the checkpoint
  CANCELLED: 'cancelled',
});

const ACTIVE = new Set([UploadState.PREPARING, UploadState.UPLOADING, UploadState.COMPLETING, UploadState.VERIFYING]);

// A completed upload is only trustworthy once the server proved its bytes. Servers that predate verification send no
// `integrity` block, which is treated as "nothing to wait for".
const needsVerification = (upload) => ['pending', 'verifying'].includes(upload?.integrity?.state);

export class UploadFailedError extends Error {
  constructor(message, { fatal = false, cause } = {}) {
    super(message);
    this.name = 'UploadFailedError';
    this.fatal = fatal;
    this.cause = cause;
  }
}

/** Thrown internally to unwind a run that was paused/cancelled. Never shown to the user. */
class StopSignal extends Error {
  constructor() {
    super('stopped');
    this.name = 'StopSignal';
  }
}

/** Sleeps, but wakes early when the browser reports it is back online (or when the run is stopped). */
export function wakeableSleep(ms, signal) {
  return new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('online', done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    if (typeof window !== 'undefined') window.addEventListener('online', done, { once: true });
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Can this browser reach the storage host AT ALL? A no-cors request resolves (opaque) whenever the host
 * answers, even if CORS would block a real request, and rejects only when the host is unreachable.
 * So: resolves = "host is up, the request itself is being blocked"; rejects = "no internet / DNS / blocked".
 */
async function defaultProbeStorage(origin) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    await fetch(origin, { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const BLOCKED_MESSAGE =
  'Your browser can reach cloud storage, but it is refusing to send the video there. This is almost always a missing ' +
  'or wrong CORS rule on the bucket (it must allow PUT from this site\'s origin, e.g. http://localhost:5173). ' +
  'Fix the bucket CORS settings (run "npm run check:storage" in the backend to verify them), then press Resume.';

/** While the browser reports "offline", wait for the `online` event instead of burning retry attempts. */
function defaultWaitForOnline(signal) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { window.removeEventListener('online', done); resolve(); };
    window.addEventListener('online', done, { once: true });
    signal?.addEventListener('abort', done, { once: true });
  });
}

const isTransientStatus = (status) => status === undefined || status === 0 || status === 408 || status === 429 || status >= 500;

/**
 * Resumable, chunked upload of one File straight to cloud storage.
 *
 *  - The server decides the part size. Parts are sent in parallel (default 3) with presigned URLs.
 *  - The CHECKPOINT lives on the server: it asks cloud storage which parts it really holds. After a crash,
 *    reload, or "Resume" click, start() fetches that list and uploads ONLY the missing parts.
 *  - Every network step is retried with exponential backoff + jitter; offline periods are waited out.
 *  - Re-sending a part is harmless (same bytes overwrite the same part), so retries are always safe.
 *  - Before assembling, the server re-verifies every part; parts it reports missing/damaged are re-sent.
 */
export class ChunkedUploader {
  constructor(file, options = {}) {
    this.file = file;
    this.api = options.api ?? defaultApi;
    this.putPart = options.putPart ?? defaultPutPart;
    this.concurrency = options.concurrency ?? 3;
    // maxAttempts only limits non-network problems (e.g. repeated 403 from storage). A lost connection is
    // never "given up on" by counting attempts: it is waited out (see _backOffAfterFailure).
    this.maxAttempts = options.maxAttempts ?? 6;
    this.firstContactAttempts = options.firstContactAttempts ?? 4; // tries before blaming the setup, not the network
    this.giveUpAfterMs = options.giveUpAfterMs ?? 6 * 60 * 60 * 1000; // continuous outage with zero progress
    this.verifyPollMs = options.verifyPollMs ?? 2000;
    this.maxVerifyPollMs = options.maxVerifyPollMs ?? 10000;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 30 * 60 * 1000; // after this, stop waiting (it keeps verifying server-side)
    this.baseDelayMs = options.baseDelayMs ?? 1000;
    this.maxDelayMs = options.maxDelayMs ?? 15000;
    this.signBatchSize = options.signBatchSize ?? 6;
    this.sleep = options.sleep ?? wakeableSleep;
    this.probeStorage = options.probeStorage ?? defaultProbeStorage;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.waitForOnline = options.waitForOnline ?? defaultWaitForOnline;
    this.fingerprintFn = options.computeFingerprint ?? computeFingerprint;
    this.sha256 = options.sha256 ?? sha256Hex;
    this.onChange = options.onChange ?? (() => {});

    this.state = UploadState.IDLE;
    this.error = null;
    this.notice = '';
    this.session = null;
    this.result = null;
    this.resumedBytes = 0;
    this.reconnecting = false; // true while waiting out a lost connection
    this.retries = 0;
    this.proved = false; // a part has been stored in THIS run: the browser -> storage path works
    this.apiProved = false; // the API answered in THIS run
    this.failingSince = null; // start of the current failure streak with no success in between

    this.completedParts = new Set();
    this.inflight = new Map(); // partNumber -> bytes sent so far in the current attempt
    this.urls = new Map(); // partNumber -> { url, expiresAt }
    this.signing = new Map(); // partNumber -> in-flight sign request
    this.hashes = new Map(); // partNumber -> sha256 of that part of THIS file (cached for the run)
    this.controller = null;
    this.runId = 0;
    this.promise = null;
  }

  // ---------------------------------------------------------------- public API

  /** Starts, or resumes from the server-side checkpoint. Resolves (never rejects) when the run ends. */
  start() {
    if (ACTIVE.has(this.state)) return this.promise;
    if (this.state === UploadState.COMPLETED) return Promise.resolve(this.snapshot());

    const runId = ++this.runId;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.error = null;
    this.notice = '';
    this.urls.clear();
    this.signing.clear();
    this.hashes.clear(); // the file may have changed on disk since the last run
    this.inflight.clear();
    this.reconnecting = false;
    this.proved = false;
    this.apiProved = false;
    this.failingSince = null;
    this._setState(UploadState.PREPARING);

    this.promise = this._run(signal).then(
      () => this.snapshot(),
      (err) => {
        if (runId !== this.runId) return this.snapshot(); // superseded by pause/cancel/new run
        if (err instanceof StopSignal || err?.name === 'AbortError') return this.snapshot();
        this.error = err?.message || 'Upload failed';
        this.notice = '';
        this._setState(UploadState.ERROR);
        return this.snapshot();
      }
    );
    return this.promise;
  }

  /** Stops sending. Parts already stored stay stored; start() later continues from them. */
  pause() {
    if (this.state !== UploadState.PREPARING && this.state !== UploadState.UPLOADING) return;
    this.runId += 1;
    this.controller.abort();
    this.inflight.clear();
    this.notice = '';
    this._setState(UploadState.PAUSED);
  }

  /** Stops and tells the server to discard the upload (frees the stored parts). */
  async cancel() {
    if (this.state === UploadState.COMPLETED || this.state === UploadState.CANCELLED) return;
    this.runId += 1;
    this.controller?.abort();
    this.inflight.clear();
    this.notice = '';
    const session = this.session;
    this._setState(UploadState.CANCELLED);
    if (session) {
      try {
        await this.api.abort(session.id);
      } catch {
        // Best effort: the server also expires abandoned sessions on its own.
      }
    }
  }

  snapshot() {
    const totalBytes = this.file.size;
    const uploadedBytes = this._uploadedBytes();
    return {
      state: this.state,
      uploadedBytes,
      totalBytes,
      percent: totalBytes ? Math.min(100, Math.floor((uploadedBytes / totalBytes) * 100)) : 0,
      completedParts: this.completedParts.size,
      totalParts: this.session?.totalParts ?? 0,
      resumedBytes: this.resumedBytes,
      notice: this.notice,
      reconnecting: this.reconnecting,
      retries: this.retries,
      error: this.error,
      upload: this.result,
    };
  }

  // ---------------------------------------------------------------- run

  async _run(signal) {
    const fingerprint = await this.fingerprintFn(this.file);
    this._throwIfStopped(signal);

    const { upload } = await this._withRetry(
      () => this.api.initiate({
        filename: this.file.name,
        size: this.file.size,
        contentType: this.file.type || '',
        fingerprint,
      }, signal),
      signal
    );
    this._throwIfStopped(signal);
    this.session = upload;

    if (upload.status === 'completed') {
      this.completedParts = new Set(this._allParts());
      this.result = needsVerification(upload) ? await this._awaitIntegrity(upload, signal) : upload;
      this._finishCompleted();
      return;
    }

    // The checkpoint: the parts the server says are stored... but only trusted once they are proven to be
    // THIS file's bytes (a different video must never inherit someone else's parts).
    this.completedParts = new Set(upload.completedParts ?? []);
    await this._verifyCheckpoint(upload.partHashes ?? {}, signal);
    this.resumedBytes = this._completedBytes();
    this._setState(UploadState.UPLOADING);

    for (let round = 0; round < 3; round++) {
      const pending = this._pendingParts();
      if (pending.length) await this._uploadParts(pending, signal);

      this._setState(UploadState.COMPLETING);
      const outcome = await this._complete(signal);
      if (outcome.done) {
        this.completedParts = new Set(this._allParts());
        // Assembled is not the same as intact: wait until the server has proven the stored bytes.
        this.result = needsVerification(outcome.upload) ? await this._awaitIntegrity(outcome.upload, signal) : outcome.upload;
        this._finishCompleted();
        return;
      }
      // The server found parts missing or damaged: forget them and send them again.
      for (const n of outcome.missingParts) {
        this.completedParts.delete(n);
        this.urls.delete(n);
      }
      this._setState(UploadState.UPLOADING);
    }
    throw new UploadFailedError('The upload could not be finalized. Please try again.');
  }

  /**
   * Re-hashes every part the server claims is already stored and compares it with the SHA-256 recorded when
   * that part was sent. Matching parts are skipped; anything else (changed file, different video, no record)
   * is sent again, so the finished object always equals the file currently selected.
   */
  async _verifyCheckpoint(recorded, signal) {
    const stored = [...this.completedParts].sort((a, b) => a - b);
    if (stored.length === 0) return;
    let changed = 0;
    for (let i = 0; i < stored.length; i++) {
      this._throwIfStopped(signal);
      const n = stored[i];
      this.notice = `Verifying previous progress (${i + 1} of ${stored.length})…`;
      this._emit();
      const actual = await this._hashFor(n);
      this._throwIfStopped(signal);
      if (recorded[n] !== actual) {
        this.completedParts.delete(n);
        changed += 1;
      }
    }
    this.notice = changed ? `${changed} earlier part(s) did not match this file and will be sent again.` : '';
    this._emit();
  }

  async _hashFor(partNumber) {
    let hash = this.hashes.get(partNumber);
    if (!hash) {
      hash = await this.sha256(this._blobFor(partNumber));
      this.hashes.set(partNumber, hash);
    }
    return hash;
  }

  async _uploadParts(pending, signal) {
    const queue = [...pending];
    const inner = new AbortController(); // lets one fatal failure stop its sibling workers
    const forward = () => inner.abort();
    signal.addEventListener('abort', forward, { once: true });
    let firstError = null;

    const worker = async () => {
      while (!inner.signal.aborted) {
        const partNumber = queue.shift();
        if (partNumber === undefined) return;
        try {
          await this._uploadPart(partNumber, inner.signal);
        } catch (err) {
          firstError ??= err;
          inner.abort();
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));
    signal.removeEventListener('abort', forward);
    if (signal.aborted) throw new StopSignal();
    if (firstError) throw firstError;
  }

  async _uploadPart(partNumber, signal) {
    const blob = this._blobFor(partNumber);
    let attempt = 0;
    let forbidden = 0;

    for (;;) {
      attempt += 1;
      this._throwIfStopped(signal);
      await this.waitForOnline(signal);
      this._throwIfStopped(signal);

      const url = await this._urlFor(partNumber, signal);
      this.inflight.set(partNumber, 0);
      try {
        await this.putPart(url, blob, {
          signal,
          onProgress: (loaded) => {
            this.inflight.set(partNumber, Math.min(loaded, blob.size));
            if (loaded > 0) this._markAlive();
            this._emit();
          },
        });
        this.inflight.delete(partNumber);
        this.completedParts.add(partNumber);
        this.proved = true;
        this._markAlive();
        this._emit();
        return;
      } catch (err) {
        this.inflight.delete(partNumber);
        if (signal.aborted || err?.name === 'AbortError') throw new StopSignal();
        const status = err?.status;

        if (status === 403) {
          // Usually an expired presigned URL: fetch a fresh one and retry at once. Only a PERSISTENT 403 is
          // a real problem (wrong token permissions / clock), so that one is bounded.
          this.urls.delete(partNumber);
          forbidden += 1;
          if (forbidden >= this.maxAttempts) {
            throw new UploadFailedError(
              `Storage refused part ${partNumber} (HTTP 403) even with fresh upload URLs. Check that the R2 API token has Object Read & Write on this bucket.`,
              { fatal: true, cause: err }
            );
          }
          continue;
        }
        if (!isTransientStatus(status)) {
          throw new UploadFailedError(
            `Storage rejected part ${partNumber} (HTTP ${status}). Please start the upload again.`,
            { fatal: true, cause: err }
          );
        }
        // Network error, stall, timeout, 408/429/5xx: wait it out. Never gives up by counting attempts.
        await this._backOffAfterFailure({ attempt, kind: 'storage', label: `part ${partNumber}`, signal, err, url });
      }
    }
  }

  /**
   * The ONE place a lost connection is handled. Instead of giving up after N tries it waits (exponential
   * backoff capped at maxDelayMs, woken early by the browser's `online` event) and tries again, for as long as
   * it takes. Only two things end the wait:
   *   - a SETUP problem: nothing has ever worked in this run, the storage host is reachable, yet the browser
   *     cannot send (the signature of a missing CORS rule). Retrying can never fix that, so say so.
   *   - an outage with zero progress lasting giveUpAfterMs (hours). Progress stays saved; the user can Resume.
   */
  async _backOffAfterFailure({ attempt, kind, label, signal, err, url }) {
    const now = this.now();
    this.failingSince ??= now;
    if (now - this.failingSince > this.giveUpAfterMs) {
      throw new UploadFailedError(
        'Still no connection after several hours. Your progress is saved: press Resume when you are back online.',
        { cause: err }
      );
    }

    if (kind === 'api' && !this.apiProved && attempt >= this.firstContactAttempts) {
      throw new UploadFailedError(
        'Could not reach the server. Make sure the API is running and your connection is up, then try again.',
        { fatal: true, cause: err }
      );
    }

    let hint = '';
    const requestNeverStarted = err?.status === undefined && !(err?.sentBytes > 0) && err?.kind !== 'stalled';
    if (kind === 'storage' && !this.proved && attempt >= this.firstContactAttempts && requestNeverStarted) {
      const reachable = await this._storageReachable(url);
      this._throwIfStopped(signal);
      if (reachable) throw new UploadFailedError(BLOCKED_MESSAGE, { fatal: true, cause: err });
      hint = " Can't reach cloud storage at all; check your internet connection.";
    }

    const delay = this._backoff(attempt);
    this.retries += 1;
    this.reconnecting = true;
    this.notice = `Connection lost (${label}). Retrying in ${Math.ceil(delay / 1000)}s. Your progress is saved.${hint}`;
    this._emit();
    await this.sleep(delay, signal);
    this._throwIfStopped(signal);
  }

  async _storageReachable(url) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    try {
      return await this.probeStorage(new URL(url).origin);
    } catch {
      return false;
    }
  }

  /** Something worked: the failure streak is over. */
  _markAlive() {
    this.failingSince = null;
    if (this.reconnecting) {
      this.reconnecting = false;
      this.notice = '';
    }
  }

  /** Presigned URLs are requested in small batches; one request serves several workers. */
  async _urlFor(partNumber, signal) {
    const fresh = (n) => {
      const entry = this.urls.get(n);
      return entry && entry.expiresAt - this.now() > 60000 ? entry.url : null;
    };
    let url = fresh(partNumber);
    if (url) return url;

    let pending = this.signing.get(partNumber);
    if (!pending) {
      const batch = [partNumber];
      for (const n of this._pendingParts()) {
        if (batch.length >= this.signBatchSize) break;
        if (n !== partNumber && !fresh(n) && !this.signing.has(n) && !this.completedParts.has(n)) batch.push(n);
      }
      pending = Promise.all(batch.map(async (n) => ({ partNumber: n, sha256: await this._hashFor(n) })))
        .then((parts) => this._withRetry(() => this.api.signParts(this.session.id, parts, signal), signal))
        .then(({ parts, expiresAt }) => {
          for (const p of parts) this.urls.set(p.partNumber, { url: p.url, expiresAt: Date.parse(expiresAt) });
        })
        .finally(() => { for (const n of batch) this.signing.delete(n); });
      for (const n of batch) this.signing.set(n, pending);
    }
    await pending;
    // A URL that was JUST issued is used as-is; the 60 s safety margin only applies when reusing a cached one.
    const issued = this.urls.get(partNumber);
    if (!issued) throw new UploadFailedError('The server did not return an upload URL.', { fatal: true });
    return issued.url;
  }

  async _complete(signal) {
    for (let i = 1; i <= this.maxAttempts; i++) {
      try {
        const upload = await this._withRetry(() => this.api.complete(this.session.id, signal), signal);
        return { done: true, upload };
      } catch (err) {
        const cause = err instanceof UploadFailedError ? err.cause : err;
        if (cause instanceof ApiError && cause.status === 409) {
          const reason = cause.data?.reason;
          if (reason === 'incomplete') return { done: false, missingParts: cause.data.missingParts ?? [] };
          if (reason === 'in_progress') {
            // Another request (e.g. a retry of ours) is finalizing; give it a moment, then ask again.
            await this.sleep(this._backoff(i), signal);
            this._throwIfStopped(signal);
            continue;
          }
        }
        throw err;
      }
    }
    throw new UploadFailedError('The server is taking too long to finalize the upload. Please try again.');
  }

  _finishCompleted() {
    if (!needsVerification(this.result)) this.notice = ''; // else keep the "still verifying" note
    this._setState(UploadState.COMPLETED);
  }

  /**
   * The server reads the assembled file back and compares every part with the hash recorded at upload time. This
   * waits for that verdict (polling with a gentle backoff; network trouble is waited out like everywhere else).
   *   verified / unverifiable -> done
   *   failed                  -> the stored copy did NOT match and was discarded; an error, and Resume uploads it again
   *   still running after verifyTimeoutMs -> stop waiting, but say so (the server keeps verifying)
   */
  async _awaitIntegrity(upload, signal) {
    this._setState(UploadState.VERIFYING);
    this.notice = 'Verifying that your file arrived intact…';
    this._emit();
    const startedAt = this.now();
    let delay = this.verifyPollMs;
    for (;;) {
      await this.sleep(delay, signal);
      this._throwIfStopped(signal);
      const fresh = await this._withRetry(() => this.api.getUpload(upload.id, signal), signal);
      const state = fresh.integrity?.state;
      if (state === 'failed' || fresh.status === 'expired') {
        throw new UploadFailedError(
          'The copy that arrived did not match your file, so it was discarded. Press Resume to upload it again.',
          { fatal: true }
        );
      }
      if (!needsVerification(fresh)) return fresh;
      if (this.now() - startedAt > this.verifyTimeoutMs) {
        this.notice = 'Your file is uploaded. Integrity verification is still running on the server.';
        return fresh;
      }
      delay = Math.min(this.maxVerifyPollMs, Math.ceil(delay * 1.5));
    }
  }

  /** Server calls (initiate / sign / complete): same patient policy, but fail fast if the API was never reachable. */
  async _withRetry(fn, signal) {
    for (let attempt = 1; ; attempt++) {
      this._throwIfStopped(signal);
      await this.waitForOnline(signal);
      this._throwIfStopped(signal);
      try {
        const result = await fn();
        this.apiProved = true;
        this._markAlive();
        return result;
      } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') throw new StopSignal();
        if (!(err instanceof ApiError)) throw err;
        // A 429 that carries a `reason` (e.g. too_many_active_uploads) is a rule, not throttling: don't retry it.
        const transient = err.status === 429
          ? !err.data?.reason
          : err.status === 409 ? err.data?.reason === 'initiating' : isTransientStatus(err.status);
        if (!transient) {
          throw err.status === 409
            ? new UploadFailedError(err.message, { cause: err })
            : new UploadFailedError(err.message, { fatal: true, cause: err });
        }
        await this._backOffAfterFailure({ attempt, kind: 'api', label: 'server', signal, err });
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  _backoff(attempt) {
    const exp = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    return Math.round(exp * (0.5 + 0.5 * this.random())); // jitter: 50%-100% of the exponential delay
  }

  _throwIfStopped(signal) {
    if (signal.aborted) throw new StopSignal();
  }

  _allParts() {
    return Array.from({ length: this.session.totalParts }, (_, i) => i + 1);
  }

  _pendingParts() {
    return this._allParts().filter((n) => !this.completedParts.has(n));
  }

  _partLength(n) {
    const { sizeBytes, partSizeBytes, totalParts } = this.session;
    return n < totalParts ? partSizeBytes : sizeBytes - partSizeBytes * (totalParts - 1);
  }

  _blobFor(n) {
    const { partSizeBytes } = this.session;
    const start = (n - 1) * partSizeBytes;
    const blob = this.file.slice(start, start + this._partLength(n));
    if (blob.size !== this._partLength(n)) {
      throw new UploadFailedError('The selected file changed on disk while uploading. Please select it again.', { fatal: true });
    }
    return blob;
  }

  _completedBytes() {
    let sum = 0;
    for (const n of this.completedParts) sum += this._partLength(n);
    return sum;
  }

  _uploadedBytes() {
    if (!this.session) return 0;
    let sum = this._completedBytes();
    for (const [n, loaded] of this.inflight) if (!this.completedParts.has(n)) sum += loaded;
    return Math.min(sum, this.file.size);
  }

  _setState(state) {
    this.state = state;
    this._emit();
  }

  _emit() {
    this.onChange(this.snapshot());
  }
}
