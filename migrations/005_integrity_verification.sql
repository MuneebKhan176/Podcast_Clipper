-- Integrity: a recorded part hash is a CLAIM until something independent has checked the stored bytes.

-- The old content_digest is a hash of the concatenated part-hash strings. That is a composite fingerprint of
-- the part manifest, NOT a SHA-256 of the video, so it gets an honest name; a real whole-file hash is separate.
ALTER TABLE uploads RENAME COLUMN content_digest TO part_manifest_digest;

ALTER TABLE uploads
    ADD COLUMN file_sha256           char(64),    -- real SHA-256 of the stored file's bytes (computed server-side from storage)
    ADD COLUMN integrity_state       text NOT NULL DEFAULT 'pending'
               CHECK (integrity_state IN ('pending', 'verifying', 'verified', 'failed', 'unverifiable')),
    ADD COLUMN integrity_method      text CHECK (integrity_method IN ('read-back', 'storage-checksum')),
    ADD COLUMN integrity_verified_at timestamptz,
    ADD COLUMN integrity_attempts    integer NOT NULL DEFAULT 0,
    ADD COLUMN integrity_next_at     timestamptz,
    ADD COLUMN integrity_last_error  text;

-- Completed uploads from before this release have no part manifest at all, so nothing can verify them.
-- They are flagged (never deleted, never silently trusted).
UPDATE uploads SET integrity_state = 'unverifiable', integrity_last_error = 'uploaded before integrity manifests existed'
 WHERE status = 'completed'
   AND NOT EXISTS (SELECT 1 FROM upload_part_hashes h WHERE h.upload_id = uploads.id);

ALTER TABLE uploads ADD CONSTRAINT uploads_verified_has_method
    CHECK (integrity_state <> 'verified' OR (integrity_method IS NOT NULL AND integrity_verified_at IS NOT NULL));

-- Processing may only start on bytes that were independently verified. NOT VALID: existing rows are not
-- re-checked, every new/updated row is.
ALTER TABLE uploads ADD CONSTRAINT uploads_processing_requires_verified_source
    CHECK (processing_state IN ('none', 'failed') OR integrity_state = 'verified') NOT VALID;

CREATE INDEX uploads_integrity_due_idx ON uploads (integrity_next_at)
    WHERE status = 'completed' AND integrity_state = 'pending';

-- What `npm run check:storage` proved about THIS storage (account + bucket + endpoint). The strict
-- storage-checksum mode is only allowed to run while a recent, passing record exists.
CREATE TABLE storage_verifications (
    account_id       text        NOT NULL,
    bucket           text        NOT NULL,
    endpoint         text        NOT NULL,
    length_enforced  boolean     NOT NULL,   -- an oversized PUT to a length-signed URL is rejected
    checksum_enforced boolean    NOT NULL,   -- a PUT whose bytes differ from the signed SHA-256 is rejected AND the stored part's SHA-256 is reported back
    cors_ok          boolean,
    details          jsonb,
    verified_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, bucket, endpoint)
);
