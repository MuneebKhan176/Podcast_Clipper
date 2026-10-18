-- Hardening: atomic quota reservations, part-hash manifest, stuck-session recovery, source retention.

-- A session is first RESERVED ('initiating': counts against quotas) and only then created in storage.
ALTER TABLE uploads ALTER COLUMN storage_upload_id DROP NOT NULL;
ALTER TABLE uploads DROP CONSTRAINT uploads_status_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_status_check
    CHECK (status IN ('initiating', 'uploading', 'completing', 'completed', 'aborted', 'expired'));

ALTER TABLE uploads
    ADD COLUMN end_reason          text,                       -- why an upload was aborted/expired (audit)
    ADD COLUMN bytes_checked_at    timestamptz,                -- last time the stored bytes were audited
    ADD COLUMN content_digest      char(64),                   -- sha256 over the ordered part hashes (the file's integrity digest)
    ADD COLUMN processing_state    text NOT NULL DEFAULT 'none'
               CHECK (processing_state IN ('none', 'queued', 'processing', 'succeeded', 'failed')),
    ADD COLUMN outputs             jsonb,                      -- verified processing outputs [{key, sizeBytes}]
    ADD COLUMN outputs_verified_at timestamptz,
    ADD COLUMN processed_at        timestamptz,
    ADD COLUMN source_state        text NOT NULL DEFAULT 'retained'
               CHECK (source_state IN ('retained', 'delete_pending', 'deleting', 'deleted')),
    ADD COLUMN source_deleted_at   timestamptz,
    ADD COLUMN delete_attempts     integer NOT NULL DEFAULT 0,
    ADD COLUMN delete_next_at      timestamptz,
    ADD COLUMN delete_last_error   text;

-- Defense in depth: the database itself refuses to schedule/perform a source deletion unless processing
-- succeeded AND its outputs were verified. An active or failed job can never lose its source.
ALTER TABLE uploads ADD CONSTRAINT uploads_source_delete_requires_verified_outputs
    CHECK (source_state = 'retained'
           OR (status = 'completed' AND processing_state = 'succeeded' AND outputs_verified_at IS NOT NULL));

-- One live session per user per file, now including sessions still being reserved.
DROP INDEX uploads_active_fingerprint_idx;
CREATE UNIQUE INDEX uploads_active_fingerprint_idx
    ON uploads (user_id, fingerprint)
    WHERE status IN ('initiating', 'uploading', 'completing');

CREATE INDEX uploads_quota_idx ON uploads (user_id)
    WHERE status IN ('initiating', 'uploading', 'completing')
       OR (status = 'completed' AND source_state <> 'deleted');
CREATE INDEX uploads_delete_due_idx ON uploads (delete_next_at) WHERE source_state = 'delete_pending';

-- Per-part SHA-256 manifest (client-attested; verified by the client on resume, and by storage when
-- checksum enforcement is enabled). Lets a resume prove the file on disk is the file that was started.
CREATE TABLE upload_part_hashes (
    upload_id   uuid        NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    part_number integer     NOT NULL CHECK (part_number BETWEEN 1 AND 10000),
    sha256      char(64)    NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (upload_id, part_number)
);
