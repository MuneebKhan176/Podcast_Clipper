'use strict';

// Installs the bucket lifecycle SAFETY NET:
//   1. abort multipart uploads that were never finished (frees their stored parts)
//   2. expire anything still under uploads/ after SOURCE_SAFETY_EXPIRY_DAYS (sources that were never cleaned up)
// It NEVER touches outputs/, and the day count must exceed your longest processing job, because this net does
// not know whether a job is still running. The primary cleanup is the database-driven deletion sweep.
//
//     npm run storage:lifecycle
const config = require('../src/config/env');
const storage = require('../src/services/storageService');
const { buildLifecycleRules } = require('../src/utils/storageLayout');

async function applyLifecycle() {
  const rules = buildLifecycleRules({
    abortIncompleteDays: config.retention.abortIncompleteDays,
    sourceExpiryDays: config.retention.safetyExpiryDays,
  });
  await storage.putLifecycleRules(rules);
  return rules;
}

module.exports = { applyLifecycle };

if (require.main === module) {
  applyLifecycle()
    .then((rules) => {
      console.log('Lifecycle rules installed:\n' + JSON.stringify(rules, null, 2));
      console.log(`\nSources still under uploads/ are deleted after ${config.retention.safetyExpiryDays} days. Make sure that is longer than your longest processing job.`);
    })
    .catch((err) => {
      console.error('Could not install lifecycle rules:', err.message);
      console.error('This needs an R2 API token that is allowed to edit bucket settings (Admin Read & Write), or set the rules in the dashboard: R2 > bucket > Settings > Object lifecycle rules.');
      process.exit(1);
    });
}
