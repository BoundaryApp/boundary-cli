import type { FetchLike } from '../providers/snapshots';
import type { GapKind } from './types';

/** A catalog fetch failure. The message never carries the token or provider error text. */
export class CatalogFetchError extends Error {
  constructor(public kind: GapKind, message: string) {
    super(message);
    this.name = 'CatalogFetchError';
  }
}

export interface GetJsonOptions {
  /** What is being fetched, for messages ("prices" by default). */
  what?: string;
  /** Gap kind for HTTP 403; 401 is always rejected_key. */
  forbiddenKind?: GapKind;
  /** Public endpoint: send no Authorization header. */
  noAuth?: boolean;
}

export async function getJson(
  fetchFn: FetchLike,
  provider: string,
  url: string,
  token: string,
  opts: GetJsonOptions = {}
): Promise<any> {
  const what = opts.what ?? 'prices';
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: opts.noAuth ? {} : { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new CatalogFetchError('provider_unreachable', `Could not reach ${provider} to fetch ${what}.`);
  }
  if (res.status === 403 && opts.forbiddenKind) {
    throw new CatalogFetchError(opts.forbiddenKind, `${provider} denied access to ${what} (HTTP 403).`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new CatalogFetchError('rejected_key', `${provider} rejected the billing key (HTTP ${res.status}).`);
  }
  if (res.status === 429) {
    throw new CatalogFetchError('rate_limited', `${provider} rate-limited the ${what} fetch.`);
  }
  if (!res.ok) {
    throw new CatalogFetchError('provider_unreachable', `${provider} ${what} fetch failed (HTTP ${res.status}).`);
  }
  try {
    return await res.json();
  } catch {
    throw new CatalogFetchError('provider_unreachable', `${provider} returned an unreadable ${what} response.`);
  }
}

export function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * Fetches up to 20 pages. `nextUrl` returns the next page's URL from a body, or null to stop;
 * it is responsible for refusing links that leave the provider's origin.
 */
export async function getPages(
  fetchFn: FetchLike,
  provider: string,
  firstUrl: string,
  token: string,
  nextUrl: (body: any) => string | null,
  opts: GetJsonOptions = {}
): Promise<any[]> {
  const bodies: any[] = [];
  let url: string | null = firstUrl;
  for (let page = 0; url && page < 20; page++) {
    const body: any = await getJson(fetchFn, provider, url, token, opts);
    bodies.push(body);
    url = nextUrl(body);
  }
  return bodies;
}
