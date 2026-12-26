import { describe, it, expect } from 'vitest';
import { attributeVercel, type VercelLinkInput } from '../src/cost/vercel-report';
import type { VercelLine, VercelTeamBilling } from '../src/cost/billed-vercel';
import type { VercelLink } from '../src/cost/vercel-links';

const NOW = new Date('2026-12-10T12:00:00Z');
const usd = (amount: number) => ({ currency: 'USD', amount, source: 'billed' });

const line = (over: Partial<VercelLine> = {}): VercelLine => ({
  month: '2026-11', projectId: 'prj_1', projectName: 'app', service: 'Functions', category: 'Usage', billed: 1, effective: 2, ...over,
});
const fee = (over: Partial<VercelLine> = {}) =>
  line({ projectId: null, projectName: null, service: 'Pro Plan', category: 'Purchase', billed: 19.46, effective: 19.46, ...over });
const team = (lines: VercelLine[], over: Partial<VercelTeamBilling> = {}): VercelTeamBilling => ({
  team: 'team_a', account: 'vercel:team_a', teamName: 'Acme', months: ['2026-10', '2026-11', '2026-12'], periods: {}, missing: [], lines, noData: false, gaps: [], ...over,
});
const link = (root: string, l: Partial<VercelLink>, billing: VercelTeamBilling | null): VercelLinkInput => ({
  root, project: root.slice(1), link: { team: 'team_a', projects: [], teamCharges: false, ...l }, billing,
});
const run = (links: VercelLinkInput[], month = '2026-11', now = NOW) => attributeVercel({ month, now, links });

