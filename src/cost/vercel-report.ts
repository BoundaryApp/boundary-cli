import { acc, add, finish, type Acc } from './report';
import type { VercelLine, VercelPeriod, VercelTeamBilling } from './billed-vercel';
import type { VercelLink } from './vercel-links';
import { vercelMonthClosed } from './vercel-links';
import type { AmountSet, Gap } from './types';

export interface VercelServiceReport {
  service: string;
  month: AmountSet;
  /** Vercel's EffectiveCost: usage including what credits covered. Never added to a total. */
  usageValue: AmountSet;
}

export interface VercelEntryReport {
  team: string;
  account: string | null;
  projectId: string | null;
  name: string;
  teamCharges: boolean;
  /** The Vercel billing period the month stands for, or null when no charge row gave one. */
  period: VercelPeriod | null;
  month: AmountSet;
  lifetime: AmountSet;
  services: VercelServiceReport[];
}

export interface VercelAccountInput {
  account: string;
  month: AmountSet;
  unattributed: AmountSet;
}

/** One workspace's link and the billing fetched for its team (null when nothing was fetched). */
export interface VercelLinkInput {
  root: string;
  project: string;
  link: VercelLink;
  billing: VercelTeamBilling | null;
}

const addLine = (a: Acc, amount: number) => add(a, 'USD', amount, 'billed');

/** Usage and purchase rows are named by service; tax, credits and adjustments by category. */
const serviceLabel = (l: VercelLine) => (l.category === 'Usage' || l.category === 'Purchase' ? l.service : l.category);

function entry(
  b: VercelTeamBilling,
  lines: VercelLine[],
  month: string,
  now: Date,
  name: string,
  projectId: string | null,
  teamCharges: boolean,
  label: (l: VercelLine) => string
): VercelEntryReport {
  // A month that wasn't obtained makes the month (or lifetime) amount partial, never complete.
  const open = !vercelMonthClosed(month, now) || b.missing.includes(month);
  const m = acc();
  const life = acc();
  m.partial = open;
  const oldest = b.months[0];
  life.partial = b.missing.length > 0 || (oldest !== undefined && lines.some((l) => l.month === oldest));
  const services = new Map<string, { month: Acc; usage: Acc }>();
  for (const l of lines) {
    addLine(life, l.billed);
    if (l.month !== month) continue;
    addLine(m, l.billed);
    const k = label(l);
    let s = services.get(k);
    if (!s) services.set(k, (s = { month: acc(), usage: acc() }));
    addLine(s.month, l.billed);
    addLine(s.usage, l.effective);
  }
  const total = (a: AmountSet) => a.amounts.reduce((x, y) => x + y.amount, 0);
  const svc = [...services]
    .map(([service, s]) => {
      s.month.partial = open;
      s.usage.partial = open;
      return { service, month: finish(s.month), usageValue: finish(s.usage) };
    })
    .filter((s) => total(s.month) !== 0 || total(s.usageValue) !== 0)
    .sort((x, y) => total(y.month) - total(x.month) || total(y.usageValue) - total(x.usageValue) || (x.service < y.service ? -1 : 1));
  const period = b.periods[month] ?? null;
  return { team: b.team, account: b.account, projectId, name, teamCharges, period, month: finish(m), lifetime: finish(life), services: svc };
}

/**
 * Turns each workspace's Vercel link and its team's lines into per-project entries, one account
 * entry per team, and gaps. A Vercel project linked from several workspaces counts in full for
 * each and once for the account. A team's untagged lines go to the one workspace that claims
 * them; two claims leave them unattributed with an `invalid_config` gap on each claimant.
 */
export function attributeVercel(input: { month: string; now: Date; links: VercelLinkInput[] }): {
  byRoot: Map<string, VercelEntryReport[]>;
  accounts: VercelAccountInput[];
  gaps: Gap[];
} {
  const { month, now } = input;
  const byRoot = new Map<string, VercelEntryReport[]>();
  const gaps: Gap[] = [];
  const accounts: VercelAccountInput[] = [];

  // Group links by team billing; a team with no data or no fetched months gives nothing.
  const teams = new Map<VercelTeamBilling, VercelLinkInput[]>();
  for (const l of input.links) {
    const b = l.billing;
    if (!b || b.noData || b.months.length === 0) continue;
    teams.set(b, [...(teams.get(b) ?? []), l]);
  }

  for (const [b, links] of teams) {
    const taken = new Set<string>(); // projectIds linked by any workspace
    const claims = links.filter((l) => l.link.teamCharges);
    const scope = (l: VercelLinkInput): Partial<Gap> => ({
      provider: 'vercel', workspace: l.root, project: l.project, ...(b.account ? { account: b.account } : {}),
    });

    for (const l of links) {
      const entries: VercelEntryReport[] = [];
      const seen = new Set<string>();
      for (const ref of l.link.projects) {
        let ids = [...new Set(b.lines.filter((x) => x.projectId === ref).map((x) => x.projectId!))];
        if (ids.length === 0) ids = [...new Set(b.lines.filter((x) => x.projectId && x.projectName === ref).map((x) => x.projectId!))];
        if (ids.length === 0) {
          // With months missing, a project with no lines may simply have its charges in them.
          if (b.missing.length > 0) continue;
          entries.push(entry(b, [], month, now, ref, null, false, serviceLabel));
          gaps.push({
            kind: 'unknown_project', ...scope(l),
            message: `Vercel project "${ref}" in team ${b.team} had no charges in any fetched month; check the id or name in ${l.root}'s infra.json.`,
            fix: `Use the project id (prj_…) from the Vercel project's Settings → General page.`,
          } as Gap);
          continue;
        }
        for (const id of ids) {
          if (seen.has(id)) continue;
          seen.add(id);
          taken.add(id);
          const lines = b.lines.filter((x) => x.projectId === id);
          const latest = [...lines].sort((x, y) => (x.month < y.month ? 1 : -1)).find((x) => x.projectName)?.projectName;
          entries.push(entry(b, lines, month, now, latest ?? ref, id, false, serviceLabel));
        }
      }
      if (claims.length === 1 && claims[0] === l) {
        entries.push(entry(b, b.lines.filter((x) => !x.projectId), month, now, 'team charges', null, true, (x) => x.service));
      }
      if (entries.length > 0) byRoot.set(l.root, [...(byRoot.get(l.root) ?? []), ...entries]);
    }

    if (claims.length > 1) {
      for (const c of claims) {
        const others = claims.filter((o) => o !== c).map((o) => o.root).join(', ');
        gaps.push({
          kind: 'invalid_config', ...scope(c),
          message: `Team ${b.team}'s charges are claimed by ${c.root} and also by ${others}; neither gets them, and they count as unattributed.`,
          fix: `Set vercel.teamCharges to true in only one of those workspaces' infra.json.`,
        } as Gap);
      }
    }

    if (!b.account) continue;
    const open = !vercelMonthClosed(month, now) || b.missing.includes(month);
    const total = acc();
    const un = acc();
    total.partial = open;
    un.partial = open;
    for (const x of b.lines) {
      if (x.month !== month) continue;
      addLine(total, x.billed);
      const claimed = x.projectId ? taken.has(x.projectId) : claims.length === 1;
      if (!claimed) addLine(un, x.billed);
    }
    accounts.push({ account: b.account, month: finish(total), unattributed: finish(un) });
  }

  return { byRoot, accounts, gaps };
}
