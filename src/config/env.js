'use strict';

require('dotenv').config({ quiet: true });

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function toInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer`);
  }
  return value;
}

function toBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Environment variable ${name} must be "true" or "false"`);
}

const nodeEnv = process.env.NODE_ENV || 'development';

// ---- Integrity (see README "Integrity"): how stored bytes are proven to match the part hashes the client recorded.
if (process.env.UPLOAD_SIGN_PART_CHECKSUM !== undefined) {
  throw new Error('UPLOAD_SIGN_PART_CHECKSUM was replaced by UPLOAD_INTEGRITY_MODE=read-back|storage-checksum');
}
const integrityMode = process.env.UPLOAD_INTEGRITY_MODE || 'read-back';
if (!['read-back', 'storage-checksum'].includes(integrityMode)) {
  throw new Error('UPLOAD_INTEGRITY_MODE must be "read-back" or "storage-checksum"');
}
const isProduction = nodeEnv === 'production';

const jwtSecret = required('JWT_SECRET');
const codeHmacSecret = required('CODE_HMAC_SECRET');
if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
if (codeHmacSecret.length < 32) throw new Error('CODE_HMAC_SECRET must be at least 32 characters');
if (jwtSecret === codeHmacSecret) {
  throw new Error('JWT_SECRET and CODE_HMAC_SECRET must be different values');
}

const emailMode = process.env.EMAIL_MODE || 'smtp'; // 'smtp' | 'test' (test discards mail)
if (!['smtp', 'test'].includes(emailMode)) throw new Error('EMAIL_MODE must be "smtp" or "test"');
if (emailMode === 'test' && isProduction) throw new Error('EMAIL_MODE=test is not allowed in production');

const cookieSecure = toBool('COOKIE_SECURE', isProduction);
const cookieSameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
if (!['lax', 'strict', 'none'].includes(cookieSameSite)) {
  throw new Error('COOKIE_SAMESITE must be lax, strict or none');
}
if (isProduction && !cookieSecure) throw new Error('COOKIE_SECURE must be true in production');
if (cookieSameSite === 'none' && !cookieSecure) {
  throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
}

// ---- Cloud storage (Cloudflare R2, S3-compatible API) ----
// TOKEN_VALUE (a Cloudflare API token) is NOT needed: uploads use the S3 API with ACCESS_KEY_ID / SECRET_ACCESS_KEY.
const MiB = 1024 * 1024;
const cloudAccountId = required('CLOUD_ACCOUNT_ID');
const partSizeBytes =
  nodeEnv === 'test' && process.env.UPLOAD_PART_SIZE_BYTES
    ? toInt('UPLOAD_PART_SIZE_BYTES', 16 * MiB) // tiny parts are only allowed in tests
    : toInt('UPLOAD_PART_SIZE_MB', 8) * MiB;
if (partSizeBytes < 5 * MiB && nodeEnv !== 'test') {
  throw new Error('UPLOAD_PART_SIZE_MB must be at least 5 (storage services reject smaller parts)');
}

// ---- NVMe staging (R2 -> local NVMe). The root must be the REAL host NVMe directory bind-mounted into the container;
// there is deliberately no default, so a missing mount can never silently fall back to container-local disk.
// Only NODE_ENV=test may leave it unset (staging is then switched off, so the pre-existing suites run unchanged).
const path = require('path');
const stagingRoot = process.env.AUDIO_STAGING_ROOT || undefined;
if (stagingRoot !== undefined && (!path.isAbsolute(stagingRoot) || stagingRoot.includes('\0'))) {
  throw new Error('AUDIO_STAGING_ROOT must be an absolute filesystem path');
}
if (stagingRoot === undefined && nodeEnv !== 'test') {
  throw new Error('Missing required environment variable: AUDIO_STAGING_ROOT (absolute path of the NVMe staging directory as seen INSIDE the container)');
}
const stagingLeaseSeconds = toInt('AUDIO_STAGING_LEASE_SECONDS', 60);
if (stagingLeaseSeconds < 3) throw new Error('AUDIO_STAGING_LEASE_SECONDS must be at least 3');
const stagingMaxConcurrent = toInt('AUDIO_STAGING_MAX_CONCURRENT_JOBS', 1);
if (stagingMaxConcurrent < 1) throw new Error('AUDIO_STAGING_MAX_CONCURRENT_JOBS must be at least 1');