describe('vercel attribution', () => {
  it('links by id and by name', () => {
    const b = team([line(), line({ projectId: 'prj_2', projectName: 'site', billed: 3 })]);
    const r = run([link('/w', { projects: ['prj_1', 'site'] }, b)]);
    const entries = r.byRoot.get('/w')!;
    expect(entries.map((e) => [e.projectId, e.name, e.month.amounts])).toEqual([
      ['prj_1', 'app', [usd(1)]],
      ['prj_2', 'site', [usd(3)]],
    ]);
    expect(entries[0]).toMatchObject({ team: 'team_a', account: 'vercel:team_a', teamCharges: false });
  });

  it("entries carry the selected month's billing period", () => {
    const period = { start: '2026-10-26T07:00:00.000Z', end: '2026-11-26T08:00:00.000Z' };
    const b = team([line(), fee()], { periods: { '2026-11': period } });
    const entries = run([link('/w', { projects: ['prj_1', 'prj_typo'], teamCharges: true }, b)]).byRoot.get('/w')!;
    expect(entries.map((e) => e.period)).toEqual([period, period, period]);
    expect(run([link('/w', { projects: ['prj_1'] }, team([line()]))]).byRoot.get('/w')![0]!.period).toBeNull();
  });

  it('an id and a name of the same project count once', () => {
    const r = run([link('/w', { projects: ['prj_1', 'app'] }, team([line()]))]);
    expect(r.byRoot.get('/w')).toHaveLength(1);
  });

  it('month is partial while open or settling, final after', () => {
    const b = team([line()]);
    expect(run([link('/w', { projects: ['prj_1'] }, b)], '2026-11', new Date('2026-12-02T00:00:00Z')).byRoot.get('/w')![0]!.month.partial).toBe(true);
    expect(run([link('/w', { projects: ['prj_1'] }, b)], '2026-11', NOW).byRoot.get('/w')![0]!.month.partial).toBe(false);
    expect(run([link('/w', { projects: ['prj_1'] }, team([line({ month: '2026-12' })]))], '2026-12').byRoot.get('/w')![0]!.month.partial).toBe(true);
  });

  it('lifetime sums every fetched month and is partial when the oldest month has charges', () => {
    const b = team([line({ month: '2026-10', billed: 2 }), line()]);
    const e = run([link('/w', { projects: ['prj_1'] }, b)]).byRoot.get('/w')![0]!;
    expect(e.lifetime).toEqual({ partial: true, amounts: [usd(3)] });
    const later = team([line({ month: '2026-11', billed: 2 })]);
    expect(run([link('/w', { projects: ['prj_1'] }, later)]).byRoot.get('/w')![0]!.lifetime.partial).toBe(false);
  });

  it('services are sorted, zero services left out, usage value kept apart', () => {
    const b = team([
      line({ service: 'Functions', billed: 0, effective: 3.12 }),
      line({ service: 'Fast Data Transfer', billed: 1.5, effective: 1.5 }),
      line({ service: 'Edge Requests', billed: 0, effective: 0 }),
      line({ service: 'Tax', category: 'Tax', billed: 0.2, effective: 0.2 }),
    ]);
    const e = run([link('/w', { projects: ['prj_1'] }, b)]).byRoot.get('/w')![0]!;
    expect(e.services.map((s) => [s.service, s.month.amounts, s.usageValue.amounts])).toEqual([
      ['Fast Data Transfer', [usd(1.5)], [usd(1.5)]],
      ['Tax', [usd(0.2)], [usd(0.2)]],
      ['Functions', [usd(0)], [usd(3.12)]],
    ]);
    expect(e.month.amounts).toEqual([usd(1.7)]);
  });

  it('a claimed team takes the untagged charges', () => {
    const b = team([line(), fee()]);
    const r = run([link('/w', { projects: ['prj_1'], teamCharges: true }, b)]);
    const tc = r.byRoot.get('/w')!.find((e) => e.teamCharges)!;
    expect(tc).toMatchObject({ projectId: null, name: 'team charges', month: { amounts: [usd(19.46)] } });
    expect(tc.services.map((s) => s.service)).toEqual(['Pro Plan']);
    expect(r.accounts).toEqual([{ account: 'vercel:team_a', month: { partial: false, amounts: [usd(20.46)] }, unattributed: { partial: false, amounts: [] } }]);
  });

  it('two claims on one team are a conflict', () => {
    const b = team([line(), fee()]);
    const r = run([link('/a', { teamCharges: true }, b), link('/b', { teamCharges: true }, b)]);
    expect(r.byRoot.get('/a') ?? []).toEqual([]);
    expect(r.byRoot.get('/b') ?? []).toEqual([]);
    expect(r.accounts[0]!.unattributed.amounts).toEqual([usd(20.46)]);
    const conflicts = r.gaps.filter((g) => g.kind === 'invalid_config');
    expect(conflicts.map((g) => g.workspace).sort()).toEqual(['/a', '/b']);
    expect(conflicts.find((g) => g.workspace === '/a')!.message).toContain('/b');
  });

  it('an unlinked project stays unattributed', () => {
    const b = team([line(), line({ projectId: 'prj_9', projectName: 'other', billed: 4 })]);
    const r = run([link('/w', { projects: ['prj_1'] }, b)]);
    expect(r.accounts[0]!.unattributed.amounts).toEqual([usd(4)]);
    expect(r.accounts[0]!.month.amounts).toEqual([usd(5)]);
  });

  it('a link matching nothing is an unknown project', () => {
    const r = run([link('/w', { projects: ['prj_typo'] }, team([line()]))]);
    expect(r.byRoot.get('/w')).toEqual([
      expect.objectContaining({ projectId: null, name: 'prj_typo', teamCharges: false, month: { partial: false, amounts: [] } }),
    ]);
    expect(r.gaps).toEqual([expect.objectContaining({ kind: 'unknown_project', workspace: '/w', provider: 'vercel' })]);
    expect(r.gaps[0]!.message).toContain('prj_typo');
  });

  it('a shared Vercel project counts in full for each workspace and once for the account', () => {
    const b = team([line({ billed: 6 })]);
    const r = run([link('/a', { projects: ['prj_1'] }, b), link('/b', { projects: ['prj_1'] }, b)]);
    expect(r.byRoot.get('/a')![0]!.month.amounts).toEqual([usd(6)]);
    expect(r.byRoot.get('/b')![0]!.month.amounts).toEqual([usd(6)]);
    expect(r.accounts).toHaveLength(1);
    expect(r.accounts[0]!.month.amounts).toEqual([usd(6)]);
  });

  it('a team with no data or a failed fetch gives no entries, gaps or account', () => {
    const none = team([], { noData: true, account: null, months: [] });
    const failed = team([], { account: null, months: [] });
    const r = run([link('/a', { projects: ['prj_1'], teamCharges: true }, none), link('/b', { projects: ['prj_1'] }, failed), link('/c', { projects: ['prj_1'] }, null)]);
    expect([...r.byRoot.values()].flat()).toEqual([]);
    expect(r.gaps).toEqual([]);
    expect(r.accounts).toEqual([]);
  });

  it('missing months make amounts partial and suppress unknown_project', () => {
    const b = team([line({ month: '2026-12' }), fee({ month: '2026-12' })], { months: ['2026-12'], missing: ['2026-10', '2026-11'] });
    const r = run([link('/w', { projects: ['prj_1', 'prj_new'], teamCharges: true }, b)]);
    const entries = r.byRoot.get('/w')!;
    expect(entries.map((e) => e.name)).toEqual(['app', 'team charges']);
    for (const e of entries) {
      expect(e.month).toEqual({ partial: true, amounts: [] });
      expect(e.lifetime.partial).toBe(true);
    }
    expect(r.gaps.filter((g) => g.kind === 'unknown_project')).toEqual([]);
    expect(r.accounts[0]!.month.partial).toBe(true);
    expect(r.accounts[0]!.unattributed.partial).toBe(true);
  });

  it('missing older months make only lifetime partial', () => {
    const b = team([line()], { months: ['2026-11'], missing: ['2026-10'] });
    const e = run([link('/w', { projects: ['prj_1'] }, b)]).byRoot.get('/w')![0]!;
    expect(e.month.partial).toBe(false);
    expect(e.lifetime.partial).toBe(true);
  });
});
