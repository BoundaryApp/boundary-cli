import { describe, it, expect } from 'vitest';
import { findRecordsByAddress, deleteAddressRecord, type AddressRecord } from '../src/providers/cloudflare-records';

const TOKEN = 'cf-secret-token-123';

type Route = (url: URL, init?: RequestInit) => { status: number; body: unknown } | undefined;

function fakeFetch(routes: Route[]) {
  const calls: Array<{ method: string; url: string }> = [];
  const fn = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push({ method: init?.method ?? 'GET', url });
    for (const r of routes) {
      const hit = r(u, init);
      if (hit) return new Response(JSON.stringify(hit.body), { status: hit.status });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ message: `no route ${url}` }] }), { status: 404 });
  };
  return { fn, calls };
}

const zonesPage = (u: URL) => {
  if (u.pathname !== '/client/v4/zones') return undefined;
  const page = Number(u.searchParams.get('page') ?? '1');
  const result = page === 1 ? [{ id: 'z1', name: 'tidepool.example' }] : [{ id: 'z2', name: 'example.com' }];
  return { status: 200, body: { success: true, result, result_info: { page, total_pages: 2 } } };
};

const records: Record<string, Array<Record<string, unknown>>> = {
  z1: [
    { id: 'r1', type: 'A', name: 'api.tidepool.example', content: '203.0.113.48', proxied: false },
    { id: 'r2', type: 'A', name: 'other.tidepool.example', content: '10.0.0.9', proxied: false },
    { id: 'r3', type: 'CNAME', name: 'www.tidepool.example', content: 'api.tidepool.example', proxied: false },
  ],
  z2: [{ id: 'r4', type: 'AAAA', name: 'v6.example.com', content: '2001:db8::1', proxied: true }],
};

const dnsRecords = (u: URL) => {
  const m = /^\/client\/v4\/zones\/(z\d)\/dns_records$/.exec(u.pathname);
  if (!m) return undefined;
  const type = u.searchParams.get('type');
  const content = u.searchParams.get('content');
  const result = (records[m[1]!] ?? []).filter((r) => (!type || r['type'] === type) && (!content || r['content'] === content));
  return { status: 200, body: { success: true, result, result_info: { page: 1, total_pages: 1 } } };
};

describe('findRecordsByAddress', () => {
  it('finds A and AAAA records for the addresses in every zone', async () => {
    const { fn } = fakeFetch([zonesPage, dnsRecords]);
    const found = await findRecordsByAddress(TOKEN, ['203.0.113.48', '2001:db8::1'], fn);
    expect(found).toEqual<AddressRecord[]>([
      { zoneId: 'z1', zoneName: 'tidepool.example', id: 'r1', type: 'A', name: 'api.tidepool.example', content: '203.0.113.48', proxied: false },
      { zoneId: 'z2', zoneName: 'example.com', id: 'r4', type: 'AAAA', name: 'v6.example.com', content: '2001:db8::1', proxied: true },
    ]);
  });

  it('keeps the token out of error messages', async () => {
    const { fn } = fakeFetch([
      () => ({ status: 403, body: { success: false, errors: [{ message: `bad token ${TOKEN}` }] } }),
    ]);
    const err = await findRecordsByAddress(TOKEN, ['203.0.113.48'], fn).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
  });
});

describe('deleteAddressRecord', () => {
  const rec: AddressRecord = { zoneId: 'z1', zoneName: 'tidepool.example', id: 'r1', type: 'A', name: 'api.tidepool.example', content: '203.0.113.48', proxied: false };

  it('deletes the record', async () => {
    const { fn, calls } = fakeFetch([
      (u, init) => ((init?.method ?? 'GET') === 'GET' && u.pathname === '/client/v4/zones/z1/dns_records/r1' ? { status: 200, body: { success: true, result: rec } } : undefined),
      (u, init) => (init?.method === 'DELETE' && u.pathname === '/client/v4/zones/z1/dns_records/r1' ? { status: 200, body: { success: true, result: { id: 'r1' } } } : undefined),
    ]);
    await deleteAddressRecord(TOKEN, rec, fn);
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([{ method: 'DELETE', url: 'https://api.cloudflare.com/client/v4/zones/z1/dns_records/r1' }]);
  });

  it('leaves a record alone that now points somewhere else', async () => {
    const { fn, calls } = fakeFetch([
      (u, init) =>
        (init?.method ?? 'GET') === 'GET' && u.pathname === '/client/v4/zones/z1/dns_records/r1'
          ? { status: 200, body: { success: true, result: { ...rec, content: '198.51.100.4' } } }
          : undefined,
    ]);
    await expect(deleteAddressRecord(TOKEN, rec, fn)).resolves.toBe('changed');
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
  });

  it('treats a record that is already gone as deleted', async () => {
    const { fn } = fakeFetch([]);
    await expect(deleteAddressRecord(TOKEN, rec, fn)).resolves.toBe('gone');
  });
});
