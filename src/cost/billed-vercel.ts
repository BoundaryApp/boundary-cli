import type { FetchLike } from '../providers/snapshots';
import type { BillingStore } from './billing-store';
import type { Gap, GapKind } from './types';
import { vercelKeyFix, vercelMonthClosed, vercelMonthOf, vercelMonthRange } from './vercel-links';

const API = 'https://api.vercel.com/v1/billing/charges';
const HOUR_MS = 60 * 60 * 1000;
/**
 * Vercel requires a range shorter than one year, and each request starts a month early to reach
 * the start of its first billing period, so 10 months plus that lead month is the most that fits.
 */
const MAX_MONTHS_PER_REQUEST = 10;
const MONTHS_BACK = 36;
const MAX_RETRY_AFTER_S = 5;

/** One month's charges for one project (or none), service and category, summed. */
export interface VercelLine {
  month: string;
  projectId: string | null;
  projectName: string | null;
  service: string;
  category: string;
  billed: number;
  effective: number;
}

/** A Vercel billing period: `start` inclusive, `end` exclusive, as Vercel gives them. */
export interface VercelPeriod {
  start: string;
  end: string;
}

export interface VercelTeamBilling {
  /** The team as `infra.json` names it, id or slug. */
  team: string;
  /** `vercel:<SubAccountId>`, or null when no row has ever been seen for the team. */
  account: string | null;
  teamName: string | null;
  /** Months whose lines are present. */
  months: string[];
  /** The billing period behind each month that has one. */
  periods: Record<string, VercelPeriod>;
  /** Requested months that could not be obtained (a fetch failed partway or outright). */
  missing: string[];
  lines: VercelLine[];
  /** Vercel answered `costs_not_found`: the team has no cost data. */
  noData: boolean;
  gaps: Gap[];
}

/** What is stored per month, in `closed_invoices` once closed, else in `cache`. */
interface StoredMonth {
  subAccountId: string | null;
  subAccountName: string | null;
  period: VercelPeriod | null;
  lines: VercelLine[];
}

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** `selected` plus the 36 months before the current Los Angeles month, sorted. */
export function vercelBillingMonths(selected: string, now: Date): string[] {
  const current = vercelMonthOf(now.toISOString());
  const months = new Set<string>([selected]);
  for (let i = 1; i <= MONTHS_BACK; i++) months.add(shiftMonth(current, -i));
  return [...months].sort();
}

class VercelFetchError extends Error {
  constructor(public kind: GapKind | 'no_data', message: string) {
    super(message);
  }
}

const ROLES = 'Owner, Member, Developer, Security, Billing or Enterprise Viewer';

function errorFor(status: number, code: string | null, team: string): VercelFetchError {
  if (code === 'costs_not_found') return new VercelFetchError('no_data', `Vercel has no cost data for team ${team}.`);
  if (status === 401) return new VercelFetchError('rejected_key', 'Vercel rejected the billing token (HTTP 401).');
  if (status === 403)
    return new VercelFetchError('missing_scope', `Vercel denied access to billing data for team ${team} (HTTP 403); the token's account needs the ${ROLES} role on the team.`);
  if (status === 429 || code === 'billing_data_rate_limited')
    return new VercelFetchError('rate_limited', `Vercel rate-limited the billing data fetch for team ${team} (HTTP ${status}).`);
  return new VercelFetchError('provider_unreachable', `Vercel billing data fetch for team ${team} failed (HTTP ${status}${code ? `, ${code}` : ''}).`);
}

/** The `error.code` of a Vercel error body; the message is never kept. */
function errorCode(text: string): string | null {
  try {
    const code = (JSON.parse(text) as any)?.error?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

async function request(fetchFn: FetchLike, url: string, token: string, team: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' },
        signal: AbortSignal.timeout(60000),
      });
    } catch {
      throw new VercelFetchError('provider_unreachable', `Could not reach Vercel to fetch billing data for team ${team}.`);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new VercelFetchError('provider_unreachable', `Vercel billing data for team ${team} could not be read.`);
    }
    // A 200 can still carry an error object as its only line.
    const code = res.ok ? (text.trimStart().startsWith('{"error"') ? errorCode(text) : null) : errorCode(text);
    if (res.ok && !code) return text;
    const retryAfter = Number(res.headers.get('retry-after'));
    if (attempt === 0 && (res.status === 429 || res.status === 503) && retryAfter > 0 && retryAfter <= MAX_RETRY_AFTER_S) {
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      continue;
    }
    throw errorFor(res.ok ? 404 : res.status, code, team);
  }
}

