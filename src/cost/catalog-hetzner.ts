import type { FetchLike } from '../providers/snapshots';
import type { PriceTable } from './catalog';
import { CatalogFetchError, getJson, num } from './catalog-http';
import type { Currency } from './types';

const API = 'https://api.hetzner.cloud/v1';

// Snapshots and volumes are billed per GB per month, pro rata for part of a month
// (https://docs.hetzner.com/cloud/billing/faq/, checked 2026-11-20). The API gives only a
// monthly rate, so the hourly rate is monthly / 720 and a 30-day month reaches the cap.
const HOURS_PER_MONTH = 720;

async function pages(token: string, fetchFn: FetchLike, path: string, field: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = await getJson(fetchFn, 'hetzner', `${API}${path}?per_page=50&page=${page}`, token);
    const items = body?.[field];
    if (!Array.isArray(items)) throw new CatalogFetchError('provider_unreachable', `hetzner returned an unexpected ${path} response.`);
    out.push(...items);
    if (!body?.meta?.pagination?.next_page) break;
  }
  return out;
}

export async function fetchHetznerPrices(token: string, fetchFn: FetchLike): Promise<PriceTable> {
  const pricing = (await getJson(fetchFn, 'hetzner', `${API}/pricing`, token))?.pricing;
  const currency = pricing?.currency as Currency;
  if (currency !== 'EUR' && currency !== 'USD') {
    throw new CatalogFetchError('provider_unreachable', 'hetzner returned an unexpected pricing response.');
  }
  const out: PriceTable = {};
  const locations = new Set<string>();

  for (const st of await pages(token, fetchFn, '/server_types', 'server_types')) {
    for (const p of st?.prices ?? []) {
      const hourly = num(p?.price_hourly?.net);
      const monthly = num(p?.price_monthly?.net);
      if (!st?.name || !p?.location || hourly === null || monthly === null) continue;
      locations.add(p.location);
      out[`hetzner:server:${st.name}:${p.location}`] = { currency, hourly, monthly };
    }
  }

  const perGb = (net: unknown, kind: string, plan: string) => {
    const monthly = num(net);
    if (monthly === null) return;
    for (const loc of locations) out[`hetzner:${kind}:${plan}:${loc}`] = { currency, hourly: monthly / HOURS_PER_MONTH, monthly };
  };
  perGb(pricing?.volume?.price_per_gb_month?.net, 'volume', 'gb');
  perGb(pricing?.image?.price_per_gb_month?.net, 'snapshot', 'gb');

  // Floating IPv4 per location; the global floating_ip price covers locations not listed.
  const globalIp = num(pricing?.floating_ip?.price_monthly?.net);
  const ipv4 = (pricing?.floating_ips ?? []).find((f: any) => f?.type === 'ipv4');
  const listed = new Set<string>();
  for (const p of ipv4?.prices ?? []) {
    const monthly = num(p?.price_monthly?.net);
    if (!p?.location || monthly === null) continue;
    listed.add(p.location);
    out[`hetzner:reserved_ip:ip:${p.location}`] = { currency, hourly: monthly / HOURS_PER_MONTH, monthly };
  }
  if (globalIp !== null) {
    for (const loc of locations) {
      if (!listed.has(loc)) out[`hetzner:reserved_ip:ip:${loc}`] = { currency, hourly: globalIp / HOURS_PER_MONTH, monthly: globalIp };
    }
  }
  return out;
}
