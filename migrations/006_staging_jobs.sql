-- NVMe staging: after an upload's bytes are independently verified in R2, ONE staging job copies them to local NVMe.
-- This is deliberately separate from `uploads`: R2 upload status and NVMe staging status never share a column.
--
-- Safe on an existing deployment: it only ADDS a table. Existing rows in `uploads` are untouched; verified uploads that
-- pre-date this migration are enqueued by the worker's reconcile sweep (AUDIO_STAGING_BACKFILL), not by this file.
CREATE TABLE staging_jobs (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    upload_id           uuid          NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    object_key          varchar(512)  NOT NULL,             -- the R2 object to read (snapshot of uploads.object_key)
    expected_size_bytes bigint        NOT NULL CHECK (expected_size_bytes > 0),
    -- Real whole-file SHA-256 recorded by R2 verification. NULL in storage-checksum mode (storage proved each PART, but
    -- no whole-file hash was ever computed); the worker then verifies the per-part manifest and records the whole-file
    -- hash it derived from those proven parts.
    expected_sha256     char(64),
    status              text          NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'CHECKING_SPACE', 'QUEUED', 'DOWNLOADING', 'VERIFYING', 'COMPLETED',
                                          'REJECTED_INSUFFICIENT_SPACE', 'RETRY_WAIT', 'FAILED', 'CANCELLED')),
    attempts            integer       NOT NULL DEFAULT 0,   -- download attempts started (poison jobs end in FAILED)
    last_error          text,
    last_error_code     text,
    next_attempt_at     timestamptz   NOT NULL DEFAULT now(),
    lease_owner         text,                                -- which worker process holds the job
    lease_expires_at    timestamptz,                         -- a worker that stops heartbeating loses the job
    reserved_bytes      bigint        NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
    capacity_info       jsonb,                               -- last capacity decision (required/available/margin/reserved)
    final_path          text,                                -- RELATIVE to AUDIO_STAGING_ROOT; never exposed by the API
    staged_bytes        bigint,
    created_at          timestamptz   NOT NULL DEFAULT now(),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    started_at          timestamptz,
    completed_at        timestamptz,

    -- Exactly ONE logical staging job per upload: makes the automatic trigger idempotent.
    CONSTRAINT staging_jobs_upload_id_key UNIQUE (upload_id),
    -- A byte reservation can only exist while the job is actually holding disk.
    CONSTRAINT staging_jobs_reservation_only_when_active
        CHECK (reserved_bytes = 0 OR status IN ('QUEUED', 'DOWNLOADING', 'VERIFYING')),
    -- Only a job in a working state may be owned by a worker.
    CONSTRAINT staging_jobs_lease_only_when_active
        CHECK (lease_owner IS NULL OR status IN ('CHECKING_SPACE', 'QUEUED', 'DOWNLOADING', 'VERIFYING')),
    -- COMPLETED is only possible with a final file recorded.
    CONSTRAINT staging_jobs_completed_has_file
        CHECK (status <> 'COMPLETED' OR (final_path IS NOT NULL AND completed_at IS NOT NULL AND staged_bytes IS NOT NULL))
);

-- Jobs waiting for a worker (new, retrying, or waiting for disk space).
CREATE INDEX staging_jobs_claim_idx ON staging_jobs (next_attempt_at)
    WHERE status IN ('PENDING', 'RETRY_WAIT', 'REJECTED_INSUFFICIENT_SPACE');

-- Lease recovery and active-reservation sums only look at working jobs.
CREATE INDEX staging_jobs_lease_idx ON staging_jobs (lease_expires_at)
    WHERE status IN ('CHECKING_SPACE', 'QUEUED', 'DOWNLOADING', 'VERIFYING');

CREATE TRIGGER staging_jobs_set_updated_at
    BEFORE UPDATE ON staging_jobs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
