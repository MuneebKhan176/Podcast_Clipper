'use strict';

const uploadService = require('./uploadService');
const sourceRetentionService = require('./sourceRetentionService');
const integrityService = require('./integrityService');

/**
 * One background pass over everything that can get stuck or accumulate. Every step is independent: a failure
 * in one never prevents the others from running, and every step is safe to run concurrently / repeatedly.
 */
async function runMaintenance() {
  const steps = {
    staleInitiating: () => uploadService.reapStaleInitiating(),
    stuckCompleting: () => uploadService.recoverStuckCompleting(),
    byteAudit: () => uploadService.enforceByteLimits(),
    idleSessions: () => uploadService.expireStaleUploads(),
    integrity: () => integrityService.verifyCompletedUploads(),
    sourceDeletion: () => sourceRetentionService.deleteProcessedSources(),
  };
  const report = {};
  for (const [name, step] of Object.entries(steps)) {
    try {
      report[name] = await step();
    } catch (err) {
      console.error(`Maintenance step "${name}" failed:`, err.message);
      report[name] = { error: err.message };
    }
  }
  return report;
}

module.exports = { runMaintenance };
