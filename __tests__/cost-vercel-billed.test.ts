import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBillingStore, type BillingStore } from '../src/cost/billing-store';
import { fetchVercelBilling, vercelBillingMonths } from '../src/cost/billed-vercel';
import { vercelKeyFix } from '../src/cost/vercel-links';

const TOKEN = 'vercel-secret-token-123';
const NOW = new Date('2026-12-10T12:00:00Z');

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ChargeCategory: 'Usage',
    ServiceName: 'Functions',
    BilledCost: 1,
    EffectiveCost: 2,
    BillingCurrency: 'USD',
    ChargePeriodStart: '2026-11-03T08:00:00Z',
    SubAccountId: 'team_a',
    SubAccountName: 'Acme',
    Tags: { ProjectId: 'prj_1', ProjectName: 'app' },
    ...over,
  };
}
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

type Reply = { status?: number; body: string; headers?: Record<string, string> };
function stub(reply: (url: URL) => Reply | Error) {
  const calls: { url: URL; auth: string | null }[] = [];
  const fetchFn = async (u: string, init?: RequestInit) => {
    const url = new URL(u);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const r = reply(url);
    if (r instanceof Error) throw r;
    return new Response(r.body, { status: r.status ?? 200, headers: r.headers ?? {} });
  };
  return { fetchFn, calls };
}
/** Returns the given rows whose ChargePeriodStart falls inside each request's range. */
const serve = (rows: Record<string, unknown>[]) =>
  stub((url) => {
    const from = Date.parse(url.searchParams.get('from')!);
    const to = Date.parse(url.searchParams.get('to')!);
    return { body: jsonl(rows.filter((r) => { const t = Date.parse(String(r['ChargePeriodStart'])); return t >= from && t < to; })) };
  });

