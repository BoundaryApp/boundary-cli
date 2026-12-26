/**
 * Map cleaner / provider-native env names onto canonical TF_VAR_* keys.
 * Existing TF_VAR_* values always win (aliases only fill when unset/empty).
 */

export type EnvMap = Record<string, string | undefined>;

/**
 * Canonical Terraform variable → alternate names users may set in .env files.
 * Prefer documenting the short form (without TF_VAR_) or provider-native names.
 */
export const TF_VAR_ALIASES: Record<string, readonly string[]> = {
  TF_VAR_cloudflare_api_token: ['cloudflare_api_token', 'CLOUDFLARE_API_TOKEN'],
  TF_VAR_cloudflare_zone_id: ['cloudflare_zone_id', 'CLOUDFLARE_ZONE_ID'],

  TF_VAR_vultr_api_key: ['vultr_api_key', 'VULTR_API_KEY'],
  TF_VAR_vultr_region: ['vultr_region', 'VULTR_REGION'],

  TF_VAR_digitalocean_token: ['digitalocean_token', 'DIGITALOCEAN_TOKEN'],
  TF_VAR_digitalocean_region: ['digitalocean_region', 'DIGITALOCEAN_REGION'],

  TF_VAR_hcloud_token: [
    'hcloud_token',
    'hetzner_token',
    'HCLOUD_TOKEN',
    'TF_VAR_hetzner_token',
  ],
  TF_VAR_hetzner_location: [
    'hetzner_location',
    'hcloud_location',
    'HCLOUD_LOCATION',
    'TF_VAR_hcloud_location',
  ],

  TF_VAR_scaleway_access_key: ['scaleway_access_key', 'SCW_ACCESS_KEY'],
  TF_VAR_scaleway_secret_key: ['scaleway_secret_key', 'SCW_SECRET_KEY'],
  TF_VAR_scaleway_organization_id: [
    'scaleway_organization_id',
    'SCW_DEFAULT_ORGANIZATION_ID',
    'SCW_ORGANIZATION_ID',
  ],
  TF_VAR_scaleway_project_id: ['scaleway_project_id', 'SCW_DEFAULT_PROJECT_ID'],
  TF_VAR_scaleway_region: ['scaleway_region', 'SCW_DEFAULT_REGION', 'SCW_REGION'],
  TF_VAR_scaleway_zone: ['scaleway_zone', 'SCW_DEFAULT_ZONE', 'SCW_ZONE'],

  TF_VAR_tenancy_ocid: ['tenancy_ocid', 'oci_tenancy_ocid', 'TF_VAR_oci_tenancy_ocid'],
  TF_VAR_user_ocid: ['user_ocid', 'oci_user_ocid', 'TF_VAR_oci_user_ocid'],
  TF_VAR_fingerprint: ['fingerprint', 'oci_fingerprint', 'TF_VAR_oci_fingerprint'],
  TF_VAR_private_key_path: [
    'private_key_path',
    'oci_private_key_path',
    'TF_VAR_oci_private_key_path',
  ],
  // Prefer explicit oci_region — bare "region" is too ambiguous to auto-map.
  TF_VAR_region: ['oci_region', 'TF_VAR_oci_region'],
  TF_VAR_oci_compartment_id: ['oci_compartment_id'],
  TF_VAR_oci_availability_domain: ['oci_availability_domain'],
  TF_VAR_oci_subnet_id: ['oci_subnet_id'],
  TF_VAR_oci_vcn_id: ['oci_vcn_id'],
  TF_VAR_oci_security_list_id: ['oci_security_list_id'],

  TF_VAR_ssh_public_key: ['ssh_public_key', 'SSH_PUBLIC_KEY'],

  TF_VAR_object_storage_location: ['object_storage_location'],
  TF_VAR_object_storage_region: ['object_storage_region'],
  TF_VAR_object_storage_s3_endpoint: ['object_storage_s3_endpoint'],
  TF_VAR_object_storage_access_key: ['object_storage_access_key'],
  TF_VAR_object_storage_secret_key: ['object_storage_secret_key'],

  TF_VAR_aws_access_key_id: ['aws_access_key_id', 'AWS_ACCESS_KEY_ID'],
  TF_VAR_aws_secret_access_key: ['aws_secret_access_key', 'AWS_SECRET_ACCESS_KEY'],
  TF_VAR_aws_region: ['aws_region', 'AWS_DEFAULT_REGION', 'AWS_REGION'],
  TF_VAR_route53_zone_id: ['route53_zone_id', 'ROUTE53_ZONE_ID'],

  TF_VAR_gcp_credentials: ['gcp_credentials', 'GOOGLE_APPLICATION_CREDENTIALS'],
  TF_VAR_gcp_project_id: ['gcp_project_id', 'GOOGLE_CLOUD_PROJECT'],

  TF_VAR_arm_tenant_id: ['arm_tenant_id', 'ARM_TENANT_ID'],
  TF_VAR_arm_client_id: ['arm_client_id', 'ARM_CLIENT_ID'],
  TF_VAR_arm_client_secret: ['arm_client_secret', 'ARM_CLIENT_SECRET'],
  TF_VAR_arm_subscription_id: ['arm_subscription_id', 'ARM_SUBSCRIPTION_ID'],
};

function firstNonEmpty(sources: EnvMap[], keys: readonly string[]): string | undefined {
  for (const key of keys) {
    for (const source of sources) {
      const value = source[key];
      if (typeof value === 'string' && value.trim() !== '') {
        return value;
      }
    }
  }
  return undefined;
}

/**
 * Return a copy of `env` with canonical TF_VAR_* keys filled from aliases when missing.
 * Looks up aliases in `env` first, then optional `fallback` (typically process.env).
 */
export function applyTfVarAliases(env: EnvMap, fallback?: EnvMap): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }

  const sources: EnvMap[] = [result];
  if (fallback) {
    sources.push(fallback);
  }

  for (const [canonical, aliases] of Object.entries(TF_VAR_ALIASES)) {
    const existing = result[canonical];
    if (typeof existing === 'string' && existing.trim() !== '') {
      continue;
    }
    const resolved = firstNonEmpty(sources, aliases);
    if (resolved !== undefined) {
      result[canonical] = resolved;
    }
  }

  return result;
}

/**
 * Fill missing TF_VAR_* on process.env from cleaner aliases already present.
 */
export function normalizeProcessEnvTfVars(
  env: NodeJS.ProcessEnv = process.env
): void {
  const normalized = applyTfVarAliases(env as EnvMap, env as EnvMap);
  for (const [canonical] of Object.entries(TF_VAR_ALIASES)) {
    const value = normalized[canonical];
    if (value !== undefined && !(typeof env[canonical] === 'string' && env[canonical]!.trim() !== '')) {
      env[canonical] = value;
    }
  }
}
