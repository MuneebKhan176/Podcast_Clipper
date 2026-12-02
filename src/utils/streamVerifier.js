'use strict';

const crypto = require('crypto');
const { Transform } = require('stream');

class StreamVerificationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'StreamVerificationError';
    this.code = code;
  }
}

/**
 * A pass-through Transform that never buffers: every chunk is forwarded as-is while it is hashed and counted, so
 * memory use stays at one chunk regardless of file size (R2 read stream -> this -> NVMe write stream).
 *
 *  - whole-file SHA-256 and byte count
 *  - optional per-part SHA-256 (partSizeBytes), so a file whose parts were proven by storage can be verified even
 *    when no whole-file hash was ever recorded
 *  - fails the stream the moment more than `expectedBytes` arrive (a response larger than expected)
 */
class StreamVerifier extends Transform {
  constructor({ expectedBytes, partSizeBytes } = {}) {
    super();
    this.expectedBytes = expectedBytes;
    this.partSizeBytes = partSizeBytes;
    this.received = 0;
    this.whole = crypto.createHash('sha256');
    this.partHashes = []; // hex per completed part, in order
    this.part = partSizeBytes ? crypto.createHash('sha256') : null;
    this.partFill = 0;
  }

  _transform(chunk, _enc, cb) {
    if (this.expectedBytes !== undefined && this.received + chunk.length > this.expectedBytes) {
      return cb(new StreamVerificationError(`received more than the expected ${this.expectedBytes} bytes`, 'OVERSIZE'));
    }
    this.received += chunk.length;
    this.whole.update(chunk);
    if (this.part) this._feedParts(chunk);
    cb(null, chunk);
  }

  _feedParts(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const room = this.partSizeBytes - this.partFill;
      const take = Math.min(room, chunk.length - offset);
      this.part.update(chunk.subarray(offset, offset + take));
      this.partFill += take;
      offset += take;
      if (this.partFill === this.partSizeBytes) this._closePart();
    }
  }

  _closePart() {
    this.partHashes.push(this.part.digest('hex'));
    this.part = crypto.createHash('sha256');
    this.partFill = 0;
  }

  /** Call once the stream has ended. */
  result() {
    if (this.partSizeBytes && this.partFill > 0) this._closePart(); // the short last part
    return { bytes: this.received, sha256: this.whole.digest('hex'), partHashes: this.partHashes };
  }
}

module.exports = { StreamVerifier, StreamVerificationError };