describe('vercel billing fetch', () => {
  let dir: string;
  let store: BillingStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vercel-billing-'));
    store = openBillingStore(join(dir, 'billing.db'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reduces rows per month, project, service and category', async () => {
    const { fetchFn } = serve([
      row({ ChargePeriodStart: '2026-11-03T08:00:00Z' }),
      row({ ChargePeriodStart: '2026-11-04T08:00:00Z', BilledCost: 0.5, EffectiveCost: 1 }),
      row({ ChargePeriodStart: '2026-11-05T08:00:00Z', BilledCost: 0.25, EffectiveCost: 0.25 }),
      row({ ChargeCategory: 'Purchase', ServiceName: 'Pro Plan', BilledCost: 0.65, EffectiveCost: 0.65, Tags: {} }),
    ]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.account).toBe('vercel:team_a');
    expect(b.teamName).toBe('Acme');
    expect(b.noData).toBe(false);
    expect(b.months).toEqual(['2026-11']);
    expect(b.gaps).toEqual([]);
    const sorted = [...b.lines].sort((x, y) => x.category.localeCompare(y.category));
    expect(sorted).toEqual([
      { month: '2026-11', projectId: null, projectName: null, service: 'Pro Plan', category: 'Purchase', billed: 0.65, effective: 0.65 },
      { month: '2026-11', projectId: 'prj_1', projectName: 'app', service: 'Functions', category: 'Usage', billed: 1.75, effective: 3.25 },
    ]);
  });

  it('keeps zero and sub-cent rows', async () => {
    const { fetchFn } = serve([row({ BilledCost: 0, EffectiveCost: 0 }), row({ ChargePeriodStart: '2026-11-04T08:00:00Z', BilledCost: 6e-7, EffectiveCost: 6e-7 })]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.lines).toHaveLength(1);
    expect(b.lines[0]!.billed).toBeCloseTo(6e-7, 12);
  });

  it('groups rows by billing period, named by the month the period ends in', async () => {
    const OCT_NOV = { BillingPeriodStart: '2026-10-26T07:00:00.000Z', BillingPeriodEnd: '2026-11-26T08:00:00.000Z' };
    const NOV_DEC = { BillingPeriodStart: '2026-11-26T08:00:00.000Z', BillingPeriodEnd: '2026-12-26T08:00:00.000Z' };
    const { fetchFn } = serve([
      row({ ChargePeriodStart: '2026-10-27T07:00:00Z', ...OCT_NOV }),
      row({ ChargePeriodStart: '2026-11-20T08:00:00Z', ...OCT_NOV }),
      row({ ChargePeriodStart: '2026-11-27T08:00:00Z', ...NOV_DEC }),
    ]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11', '2026-12'], store, fetchFn, NOW, false);
    expect(b.lines.map((l) => [l.month, l.billed])).toEqual([['2026-11', 2], ['2026-12', 1]]);
    expect(b.periods).toEqual({
      '2026-11': { start: OCT_NOV.BillingPeriodStart, end: OCT_NOV.BillingPeriodEnd },
      '2026-12': { start: NOV_DEC.BillingPeriodStart, end: NOV_DEC.BillingPeriodEnd },
    });
  });

  it('a period ending at midnight on the 1st belongs to the month before', async () => {
    const { fetchFn } = serve([row({ BillingPeriodStart: '2026-11-01T07:00:00.000Z', BillingPeriodEnd: '2026-12-01T08:00:00.000Z' })]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.lines.map((l) => l.month)).toEqual(['2026-11']);
  });

  it("leaves out rows of the period before the first month's, which the lead month brings in", async () => {
    const { fetchFn } = serve([
      row({ ChargePeriodStart: '2026-10-20T07:00:00Z', BillingPeriodStart: '2026-09-26T07:00:00.000Z', BillingPeriodEnd: '2026-10-26T07:00:00.000Z' }),
    ]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.lines).toEqual([]);
    expect(b.months).toEqual(['2026-11']);
  });

  it('without a billing period, a row goes to the Los Angeles month it starts in', async () => {
    const { fetchFn } = serve([row({ ChargePeriodStart: '2026-12-01T07:30:00Z' })]);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11', '2026-12'], store, fetchFn, NOW, false);
    expect(b.lines.map((l) => l.month)).toEqual(['2026-11']);
  });

  it('sends the documented request', async () => {
    const { fetchFn, calls } = serve([]);
    await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(calls).toHaveLength(1);
    const { url, auth } = calls[0]!;
    expect(`${url.origin}${url.pathname}`).toBe('https://api.vercel.com/v1/billing/charges');
    expect(url.searchParams.get('teamId')).toBe('team_a');
    // One month earlier than the month itself, where the month's billing period may start.
    expect(url.searchParams.get('from')).toBe('2026-10-01T07:00:00Z');
    expect(url.searchParams.get('to')).toBe('2026-12-01T08:00:00Z');
    expect(auth).toBe(`Bearer ${TOKEN}`);
  });

  it('fetches 37 months in at most 4 requests, each shorter than a year', async () => {
    const { fetchFn, calls } = serve([]);
    const months = vercelBillingMonths('2026-12', NOW);
    expect(months).toHaveLength(37);
    expect(months[0]).toBe('2023-12');
    expect(months[36]).toBe('2026-12');
    await fetchVercelBilling('team_a', TOKEN, months, store, fetchFn, NOW, false);
    expect(calls.length).toBeLessThanOrEqual(4);
    for (const { url } of calls) {
      const span = Date.parse(url.searchParams.get('to')!) - Date.parse(url.searchParams.get('from')!);
      // Vercel answers 400 invalid_date_range unless the range is under a year; 12 whole months is not.
      expect(span).toBeLessThan(365 * 24 * 3600 * 1000);
    }
  });

  it('never refetches a closed month, even with refresh', async () => {
    const { fetchFn, calls } = serve([row({ ChargePeriodStart: '2026-10-03T08:00:00Z' }), row({ ChargePeriodStart: '2026-12-03T08:00:00Z' })]);
    await fetchVercelBilling('team_a', TOKEN, ['2026-10', '2026-12'], store, fetchFn, NOW, false);
    calls.length = 0;
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-10', '2026-12'], store, fetchFn, NOW, true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get('from')).toBe('2026-11-01T07:00:00Z');
    expect(b.lines.map((l) => l.month).sort()).toEqual(['2026-10', '2026-12']);
    expect(b.account).toBe('vercel:team_a');
  });

  it('remembers the account from cached months', async () => {
    const { fetchFn } = serve([row({ ChargePeriodStart: '2026-10-03T08:00:00Z' })]);
    await fetchVercelBilling('team_a', TOKEN, ['2026-10'], store, fetchFn, NOW, false);
    const none = stub(() => new Error('no network'));
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-10'], store, none.fetchFn, NOW, false);
    expect(none.calls).toHaveLength(0);
    expect(b.account).toBe('vercel:team_a');
  });

  it('caches the open month for an hour', async () => {
    const { fetchFn, calls } = serve([]);
    await fetchVercelBilling('team_a', TOKEN, ['2026-12'], store, fetchFn, NOW, false);
    await fetchVercelBilling('team_a', TOKEN, ['2026-12'], store, fetchFn, new Date(NOW.getTime() + 30 * 60 * 1000), false);
    expect(calls).toHaveLength(1);
    await fetchVercelBilling('team_a', TOKEN, ['2026-12'], store, fetchFn, new Date(NOW.getTime() + 61 * 60 * 1000), false);
    expect(calls).toHaveLength(2);
  });

  it('does not store a settling month as closed', async () => {
    const settling = new Date('2026-12-02T12:00:00Z');
    const { fetchFn, calls } = serve([]);
    await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, settling, false);
    await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, new Date(settling.getTime() + 61 * 60 * 1000), false);
    expect(calls).toHaveLength(2);
  });

  it('costs_not_found is no data and an unsupported gap', async () => {
    const { fetchFn } = stub(() => ({ status: 404, body: JSON.stringify({ error: { code: 'costs_not_found', message: 'Costs not found' } }) }));
    const b = await fetchVercelBilling('team_p', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.noData).toBe(true);
    expect(b.lines).toEqual([]);
    expect(b.gaps).toHaveLength(1);
    expect(b.gaps[0]).toMatchObject({ kind: 'unsupported', provider: 'vercel' });
    expect(b.gaps[0]!.message).toContain('team_p');
  });

  const errorCase = (status: number, code?: string) =>
    stub(() => ({ status, body: JSON.stringify({ error: { code: code ?? 'x', message: `echo ${TOKEN}` } }) }));

  it.each([
    [401, undefined, 'rejected_key'],
    [403, 'forbidden', 'missing_scope'],
    [429, undefined, 'rate_limited'],
    [503, 'billing_data_rate_limited', 'rate_limited'],
    [503, 'billing_data_unavailable', 'provider_unreachable'],
    [500, undefined, 'provider_unreachable'],
  ])('HTTP %i %s is a %s gap', async (status, code, kind) => {
    const { fetchFn } = errorCase(status, code);
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.gaps).toHaveLength(1);
    expect(b.gaps[0]).toMatchObject({ kind, provider: 'vercel' });
    expect(JSON.stringify(b.gaps)).not.toContain(TOKEN);
    expect(b.months).toEqual([]);
  });

  it('401 carries the key fix', async () => {
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, errorCase(401).fetchFn, NOW, false);
    expect(b.gaps[0]!.fix).toBe(vercelKeyFix());
  });

  it('403 names the roles that can read billing', async () => {
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, errorCase(403, 'forbidden').fetchFn, NOW, false);
    for (const role of ['Owner', 'Member', 'Developer', 'Security', 'Billing', 'Enterprise Viewer']) expect(b.gaps[0]!.message).toContain(role);
  });

  it('a network error is provider_unreachable', async () => {
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, stub(() => new Error(`fail ${TOKEN}`)).fetchFn, NOW, false);
    expect(b.gaps[0]).toMatchObject({ kind: 'provider_unreachable' });
    expect(JSON.stringify(b.gaps)).not.toContain(TOKEN);
  });

  it('skips a malformed line and says how many', async () => {
    const { fetchFn } = stub(() => ({ body: jsonl([row()]) + '{not json\n' }));
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, fetchFn, NOW, false);
    expect(b.lines).toHaveLength(1);
    expect(b.gaps).toHaveLength(1);
    expect(b.gaps[0]).toMatchObject({ kind: 'provider_unreachable' });
    expect(b.gaps[0]!.message).toContain('Skipped 1 unreadable line');
  });

  it('does not store a closed month as final when lines were skipped', async () => {
    const { fetchFn, calls } = stub(() => ({ body: jsonl([row({ ChargePeriodStart: '2026-10-03T08:00:00Z' })]) + '{not json\n' }));
    await fetchVercelBilling('team_a', TOKEN, ['2026-10'], store, fetchFn, NOW, false);
    await fetchVercelBilling('team_a', TOKEN, ['2026-10'], store, fetchFn, new Date(NOW.getTime() + 61 * 60 * 1000), false);
    expect(calls).toHaveLength(2);
  });

  it('a failure partway lists the months not obtained, newest fetched first', async () => {
    let n = 0;
    const { fetchFn, calls } = stub(() => (++n === 2 ? { status: 503, body: JSON.stringify({ error: { code: 'billing_data_unavailable' } }) } : { body: '' }));
    const months = vercelBillingMonths('2026-12', NOW);
    const b = await fetchVercelBilling('team_a', TOKEN, months, store, fetchFn, NOW, false);
    expect(calls[0]!.url.searchParams.get('to')).toBe('2027-01-01T08:00:00Z');
    expect(b.months).toHaveLength(10);
    expect(b.months).toContain('2026-12');
    expect(b.missing).toHaveLength(27);
    expect(b.missing).toContain('2023-12');
    expect(b.gaps.map((g) => g.kind)).toEqual(['provider_unreachable']);
  });

  it('a complete fetch has nothing missing', async () => {
    const b = await fetchVercelBilling('team_a', TOKEN, ['2026-11'], store, serve([]).fetchFn, NOW, false);
    expect(b.missing).toEqual([]);
  });
});