// One value drives both the JWT lifetime and the cookie lifetime so they cannot drift apart.
const sessionSeconds = toInt('SESSION_HOURS', 24) * 3600;
const rateWindowMs = toInt('RATE_LIMIT_WINDOW_MINUTES', 15) * 60 * 1000;

module.exports = Object.freeze({
  nodeEnv,
  isProduction,
  port: toInt('PORT', 3000),
  trustProxy: toInt('TRUST_PROXY', 0), // number of reverse-proxy hops in front of the app
  appName: process.env.APP_NAME || 'Podcast Clipper',
  frontendOrigin: required('FRONTEND_ORIGIN').replace(/\/+$/, ''),
  db: {
    url: required('DATABASE_URL'),
    ssl: toBool('DATABASE_SSL', false),
    poolMax: toInt('DB_POOL_MAX', 10),
  },
  jwtSecret,
  codeHmacSecret,
  session: { seconds: sessionSeconds, ms: sessionSeconds * 1000 },
  cookie: {
    secure: cookieSecure,
    sameSite: cookieSameSite,
    domain: process.env.COOKIE_DOMAIN || undefined,
  },
  bcryptRounds: toInt('BCRYPT_ROUNDS', 12),
  verification: {
    expirySeconds: toInt('VERIFICATION_EXPIRY_SECONDS', 600), // 10 minutes
    maxAttempts: toInt('VERIFICATION_MAX_ATTEMPTS', 5),
    resendCooldownSeconds: toInt('RESEND_COOLDOWN_SECONDS', 60),
  },
  email: {
    mode: emailMode,
    user: emailMode === 'smtp' ? required('EMAIL_USER') : undefined,
    pass: emailMode === 'smtp' ? required('EMAIL_PASS') : undefined,
  },
  storage: {
    accountId: cloudAccountId,
    bucket: required('BUCKET_NAME'),
    publicUri: required('CLOUD_PUBLIC_URI').replace(/\/+$/, ''),
    accessKeyId: required('ACCESS_KEY_ID'),
    secretAccessKey: required('SECRET_ACCESS_KEY'),
    // CLOUD_ENDPOINT is optional (local MinIO, tests). Default is the R2 S3 endpoint for your account.
    endpoint: process.env.CLOUD_ENDPOINT || `https://${cloudAccountId}.r2.cloudflarestorage.com`,
  },
  upload: {
    partSizeBytes,
    maxBytes: toInt('UPLOAD_MAX_BYTES', 10 * 1024 * MiB), // 10 GiB
    maxActivePerUser: toInt('UPLOAD_MAX_ACTIVE_PER_USER', 3),
    urlTtlSeconds: toInt('UPLOAD_URL_TTL_SECONDS', 900),
    sessionTtlSeconds: toInt('UPLOAD_SESSION_TTL_HOURS', 48) * 3600,
    completeStaleSeconds: toInt('UPLOAD_COMPLETE_STALE_SECONDS', 120),
    // ---- hard byte quotas (reserved atomically when an upload starts)
    userQuotaBytes: toInt('UPLOAD_USER_QUOTA_BYTES', 50 * 1024 * MiB), // 50 GiB per user (active + retained)
    globalQuotaBytes: toInt('UPLOAD_GLOBAL_QUOTA_BYTES', 1024 * 1024 * MiB), // 1 TiB for the whole service
    initiatingStaleSeconds: toInt('UPLOAD_INITIATING_STALE_SECONDS', 300),
    byteCheckIntervalSeconds: toInt('UPLOAD_BYTE_CHECK_INTERVAL_SECONDS', 300),
    sweepIntervalSeconds: toInt('UPLOAD_SWEEP_INTERVAL_SECONDS', 300),
  },
  integrity: {
    // read-back (default): after completion the server streams the stored object back, hashes every part range and
    //   compares it with the recorded hash. Needs no assumption about the storage service.
    // storage-checksum: the SHA-256 is signed into each URL and storage must report it back; completion fails
    //   closed otherwise. Refuses to start unless `npm run check:storage` recorded that storage does this.
    mode: integrityMode,
    verificationMaxAgeDays: toInt('STORAGE_VERIFICATION_MAX_AGE_DAYS', 30),
    verifyBatch: toInt('INTEGRITY_VERIFY_BATCH', 2), // uploads read back per sweep (each is a full read of the file)
    verifyingStaleSeconds: toInt('INTEGRITY_VERIFYING_STALE_SECONDS', 1800),
    maxBackoffSeconds: toInt('INTEGRITY_MAX_BACKOFF_SECONDS', 3600),
  },
  retention: {
    deleteBatch: toInt('SOURCE_DELETE_BATCH', 20),
    deleteMaxBackoffSeconds: toInt('SOURCE_DELETE_MAX_BACKOFF_SECONDS', 6 * 3600),
    deletingStaleSeconds: toInt('SOURCE_DELETING_STALE_SECONDS', 600),
    // Lifecycle safety net (configure-lifecycle script). Must comfortably exceed your longest processing job.
    safetyExpiryDays: toInt('SOURCE_SAFETY_EXPIRY_DAYS', 30),
    abortIncompleteDays: toInt('UPLOAD_ABORT_INCOMPLETE_DAYS', 2),
  },
  staging: {
    enabled: stagingRoot !== undefined,
    root: stagingRoot ? path.resolve(stagingRoot) : undefined,
    safetyMarginBytes: toInt('AUDIO_STAGING_SAFETY_MARGIN_BYTES', 1024 * MiB), // never fill the disk below this
    maxConcurrentJobs: stagingMaxConcurrent,
    leaseSeconds: stagingLeaseSeconds, // a worker that stops heartbeating loses its job after this long
    heartbeatSeconds: Math.max(1, Math.floor(stagingLeaseSeconds / 3)),
    maxAttempts: toInt('AUDIO_STAGING_MAX_ATTEMPTS', 5), // download attempts before a job is FAILED
    retryBaseSeconds: toInt('AUDIO_STAGING_RETRY_BASE_SECONDS', 30), // exponential backoff base
    retryMaxBackoffSeconds: toInt('AUDIO_STAGING_RETRY_MAX_BACKOFF_SECONDS', 3600),
    spaceRetrySeconds: toInt('AUDIO_STAGING_SPACE_RETRY_SECONDS', 60), // re-check disk space for REJECTED jobs
    pollIntervalSeconds: toInt('AUDIO_STAGING_POLL_INTERVAL_SECONDS', 5),
    maintenanceIntervalSeconds: toInt('AUDIO_STAGING_MAINTENANCE_INTERVAL_SECONDS', 60),
    backfill: toBool('AUDIO_STAGING_BACKFILL', true), // enqueue verified uploads that pre-date this feature
    // The directory must contain a `.staging-root` marker file created ON the NVMe volume by the operator. If the NVMe
    // is not mounted, the (empty) mount-point directory on the root disk has no marker, so startup fails instead of
    // quietly staging onto the wrong disk. Defaults to on everywhere except NODE_ENV=test.
    requireMarker: toBool('AUDIO_STAGING_REQUIRE_MARKER', nodeEnv !== 'test'),
  },
  rateLimit: {
    windowMs: rateWindowMs,
    uploadMax: toInt('RATE_LIMIT_UPLOAD_MAX', 2000),
    registerMax: toInt('RATE_LIMIT_REGISTER_MAX', 5),
    verifyMax: toInt('RATE_LIMIT_VERIFY_MAX', 10),
    loginMax: toInt('RATE_LIMIT_LOGIN_MAX', 10),
  },
});
