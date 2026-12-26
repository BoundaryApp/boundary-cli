import { describe, it, expect } from 'vitest';
import { accountKey, buildReport } from '../src/cost/report';
import type { AccountBilling, BillingLine } from '../src/cost/billed-match';
import type { PriceTable } from '../src/cost/catalog';
import type { LedgerRow, SegmentRow } from '../src/db/resource-ledger';

type Row = LedgerRow & { segments: SegmentRow[] };
const now = new Date('2026-11-20T00:00:00Z');

let n = 0;
function row(o: Partial<LedgerRow>, segs: Partial<SegmentRow>[] = [{}]): Row {
  const id = o.id ?? `L${++n}`;
  const createdAt = o.createdAt ?? new Date('2026-11-10T00:00:00Z');
  return {
    id, project: 'atlas', environment: 'production', provider: 'hetzner', account: 'hetzner:aaa',
    resourceType: 'instance', remoteId: `r-${id}`, terraformAddress: null, name: 'srv', region: 'fsn1',
    createdAt, destroyedAt: null, source: 'observed', ...o,
    segments: segs.map((s, i) => ({
      id: `${id}-s${i}`, ledgerId: id, startsAt: createdAt, endsAt: null,
      priceKey: 'hetzner:server:cx22:fsn1', quantity: 1, ...s,
    })) as SegmentRow[],
  };
}

const catalogs = {
  hetzner: { 'hetzner:server:cx22:fsn1': { currency: 'EUR', hourly: 0.01, monthly: 4 } } as PriceTable,
  digitalocean: { 'digitalocean:droplet:s-1:nyc3': { currency: 'USD', hourly: 0.01, monthly: 7 } } as PriceTable,
};
const ws = (ledger: Row[], extra: Partial<{ project: string; root: string }> = {}) => ({
  root: '/w/atlas', project: 'atlas', ledger, accounts: {}, gaps: [], ...extra,
});
const build = (workspaces: ReturnType<typeof ws>[], billing = new Map<string, AccountBilling>(), month = '2026-11') =>
  buildReport({ month, now, workspaces, catalogs, billing, gaps: [] });

