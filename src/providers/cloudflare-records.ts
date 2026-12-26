/**
 * Cloudflare A and AAAA records that point at a server's addresses, found in every zone the token
 * can read, for `archive --host --destroy`. A released IP can go to another customer, so records
 * pointing at it go with the server. CNAMEs are left alone: they name a host, not an address.
 */
import { requestJson, type FetchLike } from './snapshots';

const BASE = 'https://api.cloudflare.com/client/v4';

export interface AddressRecord {
  zoneId: string;
  zoneName: string;
  id: string;
  type: 'A' | 'AAAA';
  name: string;
  content: string;
  proxied: boolean;
}

interface Page<T> {
  result?: T[];
  result_info?: { total_pages?: number };
}

async function allPages<T>(fetchFn: FetchLike, label: string, url: (page: number) => string, token: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const body = (await requestJson(fetchFn, label, url(page), token)) as Page<T>;
    out.push(...(body.result ?? []));
    const total = body.result_info?.total_pages ?? 1;
    if (page >= total || (body.result ?? []).length === 0) return out;
  }
}

/** Records whose content equals one of the addresses exactly, proxied or not. */
export async function findRecordsByAddress(token: string, addresses: string[], fetchFn: FetchLike = fetch): Promise<AddressRecord[]> {
  const zones = await allPages<{ id: string; name: string }>(
    fetchFn,
    'Cloudflare zone list',
    (page) => `${BASE}/zones?per_page=50&page=${page}`,
    token
  );
  const found: AddressRecord[] = [];
  for (const zone of zones) {
    for (const address of addresses) {
      const type = address.includes(':') ? 'AAAA' : 'A';
      const rows = await allPages<{ id: string; type: string; name: string; content: string; proxied?: boolean }>(
        fetchFn,
        `Cloudflare ${type} records in ${zone.name}`,
        (page) => `${BASE}/zones/${zone.id}/dns_records?type=${type}&content=${encodeURIComponent(address)}&per_page=100&page=${page}`,
        token
      );
      for (const r of rows) {
        // The content filter is the API's; check it here too, so only exact matches are deleted.
        if (r.type !== type || r.content !== address) continue;
        found.push({ zoneId: zone.id, zoneName: zone.name, id: r.id, type, name: r.name, content: r.content, proxied: Boolean(r.proxied) });
      }
    }
  }
  return found;
}

/**
 * Delete one record if it still has the type and content the plan found. A record that is
 * already gone counts as deleted; one repointed since the plan is left alone.
 */
export async function deleteAddressRecord(token: string, r: AddressRecord, fetchFn: FetchLike = fetch): Promise<'deleted' | 'gone' | 'changed'> {
  const url = `${BASE}/zones/${r.zoneId}/dns_records/${r.id}`;
  const current = (await requestJson(fetchFn, `Cloudflare read ${r.type} ${r.name}`, url, token, { allowNotFound: true })) as {
    result?: { type?: string; content?: string };
  };
  if (!current.result) return 'gone';
  if (current.result.type !== r.type || current.result.content !== r.content) return 'changed';
  await requestJson(fetchFn, `Cloudflare delete ${r.type} ${r.name}`, `${BASE}/zones/${r.zoneId}/dns_records/${r.id}`, token, {
    method: 'DELETE',
    allowNotFound: true,
  });
  return 'deleted';
}
