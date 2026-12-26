import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBillingStore, type BillingStore } from '../src/cost/billing-store';
import { loadCatalog, type PriceTable } from '../src/cost/catalog';
import { fetchHetznerPrices } from '../src/cost/catalog-hetzner';
import { fetchVultrPrices } from '../src/cost/catalog-vultr';
import { fetchDigitalOceanPrices } from '../src/cost/catalog-digitalocean';
import { fetchScalewayPrices } from '../src/cost/catalog-scaleway';
import { CatalogFetchError } from '../src/cost/catalog-http';
import type { ResolvedKey } from '../src/cost/accounts';
import type { FetchLike } from '../src/providers/snapshots';

const TOKEN = 'tok-secret-abcdef-123456';
const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures/cost', n), 'utf8'));
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

const hetznerFetch: FetchLike = async (url) =>
  json(url.includes('/pricing') ? fx('pricing-hetzner.json').pricing : fx('pricing-hetzner.json').server_types);
const vultrFetch: FetchLike = async () => json(fx('pricing-vultr.json'));
const doFetch: FetchLike = async () => json(fx('pricing-digitalocean.json'));

describe('price catalogs', () => {
  it('parses hetzner pricing fixture to keys like hetzner:server:cx22:fsn1', async () => {
    const t = await fetchHetznerPrices(TOKEN, hetznerFetch);
    expect(t['hetzner:server:cx22:fsn1']).toEqual({ currency: 'EUR', hourly: 0.0063, monthly: 3.79 });
    expect(t['hetzner:server:cx22:nbg1']).toBeDefined();
    expect(t['hetzner:volume:gb:fsn1']!.monthly).toBe(0.044);
    expect(t['hetzner:snapshot:gb:nbg1']!.monthly).toBe(0.0119);
    expect(t['hetzner:reserved_ip:ip:fsn1']!.monthly).toBe(3.1);
    expect(t['hetzner:reserved_ip:ip:nbg1']!.monthly).toBe(3);
  });

  it('parses vultr plans fixture', async () => {
    const t = await fetchVultrPrices(TOKEN, vultrFetch);
    expect(t['vultr:instance:vc2-1c-1gb:ewr']).toEqual({ currency: 'USD', hourly: 0.007, monthly: 5 });
    expect(t['vultr:instance:vc2-1c-1gb:sao']).toEqual({ currency: 'USD', hourly: 0.01, monthly: 7.5 });
    expect(t['vultr:instance:vc2-2c-4gb:sao']).toBeUndefined();
    expect(t['vultr:block:high_perf:ewr']!.currency).toBe('USD');
    expect(t['vultr:snapshot:gb:sao']!.monthly).toBe(0.05);
  });

  it('parses digitalocean sizes fixture', async () => {
    const t = await fetchDigitalOceanPrices(TOKEN, doFetch);
    expect(t['digitalocean:droplet:s-1vcpu-1gb:fra1']).toEqual({ currency: 'USD', hourly: 0.00893, monthly: 6 });
    expect(t['digitalocean:volume:gb:fra1']!.monthly).toBe(0.1);
    expect(t['digitalocean:snapshot:gb:nyc1']!.monthly).toBe(0.06);
  });
});