/** Consecutive months in runs of at most 10, newest run first, each run counted back from its newest month. */
function ranges(months: string[]): string[][] {
  const runs: string[][] = [];
  for (const m of [...months].sort()) {
    const last = runs[runs.length - 1];
    if (last && shiftMonth(last[last.length - 1]!, 1) === m) last.push(m);
    else runs.push([m]);
  }
  const out: string[][] = [];
  for (const run of runs.reverse()) {
    for (let end = run.length; end > 0; end -= MAX_MONTHS_PER_REQUEST) out.push(run.slice(Math.max(0, end - MAX_MONTHS_PER_REQUEST), end));
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const instant = (v: unknown): string | null => {
  const s = str(v);
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};
const periodOf = (r: any): VercelPeriod | null => {
  const start = instant(r?.BillingPeriodStart);
  const end = instant(r?.BillingPeriodEnd);
  return start && end && Date.parse(end) > Date.parse(start) ? { start, end } : null;
};
const numOr0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Fetches a team's charges for `months` and reduces them to {@link VercelLine}s. Closed months
 * are read from and written to `closed_invoices` and never refetched; other months are cached
 * for an hour, and `refresh` skips that cache. Never throws for HTTP or parse failures: they
 * become gaps, and the first one stops further requests for the team.
 */
export async function fetchVercelBilling(
  team: string,
  token: string,
  months: string[],
  store: BillingStore,
  fetchFn: FetchLike,
  now: Date,
  refresh: boolean
): Promise<VercelTeamBilling> {
  const out: VercelTeamBilling = { team, account: null, teamName: null, months: [], periods: {}, missing: [], lines: [], noData: false, gaps: [] };
  // Months are billing periods; the keys differ from the calendar-month ones used before them.
  const storeAccount = `vercel-team:${team}`;
  const storeId = (m: string) => `period:${m}`;
  const cacheKey = (m: string) => `vercel-period:${team}:${m}`;
  const take = (m: string, s: StoredMonth) => {
    out.months.push(m);
    if (s.period) out.periods[m] = s.period;
    out.lines.push(...s.lines);
    if (s.subAccountId && !out.account) {
      out.account = `vercel:${s.subAccountId}`;
      out.teamName = s.subAccountName;
    }
  };

  const missing: string[] = [];
  for (const m of [...new Set(months)].sort()) {
    const closed = vercelMonthClosed(m, now);
    const hit = closed
      ? store.getClosedInvoice<StoredMonth>(storeAccount, storeId(m))
      : refresh
        ? null
        : store.getCached<StoredMonth>(cacheKey(m), HOUR_MS, now);
    if (hit) take(m, hit);
    else missing.push(m);
  }

  let skipped = 0;
  try {
    // Newest first, so recent months are the likeliest to arrive if a later request fails.
    for (const run of ranges(missing)) {
      const skippedBefore = skipped;
      // From a month early: the first month's billing period can start in the month before it.
      const from = vercelMonthRange(shiftMonth(run[0]!, -1)).from;
      const url = `${API}?teamId=${encodeURIComponent(team)}&from=${from}&to=${vercelMonthRange(run[run.length - 1]!).to}`;
      const text = await request(fetchFn, url, token, team);
      const byMonth = new Map<string, StoredMonth>(run.map((m) => [m, { subAccountId: null, subAccountName: null, period: null, lines: [] }]));
      const sums = new Map<string, VercelLine>();
      for (const raw of text.split('\n')) {
        if (!raw.trim()) continue;
        let r: any;
        try {
          r = JSON.parse(raw);
        } catch {
          skipped++;
          continue;
        }
        const start = str(r?.ChargePeriodStart);
        if (!start || Number.isNaN(Date.parse(start))) {
          skipped++;
          continue;
        }
        const period = periodOf(r);
        // A period is named by the month it ends in; one ending at midnight on the 1st covers the month before.
        const month = period ? vercelMonthOf(new Date(Date.parse(period.end) - 1).toISOString()) : vercelMonthOf(start);
        const bucket = byMonth.get(month);
        if (!bucket) continue; // another month's period, fetched or cached on its own
        bucket.subAccountId ??= str(r.SubAccountId);
        bucket.subAccountName ??= str(r.SubAccountName);
        if (period) {
          const p = (bucket.period ??= period);
          if (period.start < p.start) p.start = period.start;
          if (period.end > p.end) p.end = period.end;
        }
        const tags = r.Tags && typeof r.Tags === 'object' ? r.Tags : {};
        const line: VercelLine = {
          month,
          projectId: str(tags.ProjectId),
          projectName: str(tags.ProjectName),
          service: str(r.ServiceName) ?? str(r.ChargeCategory) ?? 'Unknown',
          category: str(r.ChargeCategory) ?? 'Unknown',
          billed: numOr0(r.BilledCost),
          effective: numOr0(r.EffectiveCost),
        };
        const k = JSON.stringify([month, line.projectId, line.projectName, line.service, line.category]);
        const cur = sums.get(k);
        if (cur) {
          cur.billed += line.billed;
          cur.effective += line.effective;
        } else {
          sums.set(k, line);
          bucket.lines.push(line);
        }
      }
      for (const [m, s] of byMonth) {
        // A response with unreadable lines is never kept as final; it is retried after an hour.
        if (vercelMonthClosed(m, now) && skipped === skippedBefore) store.putClosedInvoice(storeAccount, storeId(m), s);
        else store.putCached(cacheKey(m), s, now);
        take(m, s);
      }
    }
  } catch (err) {
    if (!(err instanceof VercelFetchError)) throw err;
    if (err.kind === 'no_data') {
      out.noData = true;
      out.gaps.push({ kind: 'unsupported', provider: 'vercel', message: err.message });
    } else {
      const gap: Gap = { kind: err.kind, provider: 'vercel', message: err.message };
      if (err.kind === 'rejected_key' || err.kind === 'missing_scope') gap.fix = vercelKeyFix();
      out.gaps.push(gap);
    }
  }
  if (skipped > 0) {
    out.gaps.push({
      kind: 'provider_unreachable',
      provider: 'vercel',
      message: `Skipped ${skipped} unreadable ${skipped === 1 ? 'line' : 'lines'} in Vercel billing data for team ${team}; amounts may be low.`,
    });
  }
  out.months.sort();
  const got = new Set(out.months);
  out.missing = [...new Set(months)].filter((m) => !got.has(m)).sort();
  return out;
}
