import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBillingStore, type BillingStore } from '../src/cost/billing-store';
import { fetchDigitalOceanBilling } from '../src/cost/billed-digitalocean';
import { fetchVultrBilling } from '../src/cost/billed-vultr';
import { matchLines, unmatchedGaps, type BillingLine } from '../src/cost/billed-match';
import type { Account } from '../src/cost/accounts';
import type { FetchLike } from '../src/providers/snapshots';
import type { LedgerRow, SegmentRow } from '../src/db/resource-ledger';

const TOKEN = 'tok-secret-abcdef-123456';
const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures/cost', n), 'utf8'));
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const now = new Date('2026-11-20T12:00:00Z');

const doAccount: Account = { provider: 'digitalocean', id: 'digitalocean:acct-1', key: { provider: 'digitalocean', token: TOKEN, billing: true } };
const vultrAccount: Account = { provider: 'vultr', id: 'vultr:abc123', key: { provider: 'vultr', token: TOKEN, billing: true } };

function doFetch(calls: string[] = [], status = 200): FetchLike {
  return async (url) => {
    calls.push(url);
    if (status !== 200) return json({ id: 'forbidden' }, status);
    if (url.endsWith('/customers/my/balance')) return json(fx('do-balance.json'));
    if (url.includes('/invoices/preview')) return json(fx('do-preview.json'));
    if (url.includes('/invoices/33333333')) return json(fx('do-invoice-closed.json'));
    if (url.includes('/customers/my/invoices')) return json(fx('do-invoices.json'));
    return json({}, 404);
  };
}

function vultrFetch(calls: string[] = []): FetchLike {
  return async (url) => {
    calls.push(url);
    if (url.endsWith('/v2/account')) return json(fx('vultr-account.json'));
    if (url.includes('/billing/invoices/4011/items')) return json(fx('vultr-items.json'));
    if (url.includes('/billing/invoices')) return json(fx('vultr-invoices.json'));
    return json({}, 404);
  };
}

