'use strict';

const path = require('path');
const config = require('../config/env');

// The only place an upload id becomes a filesystem path. A strict UUID check plus a containment check means no id
// (however it was obtained) can point outside AUDIO_STAGING_ROOT.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FINAL_NAME = 'source.mp4';
const PART_NAME = 'source.mp4.part';

function stagingRoot() {
  if (!config.staging.root) throw new Error('NVMe staging is not configured (AUDIO_STAGING_ROOT)');
  return config.staging.root;
}

function assertInside(root, candidate) {
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RangeError('Resolved staging path escapes the staging root');
  }
  return candidate;
}

/** <root>/<uploadId>. Throws RangeError for anything that is not a canonical UUID. */
function uploadDir(uploadId, root = stagingRoot()) {
  if (typeof uploadId !== 'string' || !UUID_RE.test(uploadId)) throw new RangeError('Invalid upload id for a staging path');
  return assertInside(root, path.join(root, uploadId.toLowerCase()));
}

const partPath = (uploadId, root) => path.join(uploadDir(uploadId, root), PART_NAME);
const finalPath = (uploadId, root) => path.join(uploadDir(uploadId, root), FINAL_NAME);

/** What the database stores: relative to the root, so the root can move without rewriting rows. */
const relativeFinalPath = (uploadId) => `${uploadId.toLowerCase()}/${FINAL_NAME}`;

/** Resolves a stored relative path back to an absolute one, refusing anything outside the root. */
function resolveStored(relative, root = stagingRoot()) {
  if (typeof relative !== 'string' || !relative) throw new RangeError('Empty staging path');
  return assertInside(root, path.resolve(root, relative));
}

module.exports = { UUID_RE, FINAL_NAME, PART_NAME, uploadDir, partPath, finalPath, relativeFinalPath, resolveStored };
