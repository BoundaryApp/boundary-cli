import type { FetchLike } from '../providers/snapshots';
import type { PriceTable } from './catalog';
import { CatalogFetchError, getJson, num } from './catalog-http';

const API = 'https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products';
const PAGE_SIZE = 100;
// Monthly figures are hourly * 730. "Instances are billed per hour" (Scaleway docs,
// understanding-instance-pricing, checked 2026-11-24); no monthly cap is documented.
const HOURS_PER_MONTH = 730;

/** Block SKU → price key plan. Volume IOPS tiers match scaleway_block_volume `iops`. */
const BLOCK_SKUS: Record<string, { kind: string; plan: string }> = {
  'volume-low-latency-5k': { kind: 'volume', plan: 'sbs_5000' },
  'volume-low-latency-15k': { kind: 'volume', plan: 'sbs_15000' },
  snapshot: { kind: 'snapshot', plan: 'gb' },
};

/**
 * Prices from Scaleway's public product catalog, which needs no key (`token` is ignored and never
 * sent). Reads pages until one comes back short of PAGE_SIZE: the catalog holds about 1000 products.
 *
 * Instances are per hour. Block volumes and snapshots are listed per GB with no time unit;
 * UNVERIFIED 2026-11-24: read as per GB per hour until a real invoice confirms it. The zonal
 * flexible IPv4 is listed per IP; read as per hour as well.
 */
export async function fetchScalewayPrices(_token: string, fetchFn: FetchLike): Promise<PriceTable> {
  const products: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = await getJson(fetchFn, 'scaleway', `${API}?page_size=${PAGE_SIZE}&page=${page}`, '', { noAuth: true });
    const items = body?.products;
    if (!Array.isArray(items)) throw new CatalogFetchError('provider_unreachable', 'scaleway returned an unexpected catalog response.');
    products.push(...items);
    if (items.length < PAGE_SIZE) break;
  }

  const out: PriceTable = {};
  for (const p of products) {
    const zone = p?.locality?.zone;
    const retail = p?.price?.retail_price;
    if (typeof zone !== 'string' || !zone || !retail) continue;
    const units = num(retail.units ?? 0);
    const nanos = num(retail.nanos ?? 0);
    if (units === null || nanos === null) continue;
    const hourly = units + nanos / 1e9;
    const sku: string = typeof p?.sku === 'string' ? p.sku : '';
    const unit = p?.unit_of_measure?.unit;

    let key: string | null = null;
    if (sku.startsWith('/instance/server/') && p?.properties?.instance && unit === 'hour' && typeof p?.product === 'string') {
      key = `scaleway:server:${p.product.toUpperCase()}:${zone}`;
    } else if (sku.startsWith('/storage/block/') && unit === 'gigabyte') {
      const block = BLOCK_SKUS[sku.split('/')[3] ?? ''];
      if (block) key = `scaleway:${block.kind}:${block.plan}:${zone}`;
    } else if (sku === `/network/ipam/ipv4/${zone}` && unit === 'ip') {
      key = `scaleway:reserved_ip:ip:${zone}`;
    }
    if (!key) continue;
    if (retail.currency_code !== 'EUR') {
      throw new CatalogFetchError('provider_unreachable', `scaleway listed ${sku} in ${String(retail.currency_code)}, not EUR.`);
    }
    out[key] = { currency: 'EUR', hourly, monthly: hourly * HOURS_PER_MONTH };
  }
  return out;
}
