import { describe, it, expect } from 'vitest';
import {
  supportsObjectStorage,
  assertObjectStorageForProvider,
  isObjectStorageBucketInState
} from '../src/utils/object-storage-capabilities';

describe('object-storage-capabilities', () => {
  it('supportsObjectStorage is true for hetzner', () => {
    expect(supportsObjectStorage('hetzner')).toBe(true);
  });

  it('supportsObjectStorage is false for vultr', () => {
    expect(supportsObjectStorage('vultr')).toBe(false);
  });

  it('assertObjectStorageForProvider throws when object storage enabled on unsupported provider', () => {
    expect(() =>
      assertObjectStorageForProvider('vultr', {
        storage: { object_storage: { enabled: true } }
      })
    ).toThrow(/does not support object storage/);
  });

  it('assertObjectStorageForProvider does not throw when object storage disabled', () => {
    expect(() =>
      assertObjectStorageForProvider('vultr', {
        storage: { object_storage: { enabled: false } }
      })
    ).not.toThrow();
  });

  it('assertObjectStorageForProvider allows hetzner when object storage enabled', () => {
    expect(() =>
      assertObjectStorageForProvider('hetzner', {
        storage: { object_storage: { enabled: true } }
      })
    ).not.toThrow();
  });

  it('isObjectStorageBucketInState detects aws_s3_bucket.object_storage', () => {
    expect(
      isObjectStorageBucketInState({
        resources: [{ type: 'aws_s3_bucket', name: 'object_storage', mode: 'managed' }]
      })
    ).toBe(true);
  });

  it('isObjectStorageBucketInState ignores data sources', () => {
    expect(
      isObjectStorageBucketInState({
        resources: [{ type: 'aws_s3_bucket', name: 'object_storage', mode: 'data' }]
      })
    ).toBe(false);
  });

  it('isObjectStorageBucketInState is false when bucket name differs', () => {
    expect(
      isObjectStorageBucketInState({
        resources: [{ type: 'aws_s3_bucket', name: 'other', mode: 'managed' }]
      })
    ).toBe(false);
  });
});
