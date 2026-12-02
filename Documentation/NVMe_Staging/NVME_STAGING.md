# NVMe staging (R2 → EC2 NVMe)

Flow: `Browser → R2 upload → R2 verification → [job persisted] → worker: capacity check + reservation → R2 stream → NVMe → verify → COMPLETED`

* The trigger is **inside R2 verification** (`uploadRepository.markVerified` for read-back mode, `markCompleted` for
  storage-checksum mode). The staging job is inserted in the **same transaction** as "verified". `UNIQUE(upload_id)` makes it idempotent.
* Nothing is downloaded in an HTTP request. The separate worker (`npm run worker`, compose service `staging-worker`) does it.
* R2 upload status (`uploads.status`, `integrity_state`) and NVMe status (`staging_jobs.status`) are separate.

## EC2 host setup (once)

```bash
# 1. Verify the NVMe is mounted where you expect (the MOUNTPOINT column must show your NVMe path)
lsblk -f
findmnt /mnt/nvme            # must print a line; empty output = NOT mounted
df -h /mnt/nvme

# 2. Create the staging directory. The container runs as uid/gid 1000 (user "node").
sudo mkdir -p /mnt/nvme/podcast-clipper/staging
sudo chown 1000:1000 /mnt/nvme/podcast-clipper/staging
sudo chmod 750 /mnt/nvme/podcast-clipper/staging

# 3. Create the marker ON the NVMe volume (startup fails without it, so an unmounted volume cannot be used by accident)
sudo -u '#1000' touch /mnt/nvme/podcast-clipper/staging/.staging-root

# 4. .env (secrets stay here, never in docker-compose.yml)
#    NVME_HOST_DIR=/mnt/nvme/podcast-clipper/staging
#    AUDIO_STAGING_ROOT=/staging
```

## Deploy

```bash
git checkout feature/nvme-staging-pipeline
docker compose build
docker compose run --rm api node scripts/migrate.js     # applies migrations/006_staging_jobs.sql (additive, safe on existing data)
docker compose up -d api staging-worker
```

## Operate

```bash
docker compose logs -f staging-worker                    # worker logs (ids/codes only, no secrets)
docker compose exec staging-worker ls -la /staging       # staged files: /staging/<uploadId>/source.mp4
ls -la /mnt/nvme/podcast-clipper/staging                 # same, from the host
df -h /mnt/nvme                                          # real free space
docker compose restart staging-worker                    # independent of the API
# Job states:
psql "$DATABASE_URL" -c "SELECT upload_id,status,attempts,reserved_bytes,last_error_code,next_attempt_at FROM staging_jobs ORDER BY created_at DESC LIMIT 20;"
```

## Behaviour summary

| Situation | Result |
|---|---|
| NVMe not mounted / marker missing / not writable | API and worker refuse to start with a clear message |
| Not enough space at upload start | `507` `staging_capacity_insufficient` before anything is uploaded |
| Not enough space at staging time | `REJECTED_INSUFFICIENT_SPACE`, R2 object kept, re-checked every `AUDIO_STAGING_SPACE_RETRY_SECONDS` |
| Transient failure | `RETRY_WAIT` with exponential backoff, then `FAILED` after `AUDIO_STAGING_MAX_ATTEMPTS` |
| Worker crash / EC2 restart | lease expires (≤ `AUDIO_STAGING_LEASE_SECONDS`), `.part` removed, reservation released, job re-queued; a valid final file is adopted, not re-downloaded |
| Checksum / size mismatch | never published; retried, then `FAILED` |
| R2 object missing | `FAILED` (`R2_OBJECT_MISSING`) |

Reservations are `staging_jobs.reserved_bytes` (DB CHECK: only while QUEUED/DOWNLOADING/VERIFYING), claimed under a Postgres advisory lock:
`usable = fs available − AUDIO_STAGING_SAFETY_MARGIN_BYTES − outstanding live reservations`.

API: `GET /api/uploads/:id` and the list now include `staging.status` (`R2_VERIFIED`, `NVME_QUEUED`, `NVME_DOWNLOADING`, `NVME_VERIFYING`,
`NVME_COMPLETED`, `NVME_WAITING_FOR_SPACE`, `NVME_FAILED`, `NVME_CANCELLED`). New: `POST /api/uploads/:id/staging/retry` (owner only).
