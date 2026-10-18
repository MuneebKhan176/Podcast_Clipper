import { sha256Hex } from './sha256.js';

// A file's identity for resuming, based on its CONTENT (not its name or modified time):
// SHA-256 over the size plus the first and last 1 MiB plus 32 evenly spaced 64 KiB windows through the middle
// (the whole file when it is 4 MiB or smaller). That reads 4 MiB, so it is instant even for a 5 GB video,
// and two different videos essentially never share it. Renaming or re-saving the same video keeps the same
// identity, so a resume still finds its upload.
//
// A sample cannot see an edit confined to the unsampled middle, so identity is only HALF of the protection:
// on resume, every already-uploaded part is re-hashed and compared with the SHA-256 the server recorded when
// that part was sent (see ChunkedUploader._verifyCheckpoint). A part that differs is simply sent again.

const MiB = 1024 * 1024;
const EDGE = 1 * MiB;
const WINDOW = 64 * 1024;
const WINDOWS = 32;

export function samplePlan(size) {
  if (size <= 4 * MiB) return [[0, size]];
  const plan = [[0, EDGE], [size - EDGE, size]];
  const span = size - 2 * EDGE;
  for (let i = 0; i < WINDOWS; i++) {
    const start = EDGE + Math.floor((span * (i + 0.5)) / WINDOWS) - WINDOW / 2;
    plan.push([start, start + WINDOW]);
  }
  return plan;
}

export async function computeFingerprint(file, { hash = sha256Hex } = {}) {
  const pieces = [new Blob([`v2|${file.size}|`]), ...samplePlan(file.size).map(([from, to]) => file.slice(from, to))];
  return hash(new Blob(pieces));
}
