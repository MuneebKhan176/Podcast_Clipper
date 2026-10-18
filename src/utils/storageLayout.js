'use strict';

// Where things live in the bucket. The lifecycle safety net only ever targets SOURCE_PREFIX, so processing
// outputs (OUTPUT_PREFIX) can never be expired by it.
const SOURCE_PREFIX = 'uploads/';
const OUTPUT_PREFIX = 'outputs/';

/** S3 lifecycle rules: free abandoned multipart uploads, and expire sources that were never cleaned up. */
function buildLifecycleRules({ abortIncompleteDays, sourceExpiryDays }) {
  if (!Number.isInteger(abortIncompleteDays) || abortIncompleteDays < 1) throw new RangeError('abortIncompleteDays must be >= 1');
  if (!Number.isInteger(sourceExpiryDays) || sourceExpiryDays < 1) throw new RangeError('sourceExpiryDays must be >= 1');
  return [
    {
      ID: 'abort-incomplete-multipart-uploads',
      Status: 'Enabled',
      Filter: { Prefix: '' },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: abortIncompleteDays },
    },
    {
      ID: 'expire-forgotten-sources',
      Status: 'Enabled',
      Filter: { Prefix: SOURCE_PREFIX }, // never the outputs prefix
      Expiration: { Days: sourceExpiryDays },
    },
  ];
}

module.exports = { SOURCE_PREFIX, OUTPUT_PREFIX, buildLifecycleRules };
