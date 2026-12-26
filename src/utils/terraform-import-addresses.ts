import type { Provider } from '../types';

/** One Terraform address that can be imported for a Boundary-generated deployment */
export interface ImportTarget {
  address: string;
  /** What the remote ID usually looks like (for CLI help) */
  hint: string;
  /** Relative order for import (lower first) */
  order: number;
  /** If true, resource may not exist (e.g. SSH key when an existing key is reused) */
  optional: boolean;
}

const ORDER = {
  sshKey: 10,
  reservedIp: 15,
  compute: 20,
  blockVolume: 30,
  volumeAttachment: 40,
  s3Bucket: 50,
  s3PublicBlock: 55,
  dns: 60
} as const;

/** Match Terraform generator: sanitize for Hetzner hostnames */
export function sanitizeHetznerHostname(s: string): string {
  return s
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Deterministic bucket name for Hetzner Object Storage (matches terraform-generator). */
export function hetznerObjectStorageBucketName(
  project: string,
  environment: string,
  bucketFromConfig: string | undefined
): string {
  const hostnameBase = sanitizeHetznerHostname(`${project}-${environment}`) || 'instance';
  const input = (bucketFromConfig ?? '').trim();
  if (input !== '') {
    return input.toLowerCase().replace(/_/g, '-');
  }
  return `${hostnameBase}-object-storage`;
}

function getDomains(infrastructure: Record<string, unknown>): string[] {
  const networking = infrastructure?.['networking'] as { domains?: string[] } | undefined;
  return Array.isArray(networking?.domains) ? networking.domains : [];
}

/**
 * Build Terraform import addresses that match @terraform-generator.ts templates.
 * Unknown / stub providers (aws, gcp, azure, oci) return an empty list — use --mapping with addresses from `main.tf`.
 */
export function buildImportTargets(
  provider: Provider,
  project: string,
  environment: string,
  infrastructure: Record<string, unknown>
): ImportTarget[] {
  const storage = infrastructure?.['storage'] as Record<string, unknown> | undefined;
  const extVol = storage?.['external_volume'] as { enabled?: boolean } | undefined;
  const extEnabled = extVol?.enabled === true;
  const obj = storage?.['object_storage'] as { enabled?: boolean; bucket?: string } | undefined;
  const objEnabled = obj?.enabled === true;
  const domains = getDomains(infrastructure);

  switch (provider) {
    case 'hetzner':
      return buildHetzner(project, environment, extEnabled, objEnabled, obj?.bucket, domains);
    case 'vultr':
      return buildVultr(extEnabled, domains);
    case 'digitalocean':
      return buildDigitalOcean(extEnabled, domains);
    case 'scaleway':
      return buildScaleway(extEnabled, domains);
    case 'oci':
      return buildOCI(extEnabled);
    default:
      return [];
  }
}

function buildOCI(extVolume: boolean): ImportTarget[] {
  const out: ImportTarget[] = [
    {
      address: 'oci_core_instance.instance',
      hint: 'OCI instance OCID',
      order: ORDER.compute,
      optional: false
    }
  ];
  if (extVolume) {
    out.push(
      {
        address: 'oci_core_volume.volume[0]',
        hint: 'OCI block volume OCID',
        order: ORDER.blockVolume,
        optional: false
      },
      {
        address: 'oci_core_volume_attachment.volume_attachment[0]',
        hint: 'OCI volume attachment OCID',
        order: ORDER.volumeAttachment,
        optional: false
      }
    );
  }
  return out;
}

function buildHetzner(
  project: string,
  environment: string,
  extVolume: boolean,
  objectStorage: boolean,
  bucketConfig: string | undefined,
  domains: string[]
): ImportTarget[] {
  const out: ImportTarget[] = [
    {
      address: 'hcloud_ssh_key.main[0]',
      hint: 'Hetzner SSH key ID (only if Terraform creates a new key; skip if existing key is reused — count=0)',
      order: ORDER.sshKey,
      optional: true
    },
    {
      address: 'hcloud_server.instance',
      hint: 'Hetzner server ID (numeric)',
      order: ORDER.compute,
      optional: false
    }
  ];

  if (extVolume) {
    out.push(
      {
        address: 'hcloud_volume.volume[0]',
        hint: 'Hetzner volume ID (numeric)',
        order: ORDER.blockVolume,
        optional: false
      },
      {
        address: 'hcloud_volume_attachment.volume_attachment[0]',
        hint: 'Import ID: Hetzner volume ID only (numeric)',
        order: ORDER.volumeAttachment,
        optional: false
      }
    );
  }

  if (objectStorage) {
    const bucket = hetznerObjectStorageBucketName(project, environment, bucketConfig);
    out.push(
      {
        address: 'aws_s3_bucket.object_storage',
        hint: `S3 bucket name (expected: ${bucket})`,
        order: ORDER.s3Bucket,
        optional: false
      },
      {
        address: 'aws_s3_bucket_public_access_block.object_storage',
        hint: `Usually same as bucket name for import: ${bucket}`,
        order: ORDER.s3PublicBlock,
        optional: false
      }
    );
  }

  for (const d of domains) {
    out.push({
      address: `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(d)}"]`,
      hint: 'Import ID: zone_id/dns_record_id (TF_VAR_cloudflare_zone_id + record id)',
      order: ORDER.dns,
      optional: false
    });
  }

  return out;
}

/** Escape for use inside ["..."] in Terraform addresses */
export function escapeForTerraformAddressKey(domain: string): string {
  return domain.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildVultr(extVolume: boolean, domains: string[]): ImportTarget[] {
  const out: ImportTarget[] = [
    {
      address: 'vultr_ssh_key.main[0]',
      hint: 'Vultr SSH key ID (only if Terraform creates key; optional if existing key is used)',
      order: ORDER.sshKey,
      optional: true
    },
    {
      address: 'vultr_instance.instance',
      hint: 'Vultr instance ID (SUBID, numeric string)',
      order: ORDER.compute,
      optional: false
    }
  ];

  if (extVolume) {
    out.push({
      address: 'vultr_block_storage.volume[0]',
      hint: 'Vultr block storage ID (block id)',
      order: ORDER.blockVolume,
      optional: false
    });
  }

  for (const d of domains) {
    out.push({
      address: `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(d)}"]`,
      hint: 'Import ID: zone_id/dns_record_id (TF_VAR_cloudflare_zone_id + record id)',
      order: ORDER.dns,
      optional: false
    });
  }

  return out;
}

function buildDigitalOcean(extVolume: boolean, domains: string[]): ImportTarget[] {
  const out: ImportTarget[] = [
    {
      address: 'digitalocean_ssh_key.main[0]',
      hint: 'DigitalOcean SSH key ID (only if created; optional if fingerprint match)',
      order: ORDER.sshKey,
      optional: true
    },
    {
      address: 'digitalocean_droplet.instance',
      hint: 'Droplet ID (numeric)',
      order: ORDER.compute,
      optional: false
    }
  ];

  if (extVolume) {
    // No volume attachment: the DigitalOcean provider can't import one. The next apply creates
    // it, and the provider skips the attach call when the volume is already on the droplet.
    out.push({
      address: 'digitalocean_volume.volume[0]',
      hint: 'Volume ID (UUID)',
      order: ORDER.blockVolume,
      optional: false
    });
  }

  for (const d of domains) {
    out.push({
      address: `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(d)}"]`,
      hint: 'Import ID: zone_id/dns_record_id (TF_VAR_cloudflare_zone_id + record id)',
      order: ORDER.dns,
      optional: false
    });
  }

  return out;
}

function buildScaleway(extVolume: boolean, domains: string[]): ImportTarget[] {
  const out: ImportTarget[] = [
    {
      address: 'scaleway_iam_ssh_key.main[0]',
      hint: 'Import ID: IAM SSH key id. Skip when deploy found the key in the project (the template sets count = 0)',
      order: ORDER.sshKey,
      optional: true
    },
    {
      address: 'scaleway_instance_ip.ip',
      hint: 'Import ID: {zone}/{ip_id}, e.g. fr-par-1/11111111-2222-3333-4444-555555555555',
      order: ORDER.reservedIp,
      optional: false
    },
    {
      address: 'scaleway_instance_server.instance',
      hint: 'Import ID: {zone}/{server_id}',
      order: ORDER.compute,
      optional: false
    }
  ];

  if (extVolume) {
    out.push({
      address: 'scaleway_block_volume.volume[0]',
      hint: 'Import ID: {zone}/{volume_id} (Block Storage API volume, attached through additional_volume_ids)',
      order: ORDER.blockVolume,
      optional: false
    });
  }

  for (const d of domains) {
    out.push({
      address: `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(d)}"]`,
      hint: 'Import ID: zone_id/dns_record_id (TF_VAR_cloudflare_zone_id + record id)',
      order: ORDER.dns,
      optional: false
    });
  }

  return out;
}

export function sortImportTargets(targets: ImportTarget[]): ImportTarget[] {
  return [...targets].sort((a, b) => a.order - b.order || a.address.localeCompare(b.address));
}

/**
 * Best-effort discovery when no provider-specific list exists (e.g. AWS/GCP placeholders).
 * Does not expand `count`/`for_each` — only emits `cloudflare_dns_record` instances using domains from config.
 */
export function discoverImportAddressesFromMainTf(mainTf: string, domains: string[]): ImportTarget[] {
  const seen = new Set<string>();
  const out: ImportTarget[] = [];
  const resourceRe = /^\s*resource\s+"([^"]+)"\s+"([^"]+)"/gm;
  let m: RegExpExecArray | null;
  while ((m = resourceRe.exec(mainTf)) !== null) {
    const type = m[1];
    const name = m[2];
    if (type === 'cloudflare_dns_record' && name === 'dns_records') {
      continue;
    }
    const addr = `${type}.${name}`;
    if (seen.has(addr)) continue;
    seen.add(addr);
    out.push({
      address: addr,
      hint: `Remote ID for ${addr} (see provider import docs; add [0] if resource uses count)`,
      order: 100,
      optional: false
    });
  }
  for (const d of domains) {
    const addr = `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(d)}"]`;
    if (seen.has(addr)) continue;
    seen.add(addr);
    out.push({
      address: addr,
      hint: 'Import ID: zone_id/dns_record_id (TF_VAR_cloudflare_zone_id + record id)',
      order: ORDER.dns,
      optional: false
    });
  }
  return sortImportTargets(out);
}