describe('billed amounts', () => {
  let dir: string;
  let store: BillingStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'billed-'));
    store = openBillingStore(join(dir, 'billing.db'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('do balance becomes a billed monthTotal', async () => {
    const r = await fetchDigitalOceanBilling(doAccount, ['2026-11'], store, doFetch(), now, false);
    expect(r.monthTotal).toEqual({ currency: 'USD', amount: 23.44, source: 'billed', month: '2026-11' });
    expect(r.gaps).toEqual([]);
    expect(r.linesComplete).toEqual(['2026-11']);
    const droplet = r.lines.find((l) => l.product === 'Droplets')!;
    expect(droplet.month).toBe('2026-11');
    expect(droplet.amount).toBe(8);
    expect(droplet.remoteId).toBe('22222222-aaaa-4bbb-8ccc-000000000001');
    expect(droplet.start).toEqual(new Date('2026-11-01T00:00:00Z'));
  });

  it('do 403 gives missing_scope and no lines', async () => {
    const r = await fetchDigitalOceanBilling(doAccount, ['2026-10', '2026-11'], store, doFetch([], 403), now, false);
    expect(r.lines).toEqual([]);
    expect(r.monthTotal).toBeNull();
    expect(r.linesComplete).toEqual([]);
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]!.kind).toBe('missing_scope');
    expect(r.gaps[0]!.fix).toContain('DIGITALOCEAN_BILLING_TOKEN');
    expect(r.gaps[0]!.fix).toContain('billing:read');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('do closed invoice is fetched once and then read from the store', async () => {
    const calls: string[] = [];
    const first = await fetchDigitalOceanBilling(doAccount, ['2026-10'], store, doFetch(calls), now, false);
    const second = await fetchDigitalOceanBilling(doAccount, ['2026-10'], store, doFetch(calls), now, true);
    expect(calls.filter((u) => u.includes('/invoices/33333333'))).toHaveLength(1);
    expect(second.lines).toEqual(first.lines);
    const web = first.lines.find((l) => l.description === 'web-1')!;
    expect(web.remoteId).toBe('2353624');
    expect(web.month).toBe('2026-10');
    expect(web.invoiceId).toBe('33333333-aaaa-4bbb-8ccc-000000000002');
    expect(first.linesComplete).toEqual(['2026-10']);
    expect(JSON.stringify(first)).not.toContain(TOKEN);
  });

  it('do follows only same-origin next links and sends no token elsewhere', async () => {
    const calls: string[] = [];
    const f: FetchLike = async (url) => {
      calls.push(url);
      if (url.includes('/invoices') && !url.includes('page=2')) {
        return json({ invoices: [], links: { pages: { next: 'https://evil.example.com/v2/customers/my/invoices?page=2' } } });
      }
      return json({ invoices: [] });
    };
    await fetchDigitalOceanBilling(doAccount, ['2026-10'], store, f, now, false);
    expect(calls.some((u) => u.includes('evil.example.com'))).toBe(false);
  });

  it('vultr pending_charges becomes monthTotal', async () => {
    const r = await fetchVultrBilling(vultrAccount, ['2026-10', '2026-11'], store, vultrFetch(), now, false);
    expect(r.monthTotal).toEqual({ currency: 'USD', amount: 17.25, source: 'billed', month: '2026-11' });
    const compute = r.lines.find((l) => l.product === 'Cloud Compute')!;
    expect(compute.remoteId).toBeNull();
    expect(compute.amount).toBe(5);
    expect(compute.month).toBe('2026-10');
    expect(compute.invoiceId).toBe('4011');
    expect(r.linesComplete).toEqual(['2026-10']);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('vultr closed invoice is fetched once and then read from the store, also with refresh', async () => {
    const calls: string[] = [];
    const first = await fetchVultrBilling(vultrAccount, ['2026-10'], store, vultrFetch(calls), now, false);
    const second = await fetchVultrBilling(vultrAccount, ['2026-10'], store, vultrFetch(calls), now, true);
    expect(calls.filter((u) => u.includes('/billing/invoices/4011/items'))).toHaveLength(1);
    expect(second.lines).toEqual(first.lines);
    expect(first.lines.length).toBeGreaterThan(0);
  });

  it('vultr current month is never stored as a closed invoice', async () => {
    const calls: string[] = [];
    const r = await fetchVultrBilling(vultrAccount, ['2026-11'], store, vultrFetch(calls), now, false);
    expect(r.lines).toEqual([]);
    expect(calls.some((u) => u.includes('/items'))).toBe(false);
    expect(store.getClosedInvoice(vultrAccount.id, '4011')).toBeNull();
  });

  it('vultr 401 gives rejected_key', async () => {
    const f: FetchLike = async () => json({}, 401);
    const r = await fetchVultrBilling(vultrAccount, ['2026-10'], store, f, now, false);
    expect(r.gaps[0]!.kind).toBe('rejected_key');
    expect(r.lines).toEqual([]);
  });
});

describe('matchLines', () => {
  const line = (o: Partial<BillingLine>): BillingLine => ({
    provider: 'vultr',    invoiceId: 'i1', month: '2026-10', start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-10-31T00:00:00Z'),
    amount: 5, currency: 'USD', remoteId: null, description: '', product: null, ...o,
  });
  const row = (o: Partial<LedgerRow>, segs: Partial<SegmentRow>[] = []): LedgerRow & { segments: SegmentRow[] } => ({
    id: 'L1', project: 'p', environment: 'e', provider: 'vultr', account: null, resourceType: 'instance', remoteId: 'r-1',
    terraformAddress: null, name: null, region: null, createdAt: new Date('2026-09-01T00:00:00Z'), destroyedAt: null, source: 'observed',
    ...o,
    segments: segs.map((s, i) => ({ id: `s${i}`, ledgerId: o.id ?? 'L1', startsAt: new Date('2026-09-01T00:00:00Z'), endsAt: null, priceKey: null, quantity: 1, ...s })) as SegmentRow[],
  });

  it('match by remoteId', () => {
    const l = line({ provider: 'digitalocean', remoteId: '2353624', description: 'whatever', product: 'Droplets' });
    const r = row({ id: 'D1', provider: 'digitalocean', remoteId: '2353624' }, [{}]);
    const m = matchLines([l], [row({ id: 'X' }, [{}]), r]);
    expect(m.matched.get('D1')).toEqual([l]);
    expect(m.unattributed).toEqual([]);
  });

  it('match vultr line by label and date range', () => {
    const l = line({ description: 'Cloud Compute - app-server (1024 MB)', product: 'Cloud Compute' });
    const hit = row({ id: 'V1', name: 'app-server' }, [{ startsAt: new Date('2026-09-01T00:00:00Z'), endsAt: null }]);
    const late = row({ id: 'V2', name: 'app-server' }, [{ startsAt: new Date('2026-12-01T00:00:00Z'), endsAt: null }]);
    const wrongType = row({ id: 'V3', name: 'app-server', resourceType: 'volume' }, [{}]);
    const m = matchLines([l], [late, wrongType, hit]);
    expect(m.matched.get('V1')).toEqual([l]);
    expect(m.matched.has('V2')).toBe(false);
    expect(m.matched.has('V3')).toBe(false);
  });

  it('tax and bandwidth lines are unattributed', () => {
    const tax = line({ description: 'Sales tax', product: 'Tax', amount: 1.2 });
    const bw = line({ description: 'Bandwidth overage', product: 'Bandwidth', amount: 4.5 });
    const zero = line({ description: 'Credit note', product: 'Tax', amount: 0 });
    const m = matchLines([tax, bw, zero], [row({ name: 'app-server' }, [{}])]);
    expect(m.matched.size).toBe(0);
    expect(m.unattributed).toEqual([tax, bw, zero]);
    const gaps = unmatchedGaps(m.unattributed, 'vultr', 'vultr:abc123');
    expect(gaps).toHaveLength(2);
    expect(gaps.every((g) => g.kind === 'unmatched_invoice_line' && g.account === 'vultr:abc123')).toBe(true);
  });

  it('name matches only as a whole token', () => {
    const l = line({ description: 'Cloud Compute - web-10 (1024 MB)', product: 'Cloud Compute' });
    const m = matchLines([l], [row({ id: 'W1', name: 'web-1' }, [{}]), row({ id: 'W10', name: 'web-10' }, [{}])]);
    expect(m.matched.get('W10')).toEqual([l]);
    expect(m.matched.has('W1')).toBe(false);
    const only = matchLines([l], [row({ id: 'W1', name: 'web-1' }, [{}])]);
    expect(only.unattributed).toEqual([l]);
  });

  it('same name in different periods goes to the row whose segment holds the line start', () => {
    const l = line({ description: 'Cloud Compute - app (1024 MB)', product: 'Cloud Compute' });
    const old = row({ id: 'OLD', name: 'app', createdAt: new Date('2026-01-01T00:00:00Z') }, [
      { startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: new Date('2026-10-15T00:00:00Z') },
    ]);
    const next = row({ id: 'NEW', name: 'app', createdAt: new Date('2026-10-15T00:00:00Z') }, [
      { startsAt: new Date('2026-10-15T00:00:00Z'), endsAt: null },
    ]);
    const early = line({ description: 'Cloud Compute - app', product: 'Cloud Compute', start: new Date('2026-10-02T00:00:00Z'), end: new Date('2026-10-20T00:00:00Z') });
    const late = line({ description: 'Cloud Compute - app', product: 'Cloud Compute', start: new Date('2026-10-16T00:00:00Z'), end: new Date('2026-10-31T00:00:00Z') });
    const m = matchLines([early, late], [next, old]);
    expect(m.matched.get('OLD')).toEqual([early]);
    expect(m.matched.get('NEW')).toEqual([late]);
    void l;
  });

  it('ignores ledger rows of another provider', () => {
    const l = line({ description: 'Cloud Compute - app', product: 'Cloud Compute' });
    const m = matchLines([l], [row({ id: 'DO', provider: 'digitalocean', name: 'app' }, [{}])]);
    expect(m.unattributed).toEqual([l]);
  });
});
