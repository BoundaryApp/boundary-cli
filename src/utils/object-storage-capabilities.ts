import type { Provider } from '../types';

/** Terraform resource name for the object storage bucket (must match main.tf). */
export const OBJECT_STORAGE_BUCKET_TF_NAME = 'object_storage';

/**
 * Providers whose generated Terraform can provision S3-compatible object storage
 * (e.g. Hetzner Object Storage via aliased hashicorp/aws + custom endpoint).
 */
const OBJECT_STORAGE_SUPPORTED: ReadonlySet<Provider> = new Set(['hetzner']);

export function supportsObjectStorage(provider: Provider): boolean {
  return OBJECT_STORAGE_SUPPORTED.has(provider);
}

/**
 * Fail fast when infra requests object storage but the compute provider cannot provision it.
 */
export function assertObjectStorageForProvider(provider: Provider, infrastructure: unknown): void {
  const infra = infrastructure as { storage?: { object_storage?: { enabled?: boolean } } } | undefined;
  const enabled = infra?.storage?.object_storage?.enabled === true;
  if (!enabled) {
    return;
  }
  if (!supportsObjectStorage(provider)) {
    throw new Error(
      `Object storage is enabled in infrastructure config but provider "${provider}" does not support object storage in this CLI. ` +
        `Disable infrastructure.storage.object_storage, or use a supported provider (e.g. hetzner), or remove the object storage block from infra.json.`
    );
  }
}

/**
 * Whether terraform state shows a provisioned object storage bucket for our module.
 */
export function isObjectStorageBucketInState(state: { resources?: Array<{ type: string; name: string; mode?: string }> }): boolean {
  const resources = state.resources ?? [];
  return resources.some(
    (r) =>
      r.mode !== 'data' &&
      r.type === 'aws_s3_bucket' &&
      r.name === OBJECT_STORAGE_BUCKET_TF_NAME
  );
}
