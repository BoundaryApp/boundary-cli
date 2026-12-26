import type { LedgerRow, SegmentRow } from '../db/resource-ledger';
import { matchLines, unmatchedGaps, type AccountBilling, type BillingLine } from './billed-match';
import type { PriceTable } from './catalog';
import { estimateSegment } from './estimate';
import type { Amount, AmountSet, CostProvider, CostSource, Currency, Gap, LedgerResourceType } from './types';
import type { VercelAccountInput, VercelEntryReport } from './vercel-report';

export interface ResourceReport {
  type: LedgerResourceType;
  remoteId: string;
  name: string | null;
  region: string | null;
  createdAt: string | null;
  destroyedAt: string | null;
  month: AmountSet;
  lifetime: AmountSet;
}
export interface EnvironmentReport {
  environment: string;
  provider: string;
  account: string | null;
  month: AmountSet;
  lifetime: AmountSet;
  resources: ResourceReport[];
}
export interface ProjectReport {
  project: string;
  workspace: string;
  /** Every environment and Vercel entry added together, per currency and source. */
  month: AmountSet;
  lifetime: AmountSet;
  environments: EnvironmentReport[];
  vercel: VercelEntryReport[];
}
export interface AccountReport {
  provider: CostProvider | 'vercel';
  account: string;
  month: AmountSet;
  unattributed: AmountSet | null;
}
export interface CostReport {
  schemaVersion: 1;
  generatedAt: string;
  period: { month: string; complete: boolean };
  projects: ProjectReport[];
  accounts: AccountReport[];
  gaps: Gap[];
}
export interface WorkspaceInput {
  root: string;
  project: string;
  ledger: (LedgerRow & { segments: SegmentRow[] })[];
  /** `accountKey(environment, provider)` to the account id that environment's key for that provider resolves to. */
  accounts: Record<string, string | null>;
  gaps: Gap[];
}
type Row = LedgerRow & { segments: SegmentRow[] };

/** Key into `WorkspaceInput.accounts`. An environment can hold rows for more than one provider. */
export const accountKey = (environment: string, provider: string) => JSON.stringify([environment, provider]);

/** Unrounded running totals; rounding happens once, in `finish`. */
export interface Acc {
  partial: boolean;
  sums: Map<string, Amount>;
}
export const acc = (): Acc => ({ partial: false, sums: new Map() });

export function add(a: Acc, currency: Currency, amount: number, source: CostSource): void {
  const k = `${currency}|${source}`;
  const cur = a.sums.get(k);
  if (cur) cur.amount += amount;
  else a.sums.set(k, { currency, amount, source });
}
function addAcc(into: Acc, from: Acc): void {
  into.partial ||= from.partial;
  for (const v of from.sums.values()) add(into, v.currency, v.amount, v.source);
}

