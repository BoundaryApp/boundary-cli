/**
 * Scaleway REST checks used by preflight and validation, in place of the `scw` CLI. Every call is
 * zone-scoped and authenticates with `X-Auth-Token: <secret key>`; errors carry the HTTP status,
 * never the key or the response body.
 */
import type { FetchLike } from '../providers/snapshots';
import { listScalewaySshKeys, ScalewayPermissionError } from './scaleway-ssh-key';

const API = 'https://api.scaleway.com';

/** Instance zones by region. */
const ZONES_BY_REGION: Record<string, readonly string[]> = {
  'fr-par': ['fr-par-1', 'fr-par-2', 'fr-par-3'],
  'nl-ams': ['nl-ams-1', 'nl-ams-2', 'nl-ams-3'],
  'pl-waw': ['pl-waw-1', 'pl-waw-2', 'pl-waw-3'],
};

export const SCALEWAY_ZONES: readonly string[] = Object.values(ZONES_BY_REGION).flat();

/**
 * The zone deploy uses: `scaleway_zone` when set, else `<scaleway_region>-1`. Returns an error
 * naming the variable to fix when the region is really a zone, unknown, or doesn't hold the zone.
 */
export function resolveScalewayZone(
  region: string | undefined,
  zone: string | undefined
): { zone: string } | { error: string } {
  const r = region?.trim() ?? '';
  const z = zone?.trim() ?? '';
  if (!r) {
    return { error: `scaleway_region is not set. Use one of: ${Object.keys(ZONES_BY_REGION).join(', ')}.` };
  }
  if (SCALEWAY_ZONES.includes(r)) {
    const parent = r.replace(/-\d+$/, '');
    return {
      error:
        `scaleway_region is set to ${r}, which is a zone. Set scaleway_region=${parent} ` +
        `and scaleway_zone=${r}.`,
    };
  }
  const zones = ZONES_BY_REGION[r];
  if (!zones) {
    return { error: `scaleway_region ${r} is not a Scaleway region. Use one of: ${Object.keys(ZONES_BY_REGION).join(', ')}.` };
  }
  if (!z) return { zone: zones[0]! };
  if (!zones.includes(z)) {
    return { error: `scaleway_zone ${z} is not in region ${r}. Use one of: ${zones.join(', ')}.` };
  }
  return { zone: z };
}

/**
 * The `scaleway_zone` value deploy and destroy write to terraform.tfvars. The variable has no
 * default, so it is always written. Throws resolveScalewayZone's error for a bad region/zone pair.
 */
export function scalewayZoneForTfvars(region: string | undefined, zone: string | undefined): string {
  const r = resolveScalewayZone(region, zone);
  if ('error' in r) throw new Error(r.error);
  return r.zone;
}

/**
 * Check the secret key can read Instance servers in the project and zone, and count the enabled
 * SSH keys in the project (Scaleway installs all of them on every new server).
 */
export async function checkScalewayAccess(
  opts: { secretKey: string; projectId: string; zone: string },
  fetchImpl: FetchLike = fetch
): Promise<{ ok: true; sshKeyCount: number } | { ok: false; message: string }> {
  try {
    const url =
      `${API}/instance/v1/zones/${encodeURIComponent(opts.zone)}/servers` +
      `?project=${encodeURIComponent(opts.projectId)}&per_page=1`;
    const res = await fetchImpl(url, {
      headers: { 'X-Auth-Token': opts.secretKey },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        message:
          `Scaleway rejected the secret key (HTTP ${res.status}) for project ${opts.projectId} in ${opts.zone}. ` +
          'Check scaleway_secret_key, and that the policy on its API key has InstancesFullAccess, BlockStorageFullAccess and SSHKeysFullAccess for the project.',
      };
    }
    if (!res.ok) {
      return { ok: false, message: `Scaleway Instance API returned HTTP ${res.status} listing servers in ${opts.zone}` };
    }
    const keys = await listScalewaySshKeys({ secretKey: opts.secretKey, projectId: opts.projectId }, fetchImpl);
    return { ok: true, sshKeyCount: keys.filter((k) => !k.disabled).length };
  } catch (error) {
    if (error instanceof ScalewayPermissionError) return { ok: false, message: error.message };
    return {
      ok: false,
      message: `Couldn't reach the Scaleway API: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * True when the public Marketplace has an SBS-compatible image for `label` in `zone`. A label the
 * Marketplace doesn't know (HTTP 404) is false; other errors throw.
 */
export async function scalewayImageLabelAvailable(
  label: string,
  zone: string,
  fetchImpl: FetchLike = fetch
): Promise<boolean> {
  const url =
    `${API}/marketplace/v2/local-images?image_label=${encodeURIComponent(label)}` +
    `&zone=${encodeURIComponent(zone)}&type=instance_sbs`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
  if (res.status === 404) return false;
  if (!res.ok) {
    throw new Error(`Scaleway Marketplace API returned HTTP ${res.status} looking up ${label} in ${zone}`);
  }
  const body = (await res.json()) as { local_images?: unknown[] };
  return (body.local_images ?? []).length > 0;
}
