'use strict';

// Entry point of the NVMe staging worker: `node src/worker.js` (npm run worker).
// It is a SEPARATE process from the HTTP API (src/server.js): neither imports the other, so either can restart alone
// and nothing here can be started by accident from an HTTP-server import. Run exactly one container for it
// (or more: jobs are claimed atomically, so a second worker is safe, just pointless with one NVMe volume).

const { pool } = require('./config/db');
const { StagingWorker } = require('./services/stagingWorker');

const worker = new StagingWorker();
let stopping = false;

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received: finishing up (in-flight downloads are handed back to the queue)`);
  setTimeout(() => process.exit(1), 25000).unref(); // docker's default stop timeout is 10s: raise stop_grace_period to 30s
  await worker.stop();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

worker.start()
  .then(async () => { await pool.end().catch(() => {}); process.exit(0); })
  .catch(async (err) => {
    // Typically a bad/missing NVMe mount: fail loudly and let the restart policy retry.
    console.error(`Staging worker cannot start: ${err.message}`);
    await pool.end().catch(() => {});
    process.exit(1);
  });
