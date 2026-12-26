import { describe, it, expect } from 'vitest';

/** Keep in sync with import-state.ts TERRAFORM_IMPORT_REMOTE_MISSING */
const REMOTE_MISSING = /Cannot import non-existent remote object/i;

describe('import-state remote missing detection', () => {
  it('matches Terraform provider error for missing S3 bucket', () => {
    const msg = `Error: Cannot import non-existent remote object
While attempting to import an existing object to "aws_s3_bucket.object_storage"`;
    expect(REMOTE_MISSING.test(msg)).toBe(true);
  });
});