/** Plain code-unit comparison so output order doesn't depend on locale. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const SOURCE_ORDER: Record<CostSource, number> = { billed: 0, estimated: 1, backfilled: 2 };
const round2 = (x: number) => Math.round(x * 100) / 100;
export function finish(a: Acc): AmountSet {
  const amounts = [...a.sums.values()]
    .sort((x, y) => cmp(x.currency, y.currency) || SOURCE_ORDER[x.source] - SOURCE_ORDER[y.source])
    .map((v) => ({ currency: v.currency, amount: round2(v.amount), source: v.source }));
  return { partial: a.partial, amounts };
}

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const monthKey = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const monthStart = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const nextMonth = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

interface ResourceCalc {
  month: Acc;
  lifetime: Acc;
}

function computeResource(
  row: Row,
  month: string,
  now: Date,
  catalogs: Partial<Record<CostProvider, PriceTable | null>>,
  lines: BillingLine[],
  gaps: Gap[]
): ResourceCalc {
  const out: ResourceCalc = { month: acc(), lifetime: acc() };
  const provider = row.provider as CostProvider;
  const estSource: CostSource = row.source === 'backfilled' ? 'backfilled' : 'estimated';

  // Billed lines replace the estimate for the months they cover.
  const billedByMonth = new Map<string, BillingLine[]>();
  for (const l of lines) billedByMonth.set(l.month, [...(billedByMonth.get(l.month) ?? []), l]);

  const [y, m] = month.split('-').map(Number) as [number, number];
  const periodStart = Date.UTC(y, m - 1, 1);

  const free = row.resourceType === 'ssh_key';
  let unpriced = false;
  const unpricedKeys: (string | null)[] = [];
  const priced: { seg: SegmentRow; price: NonNullable<PriceTable[string]>; kind: string }[] = [];
  if (!free) {
    const table = catalogs[provider] ?? null;
    for (const seg of row.segments) {
      const price = seg.priceKey && table ? table[seg.priceKey] : undefined;
      if (!price) {
        unpriced = true;
        unpricedKeys.push(seg.priceKey);
      } else priced.push({ seg, price, kind: seg.priceKey!.split(':')[1] ?? '' });
    }
  }

  const estimateMonth = (start: number): { amount: number; currency: Currency } | null => {
    const period = { start: new Date(start), end: new Date(nextMonth(start)) };
    let total = 0;
    let currency: Currency | null = null;
    for (const { seg, price, kind } of priced) {
      const s = Math.max(seg.startsAt.getTime(), period.start.getTime());
      const e = Math.min(seg.endsAt ? seg.endsAt.getTime() : Infinity, period.end.getTime(), now.getTime());
      if (e <= s) continue;
      total += estimateSegment(provider, { startsAt: seg.startsAt, endsAt: seg.endsAt, quantity: seg.quantity, kind }, price, period, now);
      currency = price.currency;
    }
    return currency ? { amount: total, currency } : null;
  };
  const segOverlaps = (start: number) =>
    row.segments.some((seg) => {
      const s = Math.max(seg.startsAt.getTime(), start);
      const e = Math.min(seg.endsAt ? seg.endsAt.getTime() : Infinity, nextMonth(start), now.getTime());
      return e > s;
    });

  const addBilled = (a: Acc, ls: BillingLine[]) => ls.forEach((l) => add(a, l.currency, l.amount, 'billed'));
  const addEstimate = (a: Acc, start: number) => {
    const est = estimateMonth(start);
    if (est) add(a, est.currency, est.amount, estSource);
  };

  // Selected month.
  const billedThisMonth = billedByMonth.get(month);
  if (billedThisMonth?.length) addBilled(out.month, billedThisMonth);
  else {
    addEstimate(out.month, periodStart);
    if (unpriced && segOverlaps(periodStart)) out.month.partial = true;
  }

  // Lifetime: every month from the earliest segment (or creation) to now.
  const first = Math.min(row.createdAt.getTime(), ...row.segments.map((s) => s.startsAt.getTime()));
  const months = new Set<string>();
  for (let t = monthStart(first); t < now.getTime(); t = nextMonth(t)) {
    const key = monthKey(t);
    months.add(key);
    const billed = billedByMonth.get(key);
    if (billed?.length) addBilled(out.lifetime, billed);
    else {
      addEstimate(out.lifetime, t);
      if (unpriced && segOverlaps(t)) out.lifetime.partial = true;
    }
  }
  // Billed months outside the resource's own span still count.
  for (const [key, ls] of billedByMonth) if (!months.has(key)) addBilled(out.lifetime, ls);

  if (unpriced) {
    out.lifetime.partial = true;
    const where = { provider: row.provider, project: row.project, environment: row.environment, remoteId: row.remoteId };
    if (unpricedKeys.every((k) => k === null)) {
      // No size or region was recorded, so a reloaded catalog can't help.
      gaps.push({
        kind: 'no_price', ...where,
        message: `No price for ${row.resourceType} ${row.remoteId}: its size or region was not recorded, so its amount is left out.`,
      });
    } else {
      gaps.push({
        kind: 'no_price', ...where,
        message: `No price for ${row.resourceType} ${row.remoteId} (${row.segments.map((s) => s.priceKey ?? 'no price key').join(', ')}); its amount is left out.`,
        fix: `Run boundary-cli cost --refresh to reload ${row.provider} prices.`,
      });
    }
  }
  return out;
}

const gapKey = (g: Gap) => JSON.stringify(g);

export function buildReport(input: {
  month: string;
  now: Date;
  workspaces: WorkspaceInput[];
  catalogs: Partial<Record<CostProvider, PriceTable | null>>;
  billing: Map<string, AccountBilling>;
  gaps: Gap[];
  vercel?: { byRoot: Map<string, VercelEntryReport[]>; accounts: VercelAccountInput[] };
}): CostReport {
  const { month, now, catalogs, billing } = input;
  const [y, m] = month.split('-').map(Number) as [number, number];
  const periodEnd = Date.UTC(y, m, 1);
  const created: Gap[] = [];

  const allRows: Row[] = input.workspaces.flatMap((w) => w.ledger);
  // A row's own account wins; otherwise it takes its environment's resolved account.
  const rowAccount = new Map<string, string | null>();
  for (const w of input.workspaces)
    for (const r of w.ledger) rowAccount.set(r.id, r.account ?? w.accounts[accountKey(r.environment, r.provider)] ?? null);

  // Match each account's invoice lines to the ledger rows that could belong to it.
  const matchedByRow = new Map<string, BillingLine[]>();
  const unattributedByAccount = new Map<string, BillingLine[]>();
  // A row with no account can only belong to the first account (by id) of its provider.
  const billingIds = [...billing.keys()].sort(cmp);
  const firstOfProvider = new Map<string, string>();
  for (const id of billingIds) {
    const p = id.split(':')[0]!;
    if (!firstOfProvider.has(p)) firstOfProvider.set(p, id);
  }
  for (const accountId of billingIds) {
    const b = billing.get(accountId)!;
    const provider = accountId.split(':')[0]!;
    const rows = allRows.filter((r) => {
      if (r.provider !== provider) return false;
      const a = rowAccount.get(r.id);
      return a === accountId || (a === null && firstOfProvider.get(provider) === accountId);
    });
    const { matched, unattributed } = matchLines(b.lines, rows);
    for (const [id, ls] of matched) matchedByRow.set(id, ls);
    unattributedByAccount.set(accountId, unattributed);
    created.push(...unmatchedGaps(unattributed.filter((l) => l.month === month), provider, accountId));
  }

  const rowCalcs = new Map<string, ResourceCalc>();
  for (const r of allRows) {
    rowCalcs.set(r.id, computeResource(r, month, now, catalogs, matchedByRow.get(r.id) ?? [], created));
  }

  const projects: ProjectReport[] = input.workspaces.map((w) => {
    const groups = new Map<string, Row[]>();
    for (const r of w.ledger) {
      const k = JSON.stringify([r.environment, r.provider]);
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    const environments: EnvironmentReport[] = [...groups.values()].map((rows) => {
      rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || cmp(a.remoteId, b.remoteId));
      const month_ = acc();
      const life = acc();
      for (const r of rows) {
        addAcc(month_, rowCalcs.get(r.id)!.month);
        addAcc(life, rowCalcs.get(r.id)!.lifetime);
      }
      return {
        environment: rows[0]!.environment,
        provider: rows[0]!.provider,
        account: rows.map((r) => rowAccount.get(r.id)).find((a) => a) ?? null,
        month: finish(month_),
        lifetime: finish(life),
        resources: rows.map((r) => ({
          type: r.resourceType as LedgerResourceType,
          remoteId: r.remoteId,
          name: r.name,
          region: r.region,
          createdAt: iso(r.createdAt),
          destroyedAt: r.destroyedAt ? iso(r.destroyedAt) : null,
          month: finish(rowCalcs.get(r.id)!.month),
          lifetime: finish(rowCalcs.get(r.id)!.lifetime),
        })),
      };
    });
    environments.sort((a, b) => cmp(a.environment, b.environment) || cmp(a.provider, b.provider));
    const vercel = input.vercel?.byRoot.get(w.root) ?? [];
    const total = acc();
    const totalLife = acc();
    const addSet = (into: Acc, set: AmountSet) => {
      into.partial ||= set.partial;
      for (const a of set.amounts) add(into, a.currency, a.amount, a.source);
    };
    for (const part of [...environments, ...vercel]) {
      addSet(total, part.month);
      addSet(totalLife, part.lifetime);
    }
    return { project: w.project, workspace: w.root, month: finish(total), lifetime: finish(totalLife), environments, vercel };
  });
  projects.sort((a, b) => cmp(a.project, b.project) || cmp(a.workspace, b.workspace));

  // Accounts: every account a billing entry or a ledger row names, once.
  // An account id starts with its provider, so the provider comes from the id.
  const accountProvider = new Map<string, CostProvider>();
  for (const id of billing.keys()) accountProvider.set(id, id.split(':')[0] as CostProvider);
  for (const r of allRows) {
    const a = rowAccount.get(r.id);
    if (a) accountProvider.set(a, a.split(':')[0] as CostProvider);
  }
  const accounts: AccountReport[] = [...accountProvider].map(([id, provider]) => {
    const ledgerSum = acc();
    for (const r of allRows) if (rowAccount.get(r.id) === id) addAcc(ledgerSum, rowCalcs.get(r.id)!.month);
    if (provider === 'hetzner' || provider === 'scaleway') return { provider, account: id, month: finish(ledgerSum), unattributed: null };
    const b = billing.get(id);
    const linesKnown = !!b && b.linesComplete.includes(month);
    let monthSet: AmountSet;
    if (b?.monthTotal && b.monthTotal.month === month) {
      const { month: _m, ...total } = b.monthTotal;
      monthSet = { partial: false, amounts: [{ ...total, amount: round2(total.amount) }] };
    } else if (linesKnown) {
      // The invoice is in hand: the account's month is all of its lines, matched or not.
      const sum = acc();
      for (const l of b!.lines) if (l.month === month) add(sum, l.currency, l.amount, 'billed');
      monthSet = finish(sum);
    } else {
      ledgerSum.partial = true;
      monthSet = finish(ledgerSum);
      const closed = month < now.toISOString().slice(0, 7);
      // A failed fetch already has its own gap; this covers an answer with no invoice for the month.
      if (closed && b && b.gaps.length === 0) {
        created.push({
          kind: 'provider_unreachable', provider, account: id,
          message: `No ${provider} invoice for ${month} was found, so the account's month is the ledger sum, which leaves out charges Boundary doesn't track. The invoice may not be issued yet.`,
          fix: 'Run boundary-cli cost --refresh once the invoice is issued.',
        });
      }
    }
    // null when the month's invoice lines were not obtained: unknown is not zero.
    let unattributed: AmountSet | null = null;
    if (linesKnown) {
      const u = acc();
      for (const l of unattributedByAccount.get(id) ?? []) if (l.month === month) add(u, l.currency, l.amount, 'billed');
      unattributed = finish(u);
    }
    return { provider, account: id, month: monthSet, unattributed };
  });
  for (const v of input.vercel?.accounts ?? []) accounts.push({ provider: 'vercel', ...v });
  accounts.sort((a, b) => cmp(a.provider, b.provider) || cmp(a.account, b.account));

  const seen = new Set<string>();
  const gaps: Gap[] = [];
  const all = [...input.gaps, ...input.workspaces.flatMap((w) => w.gaps), ...[...billing.values()].flatMap((b) => b.gaps), ...created];
  for (const g of all) {
    const k = gapKey(g);
    if (seen.has(k)) continue;
    seen.add(k);
    gaps.push(g);
  }

  const f = (v: string | undefined) => v ?? '';
  gaps.sort(
    (a, b) =>
      cmp(a.kind, b.kind) || cmp(f(a.provider), f(b.provider)) || cmp(f(a.account), f(b.account)) ||
      cmp(f(a.project), f(b.project)) || cmp(f(a.environment), f(b.environment)) ||
      cmp(f(a.remoteId), f(b.remoteId)) || cmp(a.message, b.message)
  );

  return {
    schemaVersion: 1,
    generatedAt: iso(now),
    period: { month, complete: now.getTime() >= periodEnd },
    projects,
    accounts,
    gaps,
  };
}
