'use strict';

const app = require('./app');
const config = require('./config/env');
const { pool } = require('./config/db');
const pendingUserRepository = require('./repositories/pendingUserRepository');
const { runMaintenance } = require('./services/uploadMaintenance');
const { assertIntegrityModeAllowed } = require('./services/integrityService');
const { assertStagingRoot } = require('./services/stagingService');

// Refuse to start in the strict integrity mode unless storage was verified (fail closed).
let server;
// The API only READS free space on the NVMe volume (pre-upload capacity check), so it may mount it read-only.
Promise.resolve(config.staging.enabled && assertStagingRoot({ writable: false })) // enabled is only ever false in NODE_ENV=test
  .then(() => assertIntegrityModeAllowed())
  .then((info) => {
    console.log(`Upload integrity mode: ${info.mode}`);
    startHousekeeping();
    server = app.listen(config.port, () => {
      console.log(`API listening on port ${config.port} (${config.nodeEnv})`);
    });
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });

// Housekeeping: expired registrations, and every upload sweep (stale reservations, stuck finalizations,
// byte audit, idle sessions, source deletions with retries).
const runHousekeeping = async () => {
  try {
    const removed = await pendingUserRepository.deleteExpired();
    if (removed > 0) console.log(`Removed ${removed} expired pending registration(s)`);
  } catch (err) {
    console.error('Pending-user cleanup failed:', err.message);
  }
  const report = await runMaintenance();
  const noteworthy = Object.entries(report).filter(([, v]) => v && typeof v === 'object' ? Object.values(v).some(Boolean) : v);
  if (noteworthy.length) console.log('Upload maintenance:', JSON.stringify(Object.fromEntries(noteworthy)));
};
let cleanupTimer;
const startHousekeeping = () => {
  cleanupTimer = setInterval(runHousekeeping, config.upload.sweepIntervalSeconds * 1000);
  cleanupTimer.unref();
  runHousekeeping(); // also once at startup, so a crash-restart immediately recovers stuck sessions
};

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  clearInterval(cleanupTimer);
  if (!server) process.exit(0);
  server.close(async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
