import type { FetchLike } from '../providers/snapshots';
import type { PriceTable } from './catalog';
import { CatalogFetchError, getJson, num } from './catalog-http';

const API = 'https://api.digitalocean.com/v2';

// Volume and snapshot docs give a monthly rate with hourly accrual and no hourly figure, so
// hourly = monthly / 672 (DigitalOcean's usual 672-hour month); estimate.ts caps these at monthly.
const HOURS_PER_MONTH = 672;
// checked 2026-11-20 https://docs.digitalocean.com/products/volumes/details/pricing/
const VOLUME_GB_MONTHLY = 0.1;
// checked 2026-11-20 https://docs.digitalocean.com/products/snapshots/details/pricing/
const SNAPSHOT_GB_MONTHLY = 0.06;
// checked 2026-11-20 https://docs.digitalocean.com/products/networking/reserved-ips/details/pricing/ ($5.00 a month, $0.01 an hour, unassigned only)
const RESERVED_IP_MONTHLY = 5;
const RESERVED_IP_HOURLY = 0.01;

export async function fetchDigitalOceanPrices(token: string, fetchFn: FetchLike): Promise<PriceTable> {
  const out: PriceTable = {};
  const regions = new Set<string>();
  let url: string | null = `${API}/sizes?per_page=200`;
  for (let page = 0; url && page < 20; page++) {
    const body: any = await getJson(fetchFn, 'digitalocean', url, token);
    if (!Array.isArray(body?.sizes)) throw new CatalogFetchError('provider_unreachable', 'digitalocean returned an unexpected sizes response.');
    for (const size of body.sizes) {
      const hourly = num(size?.price_hourly);
      const monthly = num(size?.price_monthly);
      if (!size?.slug || hourly === null || monthly === null) continue;
      for (const region of size.regions ?? []) {
        regions.add(region);
        out[`digitalocean:droplet:${size.slug}:${region}`] = { currency: 'USD', hourly, monthly };
      }
    }
    const next: unknown = body?.links?.pages?.next;
    url = typeof next === 'string' && next.startsWith(`${API}/`) ? next : null;
  }
  for (const region of regions) {
    out[`digitalocean:volume:gb:${region}`] = { currency: 'USD', hourly: VOLUME_GB_MONTHLY / HOURS_PER_MONTH, monthly: VOLUME_GB_MONTHLY };
    out[`digitalocean:snapshot:gb:${region}`] = { currency: 'USD', hourly: SNAPSHOT_GB_MONTHLY / HOURS_PER_MONTH, monthly: SNAPSHOT_GB_MONTHLY };
    out[`digitalocean:reserved_ip:ip:${region}`] = { currency: 'USD', hourly: RESERVED_IP_HOURLY, monthly: RESERVED_IP_MONTHLY };
  }
  return out;
}