describe('scaleway public catalog', () => {
  const instance = (product: string, zone: string, nanos: number, unit = 'hour', currency = 'EUR') => ({
    sku: `/instance/server/${product.toLowerCase()}/${zone}`,
    product_category: 'Instance',
    product,
    locality: { zone },
    price: { retail_price: { currency_code: currency, units: 0, nanos } },
    properties: { instance: { range: product.split('-')[0] } },
    unit_of_measure: { unit, size: 1 },
  });
  const block = (sku: string, zone: string, nanos: number) => ({
    sku: `/storage/block/${sku}/${zone}`,
    product_category: 'Block Storage',
    product: sku,
    locality: { zone },
    price: { retail_price: { currency_code: 'EUR', units: 0, nanos } },
    properties: { block_storage: {} },
    unit_of_measure: { unit: 'gigabyte', size: 1 },
  });
  const ip = (zone: string) => ({
    sku: `/network/ipam/ipv4/${zone}`,
    product_category: 'IPAM',
    product: 'Zonal Flexible IPv4',
    locality: { zone },
    price: { retail_price: { currency_code: 'EUR', units: 0, nanos: 5_000_000 } },
    unit_of_measure: { unit: 'ip', size: 1 },
  });
  const filler = (n: number) => Array.from({ length: n }, (_, i) => instance(`GP1-F${i}`, 'nl-ams-1', 1_000_000));

  function pagedFetch(pages: unknown[][]) {
    const urls: string[] = [];
    const fn: FetchLike = async (url) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return json({ products: pages[page - 1] ?? [], total_count: pages.flat().length });
    };
    return { fn, urls };
  }

  it('reads pages until one comes back short, and keys servers, volumes, snapshots and IPs by zone', async () => {
    const { fn, urls } = pagedFetch([
      [...filler(97), instance('PLAY2-PICO', 'fr-par-1', 14_280_000), block('volume-low-latency-5k', 'fr-par-1', 129_999), ip('fr-par-1')],
      [block('volume-low-latency-15k', 'fr-par-1', 177_000), block('snapshot', 'fr-par-1', 49_000), instance('PRO2-XS', 'fr-par-2', 112_200_000)],
    ]);
    const t = await fetchScalewayPrices('ignored', fn);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe('https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?page_size=100&page=1');
    expect(t['scaleway:server:PLAY2-PICO:fr-par-1']).toEqual({ currency: 'EUR', hourly: 0.01428, monthly: 0.01428 * 730 });
    expect(t['scaleway:server:PRO2-XS:fr-par-2']!.hourly).toBe(0.1122);
    expect(t['scaleway:volume:sbs_5000:fr-par-1']!.hourly).toBe(0.000129999);
    expect(t['scaleway:volume:sbs_15000:fr-par-1']!.hourly).toBe(0.000177);
    expect(t['scaleway:snapshot:gb:fr-par-1']!.hourly).toBe(0.000049);
    expect(t['scaleway:reserved_ip:ip:fr-par-1']).toEqual({ currency: 'EUR', hourly: 0.005, monthly: 0.005 * 730 });
  });

  it('sends no credential to the public catalog', async () => {
    const inits: (RequestInit | undefined)[] = [];
    await fetchScalewayPrices(TOKEN, async (_u, init) => { inits.push(init); return json({ products: [] }); });
    expect(JSON.stringify(inits)).not.toContain(TOKEN);
  });

  it('skips products not billed per hour', async () => {
    const { fn } = pagedFetch([[instance('PLAY2-NANO', 'fr-par-1', 27_540_000, 'minute')]]);
    expect(await fetchScalewayPrices('x', fn)).toEqual({});
  });

  it('refuses a non-EUR price', async () => {
    const { fn } = pagedFetch([[instance('PLAY2-NANO', 'fr-par-1', 27_540_000, 'hour', 'USD')]]);
    const err = await fetchScalewayPrices('x', fn).catch((e) => e);
    expect(err).toBeInstanceOf(CatalogFetchError);
    expect(err.kind).toBe('provider_unreachable');
  });
});

