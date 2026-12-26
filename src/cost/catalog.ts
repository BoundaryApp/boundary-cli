import type { FetchLike } from '../providers/snapshots';
import { keyFix, type ResolvedKey } from './accounts';
import type { BillingStore } from './billing-store';
import { CatalogFetchError } from './catalog-http';
import { fetchDigitalOceanPrices } from './catalog-digitalocean';
import { fetchHetznerPrices } from './catalog-hetzner';
import { fetchVultrPrices } from './catalog-vultr';
import { fetchScalewayPrices } from './catalog-scaleway';
import type { CostProvider, Currency, Gap } from './types';

/** Prices are before tax. Volume, snapshot and block prices are per GB. */
export interface Price {
  currency: Currency;
  hourly: number;
  monthly: number;
}

/** Keyed by the full price key, e.g. `hetzner:server:cx22:fsn1`. */
export type PriceTable = Record<string, Price>;

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const FETCHERS: Record<CostProvider, (token: string, fetchFn: FetchLike) => Promise<PriceTable>> = {
  hetzner: fetchHetznerPrices,
  vultr: fetchVultrPrices,
  digitalocean: fetchDigitalOceanPrices,
  scaleway: fetchScalewayPrices,
};

export async function loadCatalog(
  provider: CostProvider,
  store: BillingStore,
  key: ResolvedKey | null,
  fetchFn: FetchLike,
  now: Date,
  refresh: boolean
): Promise<{ table: PriceTable | null; gap?: Gap }> {
  const stored = store.catalogFor(provider, now);
  const latest = store.latestCatalogDate(provider);
  const fresh = latest !== null && now.getTime() - latest.getTime() < MAX_AGE_MS;
  if (stored && fresh && !refresh) return { table: stored };

  const age = latest ? ` Using prices fetched ${latest.toISOString().slice(0, 10)}.` : ' No stored prices.';
  if (!key) {
    return {
      table: stored,
      gap: {
        kind: 'missing_key',
        provider,
        message: `No ${provider} key to fetch prices.${age}`,
        fix: keyFix(provider),
      },
    };
  }

  try {
    const table = await FETCHERS[provider](key.token, fetchFn);
    store.putCatalog(provider, now, table);
    return { table };
  } catch (err) {
    const kind = err instanceof CatalogFetchError ? err.kind : 'provider_unreachable';
    const base = err instanceof CatalogFetchError ? err.message : `Could not read ${provider} prices.`;
    return { table: stored, gap: { kind, provider, message: `${base}${age}`, fix: keyFix(provider) } };
  }
}
