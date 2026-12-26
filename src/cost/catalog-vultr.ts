import type { FetchLike } from '../providers/snapshots';
import type { PriceTable } from './catalog';
import { CatalogFetchError, getJson, num } from './catalog-http';

const API = 'https://api.vultr.com/v2';

// Vultr bills hourly up to 672 hours a month for non-GPU products
// (https://docs.vultr.com/support/platform/billing/how-am-i-billed-for-my-servers, checked 2026-11-20),
// so per-GB hourly rates below are monthly / 672.
const HOURS_PER_MONTH = 672;

/** USD per GB per month by block_type. */
// UNVERIFIED 2026-11-20: https://www.vultr.com/products/block-storage/ unreachable (HTTP 403); values from memory of Vultr's published pricing.
const BLOCK_GB_MONTHLY: Record<string, number> = { high_perf: 0.1, storage_opt: 0.05 };
// checked 2026-11-20 https://docs.vultr.com/support/platform/billing/does-vultr-charge-for-stored-snapshots
const SNAPSHOT_GB_MONTHLY = 0.05;
// UNVERIFIED 2026-11-20: https://www.vultr.com/pricing/ unreachable (HTTP 403); value from memory of Vultr's published pricing.
const RESERVED_IP_MONTHLY = 3;

export async function fetchVultrPrices(token: string, fetchFn: FetchLike): Promise<PriceTable> {
  const out: PriceTable = {};
  const regions = new Set<string>();
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const url = `${API}/plans?per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const body = await getJson(fetchFn, 'vultr', url, token);
    if (!Array.isArray(body?.plans)) throw new CatalogFetchError('provider_unreachable', 'vultr returned an unexpected plans response.');
    for (const plan of body.plans) {
      const hourly = num(plan?.hourly_cost);
      const monthly = num(plan?.monthly_cost);
      if (!plan?.id || hourly === null || monthly === null) continue;
      for (const region of plan.locations ?? []) {
        regions.add(region);
        // location_cost holds per-region overrides (e.g. higher prices in sao).
        const o = plan.location_cost?.[region];
        out[`vultr:instance:${plan.id}:${region}`] = {
          currency: 'USD',
          hourly: num(o?.hourly_cost) ?? hourly,
          monthly: num(o?.monthly_cost) ?? monthly,
        };
      }
    }
    cursor = body?.meta?.links?.next ?? '';
    if (!cursor) break;
  }
  for (const region of regions) {
    for (const [type, monthly] of Object.entries(BLOCK_GB_MONTHLY)) {
      out[`vultr:block:${type}:${region}`] = { currency: 'USD', hourly: monthly / HOURS_PER_MONTH, monthly };
    }
    out[`vultr:snapshot:gb:${region}`] = { currency: 'USD', hourly: SNAPSHOT_GB_MONTHLY / HOURS_PER_MONTH, monthly: SNAPSHOT_GB_MONTHLY };
    out[`vultr:reserved_ip:ip:${region}`] = { currency: 'USD', hourly: RESERVED_IP_MONTHLY / HOURS_PER_MONTH, monthly: RESERVED_IP_MONTHLY };
  }
  return out;
}