describe('loadCatalog and billing store', () => {
  let dir: string;
  let store: BillingStore;
  const key: ResolvedKey = { provider: 'vultr', token: TOKEN, billing: true };
  const now = new Date('2026-11-20T12:00:00Z');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'billing-'));
    store = openBillingStore(join(dir, 'billing.db'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the stored table and returns a gap when the fetch fails', async () => {
    const stored: PriceTable = { 'vultr:instance:x:ewr': { currency: 'USD', hourly: 1, monthly: 2 } };
    store.putCatalog('vultr', new Date('2026-11-01T00:00:00Z'), stored);
    const failing: FetchLike = async () => { throw new Error(`boom ${TOKEN}`); };
    const r = await loadCatalog('vultr', store, key, failing, now, false);
    expect(r.table).toEqual(stored);
    expect(r.gap?.kind).toBe('provider_unreachable');
    expect(JSON.stringify(r.gap)).not.toContain(TOKEN);
    expect(JSON.stringify(r.gap)).not.toContain('boom');
  });

  it('maps 401 and 429 to rejected_key and rate_limited', async () => {
    const r1 = await loadCatalog('vultr', store, key, async () => json({}, 401), now, false);
    expect(r1.table).toBeNull();
    expect(r1.gap?.kind).toBe('rejected_key');
    const r2 = await loadCatalog('vultr', store, key, async () => json({}, 429), now, false);
    expect(r2.gap?.kind).toBe('rate_limited');
  });

  it('returns a stored table with a gap and no fetch when there is no key', async () => {
    store.putCatalog('vultr', new Date('2026-11-01T00:00:00Z'), { a: { currency: 'USD', hourly: 1, monthly: 2 } });
    let calls = 0;
    const r = await loadCatalog('vultr', store, null, async () => { calls++; return json({}); }, now, false);
    expect(calls).toBe(0);
    expect(r.table).not.toBeNull();
    expect(r.gap?.kind).toBe('missing_key');
    const none = await loadCatalog('hetzner', store, null, async () => json({}), now, false);
    expect(none.table).toBeNull();
  });

  it('fetches and stores when stale, reuses within 24 h, refetches on refresh', async () => {
    let calls = 0;
    const f: FetchLike = async () => { calls++; return json(fx('pricing-vultr.json')); };
    const r1 = await loadCatalog('vultr', store, key, f, now, false);
    expect(r1.gap).toBeUndefined();
    expect(Object.keys(r1.table!).length).toBeGreaterThan(0);
    await loadCatalog('vultr', store, key, f, new Date(now.getTime() + 3600_000), false);
    expect(calls).toBe(1);
    await loadCatalog('vultr', store, key, f, new Date(now.getTime() + 3600_000), true);
    expect(calls).toBe(2);
    await loadCatalog('vultr', store, key, f, new Date(now.getTime() + 25 * 3600_000), false);
    expect(calls).toBe(3);
  });

  it('catalogFor picks the snapshot nearest the date', () => {
    const mk = (n: number): PriceTable => ({ k: { currency: 'EUR', hourly: n, monthly: n } });
    store.putCatalog('hetzner', new Date('2026-09-01T00:00:00Z'), mk(1));
    store.putCatalog('hetzner', new Date('2026-11-01T00:00:00Z'), mk(2));
    expect(store.catalogFor('hetzner', new Date('2026-09-10T00:00:00Z'))!['k']!.hourly).toBe(1);
    expect(store.catalogFor('hetzner', new Date('2026-10-25T00:00:00Z'))!['k']!.hourly).toBe(2);
    expect(store.catalogFor('hetzner', new Date('2026-01-01T00:00:00Z'))!['k']!.hourly).toBe(2);
    expect(store.catalogFor('vultr', now)).toBeNull();
  });

  it('cached value expires after maxAge', () => {
    store.putCached('bal', { a: 1 }, now);
    expect(store.getCached('bal', 3600_000, new Date(now.getTime() + 1000))).toEqual({ a: 1 });
    expect(store.getCached('bal', 3600_000, new Date(now.getTime() + 3600_001))).toBeNull();
  });

  it('closed invoices never expire', () => {
    store.putClosedInvoice('acct', 'inv1', { lines: [1] });
    expect(store.getClosedInvoice('acct', 'inv1')).toEqual({ lines: [1] });
    expect(store.getClosedInvoice('acct', 'inv2')).toBeNull();
  });
});
