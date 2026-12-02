'use strict';

const {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutBucketLifecycleConfigurationCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config/env');

// Thin wrapper over the S3-compatible API (Cloudflare R2). Nothing outside this file knows about the SDK.
const client = new S3Client({
  region: 'auto',
  endpoint: config.storage.endpoint,
  forcePathStyle: true,
  credentials: {
    accessKeyId: config.storage.accessKeyId,
    secretAccessKey: config.storage.secretAccessKey,
  },
  // Transient failures (timeouts, 5xx, throttling) are retried with backoff before we give up.
  maxAttempts: 4,
  requestHandler: { connectionTimeout: 5000, requestTimeout: 30000 },
  // R2 + browser uploads: never add checksum query params/headers to presigned URLs.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const Bucket = config.storage.bucket;

const isNoSuchUpload = (err) => err?.name === 'NoSuchUpload' || err?.Code === 'NoSuchUpload';
const isNotFound = (err) => err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;

async function createMultipartUpload({ key, contentType }) {
  const res = await client.send(
    new CreateMultipartUploadCommand({ Bucket, Key: key, ContentType: contentType })
  );
  return res.UploadId;
}

/**
 * A time-limited URL the browser PUTs ONE part to. The bytes never pass through this server.
 *
 * `contentLength` is mandatory and is signed into the URL (SignedHeaders = content-length;host), so storage
 * rejects a PUT whose body is a different size: a URL for a 8 MiB part cannot be used to store 5 GB.
 * Optionally the part's SHA-256 is signed too, so storage also rejects altered bytes.
 */
function presignUploadPart({ key, uploadId, partNumber, contentLength, sha256Hex, expiresInSeconds }) {
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    throw new RangeError('A signed part URL needs a positive contentLength (refusing to create an unbounded URL)');
  }
  const input = { Bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: contentLength };
  if (sha256Hex) input.ChecksumSHA256 = Buffer.from(sha256Hex, 'hex').toString('base64');
  return getSignedUrl(client, new UploadPartCommand(input), {
    expiresIn: expiresInSeconds,
    signableHeaders: new Set(['content-length']),
  });
}

/** Every part the storage service has durably stored for this upload (paginates, 1000 per page). */
async function listAllParts({ key, uploadId }) {
  const parts = [];
  let marker;
  for (;;) {
    const res = await client.send(
      new ListPartsCommand({
        Bucket,
        Key: key,
        UploadId: uploadId,
        MaxParts: 1000,
        PartNumberMarker: marker,
      })
    );
    for (const p of res.Parts ?? []) {
      parts.push({ partNumber: p.PartNumber, size: Number(p.Size), etag: p.ETag, checksumSha256: p.ChecksumSHA256 ?? null });
    }
    if (!res.IsTruncated || !res.NextPartNumberMarker) break;
    marker = res.NextPartNumberMarker;
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

async function completeMultipartUpload({ key, uploadId, parts }) {
  const res = await client.send(
    new CompleteMultipartUploadCommand({
      Bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    })
  );
  return { etag: res.ETag };
}

/** Idempotent: aborting an upload that no longer exists is not an error. */
async function abortMultipartUpload({ key, uploadId }) {
  try {
    await client.send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId }));
  } catch (err) {
    if (!isNoSuchUpload(err)) throw err;
  }
}

/** { size, etag } of the finished object, or null if it does not exist. */
async function headObject(key) {
  try {
    const res = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
    return { size: Number(res.ContentLength), etag: res.ETag };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

const isNoSuchKey = (err) => err?.name === 'NoSuchKey' || err?.Code === 'NoSuchKey';

/**
 * Streams bytes [start, end] (inclusive) of a stored object. Used to read the assembled file back and prove it is
 * byte-for-byte what the client attested. Returns a Node Readable.
 */
async function getObjectRange({ key, start, end }) {
  const res = await client.send(new GetObjectCommand({ Bucket, Key: key, Range: `bytes=${start}-${end}` }));
  return res.Body;
}

/**
 * Streams a whole stored object (used by the NVMe staging worker). Returns { body, contentLength }: `body` is a Node
 * Readable that is never buffered here, and `contentLength` is what storage announced (null if it did not say).
 * Pass an AbortSignal to cancel the transfer (worker shutdown / lost lease).
 */
async function getObjectStream(key, { signal } = {}) {
  const res = await client.send(new GetObjectCommand({ Bucket, Key: key }), { abortSignal: signal });
  const length = res.ContentLength === undefined || res.ContentLength === null ? null : Number(res.ContentLength);
  return { body: res.Body, contentLength: length };
}

/** Idempotent: deleting a key that does not exist succeeds (S3 semantics). */
async function deleteObject(key) {
  await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
}

/** Replaces the bucket's lifecycle rules (needs an R2 token with bucket-settings/admin permission). */
async function putLifecycleRules(rules) {
  await client.send(
    new PutBucketLifecycleConfigurationCommand({ Bucket, LifecycleConfiguration: { Rules: rules } })
  );
}

module.exports = {
  getObjectRange,
  getObjectStream,
  isNoSuchKey,
  deleteObject,
  putLifecycleRules,
  createMultipartUpload,
  presignUploadPart,
  listAllParts,
  completeMultipartUpload,
  abortMultipartUpload,
  headObject,
  isNoSuchUpload,
};
