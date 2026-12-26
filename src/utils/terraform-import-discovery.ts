import type { Provider } from '../types';
import {
  type ImportTarget,
  buildImportTargets,
  escapeForTerraformAddressKey,
  sanitizeHetznerHostname,
  hetznerObjectStorageBucketName
} from './terraform-import-addresses';
import { computeMd5SshFingerprint } from './ssh-fingerprint';
import {
  listHetznerServers,
  listHetznerVolumes,
  listHetznerSshKeys,
  findServerByName,
  findVolumeByName,
  findSshKey,
  formatVolumeAttachmentImportId
} from '../services/hetzner-discovery';
import {
  listCloudflareDnsRecords,
  matchARecordIds,
  formatCloudflareDnsRecordImportId
} from '../services/cloudflare-discovery';

export interface ImportMapFromApisResult {
  mapping: Record<string, string>;
  warnings: string[];
  errors: string[];
}

function getDomains(infrastructure: Record<string, unknown>): string[] {
  const networking = infrastructure?.['networking'] as { domains?: string[] } | undefined;
  return Array.isArray(networking?.domains) ? networking.domains : [];
}

function getAccess(infrastructure: Record<string, unknown>): { ssh_public_key?: string } {
  const access = infrastructure?.['access'] as { ssh_public_key?: string } | undefined;
  return access ?? {};
}

/**
 * Build terraform import ID map using Hetzner Cloud + Cloudflare APIs (read-only).
 * For non-Hetzner providers, only Cloudflare DNS records are resolved when present in targets.
 */
export async function buildImportMapFromApis(options: {
  provider: Provider;
  project: string;
  environment: string;
  infrastructure: Record<string, unknown>;
  includeOptionalSshKey: boolean;
  hcloudToken?: string;
  cloudflareToken: string;
  cloudflareZoneId: string;
}): Promise<ImportMapFromApisResult> {
  const warnings: string[] = [];
  const errors: string[] = [];
  const mapping: Record<string, string> = {};

  let targets = buildImportTargets(
    options.provider,
    options.project,
    options.environment,
    options.infrastructure
  );
  if (!options.includeOptionalSshKey) {
    targets = targets.filter((t) => !t.optional);
  }

  const domains = getDomains(options.infrastructure);

  // --- Cloudflare DNS (all providers that use cloudflare_dns_record in templates) ---
  const dnsTargets = targets.filter((t) => t.address.startsWith('cloudflare_dns_record.dns_records'));
  if (dnsTargets.length > 0 && domains.length > 0) {
    try {
      const records = await listCloudflareDnsRecords(options.cloudflareToken, options.cloudflareZoneId);
      const { found, missing } = matchARecordIds(records, domains);
      for (const domain of Object.keys(found)) {
        const addr = `cloudflare_dns_record.dns_records["${escapeForTerraformAddressKey(domain)}"]`;
        mapping[addr] = formatCloudflareDnsRecordImportId(options.cloudflareZoneId, found[domain]!);
      }
      for (const m of missing) {
        warnings.push(`Cloudflare: no A record found for domain "${m}"`);
      }
    } catch (e) {
      errors.push(`Cloudflare API: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // --- Hetzner Cloud ---
  if (options.provider === 'hetzner') {
    const token = options.hcloudToken?.trim();
    if (!token) {
      errors.push('Hetzner API discovery requires TF_VAR_hcloud_token (or TF_VAR_hetzner_token)');
    } else {
      try {
        const hostnameBase = sanitizeHetznerHostname(`${options.project}-${options.environment}`) || 'instance';
        const serverName = hostnameBase;
        const volumeName = `${hostnameBase}-volume`;
        const sshKeyName = `${hostnameBase}-ssh-key`;

        const servers = await listHetznerServers(token);
        const server = findServerByName(servers, serverName);
        if (!server) {
          warnings.push(`Hetzner: no server named "${serverName}"`);
        } else {
          mapping['hcloud_server.instance'] = String(server.id);
        }

        const extVol =
          options.infrastructure?.['storage'] &&
          (options.infrastructure['storage'] as { external_volume?: { enabled?: boolean } }).external_volume
            ?.enabled === true;
        if (extVol) {
          const volumes = await listHetznerVolumes(token);
          const vol = findVolumeByName(volumes, volumeName);
          if (!vol) {
            warnings.push(`Hetzner: no volume named "${volumeName}"`);
          } else if (server) {
            mapping['hcloud_volume.volume[0]'] = String(vol.id);
            mapping['hcloud_volume_attachment.volume_attachment[0]'] = formatVolumeAttachmentImportId(
              server.id,
              vol.id
            );
          }
        }

        const storage = options.infrastructure['storage'] as
          | { object_storage?: { enabled?: boolean; bucket?: string } }
          | undefined;
        const obj = storage?.object_storage;
        if (obj?.enabled === true) {
          const bucket = hetznerObjectStorageBucketName(
            options.project,
            options.environment,
            obj.bucket
          );
          mapping['aws_s3_bucket.object_storage'] = bucket;
          mapping['aws_s3_bucket_public_access_block.object_storage'] = bucket;
        }

        const access = getAccess(options.infrastructure);
        const pub = access.ssh_public_key?.trim();
        if (pub) {
          const fp = computeMd5SshFingerprint(pub);
          const keys = await listHetznerSshKeys(token);
          const existing = findSshKey(keys, { fingerprint: fp, name: sshKeyName });
          if (existing) {
            if (options.includeOptionalSshKey) {
              warnings.push(
                `Hetzner: SSH key already exists (id ${existing.id}); Terraform may use count=0 — skip importing hcloud_ssh_key.main[0] unless needed`
              );
            }
          } else if (options.includeOptionalSshKey) {
            warnings.push(
              'Hetzner: optional hcloud_ssh_key.main[0] — key not found by fingerprint/name; omit from import or create manually'
            );
          }
        }
      } catch (e) {
        errors.push(`Hetzner API: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  return { mapping, warnings, errors };
}

/** Addresses we expect to fill for hetzner+cloudflare (for validation). */
export function addressesMissingFromMap(targets: ImportTarget[], mapping: Record<string, string>): string[] {
  return targets.filter((t) => !t.optional && !mapping[t.address]).map((t) => t.address);
}
