/**
 * Vultr block storage types, from `storage.external_volume.block_type`.
 *
 * Vultr sells two: `storage_opt` (HDD) and `high_perf` (NVMe). Regions offer one or both,
 * listed as `block_storage_<type>` in `GET /v2/regions` options (2026-11-03: `mxp` and `syd`
 * offer only `high_perf`, most others only `storage_opt`). Changing the type of an existing
 * volume replaces it.
 */

export const VULTR_BLOCK_TYPES = ['storage_opt', 'high_perf'] as const;
export type VultrBlockType = (typeof VULTR_BLOCK_TYPES)[number];

const LABELS: Record<VultrBlockType, string> = { storage_opt: 'HDD', high_perf: 'NVMe' };

export function vultrBlockTypeLabel(type: VultrBlockType): string {
  return `${type} (${LABELS[type]})`;
}

/** The configured type, `storage_opt` when unset. Throws on any other value. */
export function vultrBlockType(config: any): VultrBlockType {
  const value = config?.infrastructure?.storage?.external_volume?.block_type ?? config?.storage?.external_volume?.block_type;
  if (value === undefined || value === null) return 'storage_opt';
  if ((VULTR_BLOCK_TYPES as readonly unknown[]).includes(value)) return value as VultrBlockType;
  throw new Error(
    `storage.external_volume.block_type is ${JSON.stringify(value)}; use "storage_opt" (HDD) or "high_perf" (NVMe).`
  );
}

/** Block storage types the region offers. Throws when the API can't be read or the region is unknown. */
export async function vultrRegionBlockTypes(
  region: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<VultrBlockType[]> {
  const response = await fetchImpl(`https://api.vultr.com/v2/regions/${encodeURIComponent(region)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Vultr API returned HTTP ${response.status} reading region ${region}`);
  }
  const body = (await response.json()) as { region?: { options?: string[] } };
  const options = body.region?.options ?? [];
  return VULTR_BLOCK_TYPES.filter((t) => options.includes(`block_storage_${t}`));
}

/** Why the region can't hold a volume of this type, or null when it can. */
export function vultrBlockTypeProblem(type: VultrBlockType, region: string, offered: VultrBlockType[]): string | null {
  if (offered.includes(type)) return null;
  if (offered.length === 0) return `Vultr region ${region} has no block storage.`;
  // With two types, a region that lacks this one offers only the other.
  const other = offered[0]!;
  return (
    `Vultr region ${region} doesn't offer ${vultrBlockTypeLabel(type)} block storage. ` +
    `Set storage.external_volume.block_type to "${other}", ${vultrBlockTypeLabel(other)}.`
  );
}

/**
 * Size limits Vultr enforced in `sea` on 2026-11-03: `storage_opt` 40 to 40000 GB (its error
 * message), `high_perf` from 1 GB. The `high_perf` maximum wasn't reached before the account's
 * own limit, so it isn't checked.
 */
const SIZE_LIMITS: Record<VultrBlockType, { min: number; max?: number }> = {
  storage_opt: { min: 40, max: 40000 },
  high_perf: { min: 1 },
};

/** Why Vultr would refuse this size for the type, or null. */
export function vultrBlockSizeProblem(type: VultrBlockType, sizeGb: unknown): string | null {
  const { min, max } = SIZE_LIMITS[type];
  const ok = typeof sizeGb === 'number' && Number.isInteger(sizeGb) && sizeGb >= min && (max === undefined || sizeGb <= max);
  if (ok) return null;
  const range = max === undefined ? `at least ${min} GB` : `between ${min} and ${max} GB`;
  return `storage.external_volume.size_gb is ${String(sizeGb)}; Vultr ${vultrBlockTypeLabel(type)} volumes must be ${range}.`;
}