describe('cost report', () => {
  it('estimated hetzner environment matches the hand-computed figure', () => {
    const r = build([ws([row({})])]);
    // 10 days * 24 h * 0.01
    const env = r.projects[0]!.environments[0]!;
    expect(env.month).toEqual({ partial: false, amounts: [{ currency: 'EUR', amount: 2.4, source: 'estimated' }] });
    expect(env.lifetime).toEqual(env.month);
    expect(env.account).toBe('hetzner:aaa');
    expect(r.schemaVersion).toBe(1);
    expect(r.period).toEqual({ month: '2026-11', complete: false });
    expect(r.accounts).toEqual([
      { provider: 'hetzner', account: 'hetzner:aaa', month: env.month, unattributed: null },
    ]);
  });

  it('billed line replaces the estimate for that resource', () => {
    const d = row(
      { id: 'D1', provider: 'digitalocean', account: 'digitalocean:x', remoteId: '99', createdAt: new Date('2026-10-15T00:00:00Z') },
      [{ priceKey: 'digitalocean:droplet:s-1:nyc3' }]
    );
    const line: BillingLine = {
      provider: 'digitalocean', invoiceId: 'i1', month: '2026-11', start: new Date('2026-11-01T00:00:00Z'),
      end: new Date('2026-11-20T00:00:00Z'), amount: 7.5, currency: 'USD', remoteId: '99', description: 'd', product: 'Droplets',
    };
    const stray = { ...line, remoteId: 'nope', description: 'bandwidth', amount: 1.25 };
    const billing = new Map([['digitalocean:x', { monthTotal: { currency: 'USD' as const, amount: 9, source: 'billed' as const, month: '2026-11' }, lines: [line, stray], linesComplete: ['2026-11'], gaps: [] }]]);
    const r = build([ws([d])], billing);
    const res = r.projects[0]!.environments[0]!.resources[0]!;
    expect(res.month.amounts).toEqual([{ currency: 'USD', amount: 7.5, source: 'billed' }]);
    // Oct 15 -> Nov 1 = 408 h * 0.01 estimated, plus billed November
    expect(res.lifetime.amounts).toEqual([
      { currency: 'USD', amount: 7.5, source: 'billed' },
      { currency: 'USD', amount: 4.08, source: 'estimated' },
    ]);
    expect(r.accounts[0]).toEqual({
      provider: 'digitalocean', account: 'digitalocean:x',
      month: { partial: false, amounts: [{ currency: 'USD', amount: 9, source: 'billed' }] },
      unattributed: { partial: false, amounts: [{ currency: 'USD', amount: 1.25, source: 'billed' }] },
    });
    expect(r.gaps.filter((g) => g.kind === 'unmatched_invoice_line')).toHaveLength(1);
  });

  it('backfilled rows report source backfilled', () => {
    const r = build([ws([row({ source: 'backfilled' })])]);
    expect(r.projects[0]!.environments[0]!.month.amounts).toEqual([{ currency: 'EUR', amount: 2.4, source: 'backfilled' }]);
  });

  it('mixed sources stay separate entries', () => {
    const r = build([ws([row({}), row({ source: 'backfilled', remoteId: 'b' })])]);
    expect(r.projects[0]!.environments[0]!.month.amounts).toEqual([
      { currency: 'EUR', amount: 2.4, source: 'estimated' },
      { currency: 'EUR', amount: 2.4, source: 'backfilled' },
    ]);
  });

  it('missing price marks partial up the tree', () => {
    const bad = row({ remoteId: 'bad' }, [{ priceKey: 'hetzner:server:zz:fsn1' }]);
    const nul = row({ remoteId: 'nul' }, [{ priceKey: null }]);
    const key = row({ remoteId: 'k', resourceType: 'ssh_key' }, [{ priceKey: null }]);
    const r = build([ws([row({}), bad, nul, key])]);
    const env = r.projects[0]!.environments[0]!;
    expect(env.month.partial).toBe(true);
    expect(env.month.amounts).toEqual([{ currency: 'EUR', amount: 2.4, source: 'estimated' }]);
    expect(r.accounts[0]!.month.partial).toBe(true);
    const byId = Object.fromEntries(env.resources.map((x) => [x.remoteId, x]));
    expect(byId['bad']!.month).toEqual({ partial: true, amounts: [] });
    expect(byId['k']!.month).toEqual({ partial: false, amounts: [] });
    const gaps = r.gaps.filter((g) => g.kind === 'no_price');
    expect(gaps.map((g) => g.remoteId).sort()).toEqual(['bad', 'nul']);
    expect(gaps[0]).toMatchObject({ project: 'atlas', environment: 'production' });
  });

  it('same account from two workspaces appears once', () => {
    const r = build([
      ws([row({})]),
      ws([row({ project: 'other' })], { project: 'other', root: '/w/other' }),
    ]);
    expect(r.accounts).toHaveLength(1);
    expect(r.accounts[0]!.month.amounts).toEqual([{ currency: 'EUR', amount: 4.8, source: 'estimated' }]);
    expect(r.projects.map((p) => p.project)).toEqual(['atlas', 'other']);
  });

  it('never-deployed workspace has an environment-less project and no error', () => {
    const r = build([ws([])]);
    expect(r.projects).toEqual([
      { project: 'atlas', workspace: '/w/atlas', month: { partial: false, amounts: [] }, lifetime: { partial: false, amounts: [] }, environments: [], vercel: [] },
    ]);
    expect(r.accounts).toEqual([]);
  });

  it('period.complete is true for a past month', () => {
    const r = build([ws([row({ createdAt: new Date('2026-09-10T00:00:00Z') }, [{ startsAt: new Date('2026-09-10T00:00:00Z'), endsAt: new Date('2026-09-11T00:00:00Z') }])])], undefined, '2026-09');
    expect(r.period).toEqual({ month: '2026-09', complete: true });
    expect(r.projects[0]!.environments[0]!.month.amounts).toEqual([{ currency: 'EUR', amount: 0.24, source: 'estimated' }]);
  });

  it("null-account hetzner rows count toward the environment's resolved account", () => {
    const r = build([{ ...ws([row({ account: null })]), accounts: { [accountKey('production', 'hetzner')]: 'hetzner:bbb' } }]);
    expect(r.projects[0]!.environments[0]!.account).toBe('hetzner:bbb');
    expect(r.accounts).toEqual([
      { provider: 'hetzner', account: 'hetzner:bbb', month: { partial: false, amounts: [{ currency: 'EUR', amount: 2.4, source: 'estimated' }] }, unattributed: null },
    ]);
  });

  it('row with its own account keeps it', () => {
    const r = build([{ ...ws([row({ account: 'hetzner:aaa' })]), accounts: { [accountKey('production', 'hetzner')]: 'hetzner:bbb' } }]);
    expect(r.accounts.map((a) => a.account)).toEqual(['hetzner:aaa']);
    expect(r.accounts[0]!.month.amounts).toEqual([{ currency: 'EUR', amount: 2.4, source: 'estimated' }]);
  });

  it('null-account row matches under the first account of its provider only', () => {
    const d = row({ id: 'D2', provider: 'digitalocean', account: null, remoteId: '77', createdAt: new Date('2026-11-01T00:00:00Z') }, [{ priceKey: 'digitalocean:droplet:s-1:nyc3' }]);
    const mk = (amount: number): BillingLine => ({
      provider: 'digitalocean', invoiceId: 'i', month: '2026-11', start: new Date('2026-11-01T00:00:00Z'),
      end: new Date('2026-11-20T00:00:00Z'), amount, currency: 'USD', remoteId: '77', description: 'd', product: 'Droplets',
    });
    const billing = new Map<string, AccountBilling>([
      ['digitalocean:b', { monthTotal: null, lines: [mk(5)], linesComplete: ['2026-11'], gaps: [] }],
      ['digitalocean:a', { monthTotal: null, lines: [mk(3)], linesComplete: ['2026-11'], gaps: [] }],
    ]);
    const r = build([ws([d])], billing);
    expect(r.projects[0]!.environments[0]!.resources[0]!.month.amounts).toEqual([{ currency: 'USD', amount: 3, source: 'billed' }]);
    expect(r.accounts.find((a) => a.account === 'digitalocean:b')!.unattributed!.amounts).toEqual([{ currency: 'USD', amount: 5, source: 'billed' }]);
  });

  describe('accounts per environment and provider', () => {
    const doLine = (o: Partial<BillingLine> = {}): BillingLine => ({
      provider: 'digitalocean', invoiceId: 'i', month: '2026-11', start: new Date('2026-11-01T00:00:00Z'),
      end: new Date('2026-11-20T00:00:00Z'), amount: 12, currency: 'USD', remoteId: null, description: 'bandwidth', product: null, ...o,
    });

    it('an environment with rows for two providers keeps each provider\'s account', () => {
      const old = row(
        { id: 'O1', provider: 'digitalocean', account: null, remoteId: '5', createdAt: new Date('2026-11-01T00:00:00Z'), destroyedAt: new Date('2026-11-05T00:00:00Z') },
        [{ priceKey: 'digitalocean:droplet:s-1:nyc3', startsAt: new Date('2026-11-01T00:00:00Z'), endsAt: new Date('2026-11-05T00:00:00Z') }]
      );
      const cur = row({ id: 'H1', account: null, remoteId: '6' });
      const billing = new Map<string, AccountBilling>([
        ['digitalocean:u1', { monthTotal: { currency: 'USD', amount: 12, source: 'billed', month: '2026-11' }, lines: [doLine()], linesComplete: ['2026-11'], gaps: [] }],
      ]);
      const r = build(
        [{ ...ws([old, cur]), accounts: { [accountKey('production', 'digitalocean')]: 'digitalocean:u1', [accountKey('production', 'hetzner')]: 'hetzner:h1' } }],
        billing
      );
      expect(r.accounts.map((a) => [a.provider, a.account])).toEqual([['digitalocean', 'digitalocean:u1'], ['hetzner', 'hetzner:h1']]);
      const doAcct = r.accounts[0]!;
      expect(doAcct.month.amounts).toEqual([{ currency: 'USD', amount: 12, source: 'billed' }]);
      expect(doAcct.unattributed!.amounts).toEqual([{ currency: 'USD', amount: 12, source: 'billed', }]);
      expect(r.accounts[1]!.month.amounts).toEqual([{ currency: 'EUR', amount: 2.4, source: 'estimated' }]);
      const envs = r.projects[0]!.environments;
      expect(envs.map((e) => [e.provider, e.account])).toEqual([['digitalocean', 'digitalocean:u1'], ['hetzner', 'hetzner:h1']]);
    });
  });

  describe('closed month account totals', () => {
    const closedNow = new Date('2026-11-20T00:00:00Z');
    const oct = (o: Partial<BillingLine> = {}): BillingLine => ({
      provider: 'digitalocean', invoiceId: 'inv-oct', month: '2026-10', start: new Date('2026-10-01T00:00:00Z'),
      end: new Date('2026-10-31T00:00:00Z'), amount: 3, currency: 'USD', remoteId: '99', description: 'droplet', product: 'Droplets', ...o,
    });
    const d = () => row({ id: 'D9', provider: 'digitalocean', account: 'digitalocean:x', remoteId: '99', createdAt: new Date('2026-10-01T00:00:00Z') }, [{ priceKey: 'digitalocean:droplet:s-1:nyc3', startsAt: new Date('2026-10-01T00:00:00Z') }]);
    const run = (b: AccountBilling) => buildReport({ month: '2026-10', now: closedNow, workspaces: [ws([d()])], catalogs, billing: new Map([['digitalocean:x', b]]), gaps: [] });

    it('with the invoice in hand the account month is the sum of its lines, billed and complete', () => {
      const r = run({ monthTotal: null, lines: [oct(), oct({ remoteId: null, description: 'bandwidth', amount: 1.5 })], linesComplete: ['2026-10'], gaps: [] });
      expect(r.accounts[0]).toEqual({
        provider: 'digitalocean', account: 'digitalocean:x',
        month: { partial: false, amounts: [{ currency: 'USD', amount: 4.5, source: 'billed' }] },
        unattributed: { partial: false, amounts: [{ currency: 'USD', amount: 1.5, source: 'billed' }] },
      });
      expect(r.gaps.filter((g) => g.kind === 'provider_unreachable')).toEqual([]);
    });

    it('without an invoice the month falls back to the ledger sum, partial, with a gap, and unattributed is null', () => {
      const r = run({ monthTotal: null, lines: [], linesComplete: [], gaps: [] });
      expect(r.accounts[0]!.month.partial).toBe(true);
      expect(r.accounts[0]!.month.amounts[0]!.source).toBe('estimated');
      expect(r.accounts[0]!.unattributed).toBeNull();
      expect(r.gaps.filter((g) => g.kind === 'provider_unreachable')).toMatchObject([{ provider: 'digitalocean', account: 'digitalocean:x' }]);
    });

    it('a failed fetch adds no second gap', () => {
      const failed = { kind: 'rate_limited' as const, provider: 'digitalocean', account: 'digitalocean:x', message: 'slow down' };
      const r = run({ monthTotal: null, lines: [], linesComplete: [], gaps: [failed] });
      expect(r.gaps.map((g) => g.kind)).not.toContain('provider_unreachable');
      expect(r.gaps.map((g) => g.kind)).toContain('rate_limited');
    });
  });

  describe('unattributed when lines are unknown', () => {
    it('is null when the open month has a total but no lines', () => {
      const d = row({ id: 'V1', provider: 'vultr', account: 'vultr:k', remoteId: 'v', createdAt: new Date('2026-11-01T00:00:00Z') }, [{ priceKey: null }]);
      const billing = new Map<string, AccountBilling>([
        ['vultr:k', { monthTotal: { currency: 'USD', amount: 8, source: 'billed', month: '2026-11' }, lines: [], linesComplete: [], gaps: [] }],
      ]);
      const r = build([ws([d])], billing);
      expect(r.accounts[0]).toMatchObject({ month: { partial: false, amounts: [{ currency: 'USD', amount: 8, source: 'billed' }] }, unattributed: null });
    });

    it('ignores a month total that belongs to another month', () => {
      const billing = new Map<string, AccountBilling>([
        ['digitalocean:x', { monthTotal: { currency: 'USD', amount: 99, source: 'billed', month: '2026-11' }, lines: [], linesComplete: [], gaps: [] }],
      ]);
      const r = buildReport({ month: '2026-10', now, workspaces: [ws([])], catalogs, billing, gaps: [] });
      expect(r.accounts[0]!.month.amounts).toEqual([]);
      expect(r.accounts[0]!.month.partial).toBe(true);
    });
  });

  it('a null price key gives a no_price gap with no refresh fix', () => {
    const nul = row({ remoteId: 'nul' }, [{ priceKey: null }]);
    const bad = row({ remoteId: 'bad' }, [{ priceKey: 'hetzner:server:zz:fsn1' }]);
    const r = build([ws([nul, bad])]);
    const byId = Object.fromEntries(r.gaps.filter((g) => g.kind === 'no_price').map((g) => [g.remoteId, g]));
    expect(byId['nul']!.message).toContain('size or region was not recorded');
    expect(byId['nul']!.fix).toBeUndefined();
    expect(byId['bad']!.fix).toContain('--refresh');
  });

  it('gaps are sorted by kind then scope', () => {
    const g = (kind: 'missing_key' | 'no_price', message: string) => ({ kind, message });
    const r = buildReport({ month: '2026-11', now, workspaces: [], catalogs, billing: new Map(), gaps: [g('no_price', 'b'), g('missing_key', 'z'), g('no_price', 'a')] });
    expect(r.gaps.map((x) => x.message)).toEqual(['z', 'a', 'b']);
  });

  describe('vercel', () => {
    const usd = (amount: number) => ({ partial: false, amounts: [{ currency: 'USD' as const, amount, source: 'billed' as const }] });
    const entry = (name: string, amount: number) => ({
      team: 'team_a', account: 'vercel:team_a', projectId: name === 'team charges' ? null : `prj_${name}`, name,
      teamCharges: name === 'team charges', month: usd(amount), lifetime: usd(amount), services: [],
    });
    const vercel = {
      byRoot: new Map([['/w/atlas', [entry('app', 1.2), entry('team charges', 19.46)]]]),
      accounts: [{ account: 'vercel:team_a', month: usd(20.66), unattributed: usd(0.5) }],
    };

    it('project total adds environments and vercel', () => {
      const r = buildReport({ month: '2026-11', now, workspaces: [ws([row({})])], catalogs, billing: new Map(), gaps: [], vercel });
      const p = r.projects[0]!;
      expect(p.vercel.map((e) => e.name)).toEqual(['app', 'team charges']);
      expect(p.month).toEqual({
        partial: false,
        amounts: [{ currency: 'EUR', amount: 2.4, source: 'estimated' }, { currency: 'USD', amount: 20.66, source: 'billed' }],
      });
      expect(p.lifetime.amounts).toHaveLength(2);
    });

    it('a project without vercel has an empty list and its environments as total', () => {
      const r = build([ws([row({})])]);
      expect(r.projects[0]!.vercel).toEqual([]);
      expect(r.projects[0]!.month).toEqual(r.projects[0]!.environments[0]!.month);
    });

    it('vercel account entry sorts with the others', () => {
      const r = buildReport({ month: '2026-11', now, workspaces: [ws([row({})])], catalogs, billing: new Map(), gaps: [], vercel });
      expect(r.accounts.map((a) => [a.provider, a.account])).toEqual([['hetzner', 'hetzner:aaa'], ['vercel', 'vercel:team_a']]);
      expect(r.accounts[1]).toEqual({ provider: 'vercel', account: 'vercel:team_a', month: usd(20.66), unattributed: usd(0.5) });
    });
  });
});
