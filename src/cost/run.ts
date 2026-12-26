import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getBoundaryDbPath, getInfrastructureWorkspaceRoot, readProjectName } from '../utils/paths';
import { logger } from '../utils/logger';
import { openWorkspaceDatabase } from '../db/workspace-db';
import { listRows, stampAccount } from '../db/resource-ledger';
import type { FetchLike } from '../providers/snapshots';
import { identifyAccount, keyFix, resolveKey, type Account, type ResolvedKey } from './accounts';
import { backfillWorkspace, defaultReadState } from './backfill';
import type { AccountBilling } from './billed-match';
import { fetchDigitalOceanBilling } from './billed-digitalocean';
import { fetchVultrBilling } from './billed-vultr';
import { openBillingStore } from './billing-store';
import { loadCatalog, type PriceTable } from './catalog';
import { accountKey, buildReport, type CostReport, type WorkspaceInput } from './report';
import type { CostProvider, Gap } from './types';
import { resolveListedWorkspaces } from './workspaces';
import { createHash } from 'node:crypto';
import { fetchVercelBilling, vercelBillingMonths, type VercelTeamBilling } from './billed-vercel';
import { readVercelLink, resolveVercelToken, vercelKeyFix, type VercelLink } from './vercel-links';
import { attributeVercel, type VercelLinkInput } from './vercel-report';

export interface CostOptions {
  all: boolean;
  env?: string;
  month?: string;
  refresh: boolean;
  now?: Date;
  fetchFn?: FetchLike;
  billingStorePath?: string;
}

const COSTED: readonly string[] = ['hetzner', 'vultr', 'digitalocean', 'scaleway'];
const isCosted = (p: string): p is CostProvider => COSTED.includes(p);
const SKIP_DIRS = new Set(['logs']);

export function assertMonth(month: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error(`--month must be YYYY-MM (for example 2026-11), got "${month}".`);
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Environment and provider directories under `<root>/.boundary/`. Empty when there are none. */
function deploymentDirs(root: string, envFilter?: string): { env: string; provider: string }[] {
  const out: { env: string; provider: string }[] = [];
  try {
    const base = join(root, '.boundary');
    for (const env of readdirSync(base, { withFileTypes: true })) {
      if (!env.isDirectory() || SKIP_DIRS.has(env.name)) continue;
      if (envFilter && env.name !== envFilter) continue;
      for (const prov of readdirSync(join(base, env.name), { withFileTypes: true })) {
        if (prov.isDirectory()) out.push({ env: env.name, provider: prov.name });
      }
    }
  } catch {
    // No .boundary directory: nothing deployed here.
  }
  return out;
}

interface Target {
  root: string;
  project: string;
  dbPath: string;
}

interface Loaded {
  input: WorkspaceInput;
  target: Target;
  /** Keys resolved per environment and provider, for account and catalog lookups. */
  keys: { env: string; provider: CostProvider; key: ResolvedKey; catalogKey: ResolvedKey }[];
  /** The workspace's Vercel link and token; absent without a link, or with --env. */
  vercel?: { link: VercelLink; token: string };
}

async function loadWorkspace(t: Target, opts: CostOptions, now: Date): Promise<Loaded> {
  const gaps: Gap[] = [];
  const scope = { project: t.project, workspace: t.root };
  let ledger: WorkspaceInput['ledger'] = [];

  // A workspace with no database has no ledger; opening one would create an empty file there.
  if (existsSync(t.dbPath)) {
    let handle: ReturnType<typeof openWorkspaceDatabase> | null = null;
    try {
      handle = openWorkspaceDatabase(t.dbPath);
      try {
        const r = await backfillWorkspace(handle.db, t.root, t.project, { readState: defaultReadState(t.root), now });
        gaps.push(...r.gaps.map((g) => ({ workspace: t.root, ...g })));
      } catch (e) {
        gaps.push({
          kind: 'provider_unreachable', ...scope,
          message: `Backfill failed: ${errText(e)}. It will retry on the next run.`,
        });
      }
      ledger = listRows(handle.db, { project: t.project, ...(opts.env ? { environment: opts.env } : {}) });
    } catch (e) {
      gaps.push({
        kind: 'workspace_missing', ...scope,
        message: `Could not read the ledger in ${t.dbPath}: ${errText(e)}`,
        fix: `Check that ${t.dbPath} is a Boundary database, or run \`boundary-cli repair\` in ${t.root}.`,
      });
    } finally {
      try {
        handle?.close();
      } catch {
        // Closing a database that failed to open.
      }
    }
  }

  // Every environment and provider the workspace deploys to or has ledger rows for.
  const pairs = new Map<string, { env: string; provider: string }>();
  for (const d of deploymentDirs(t.root, opts.env)) pairs.set(JSON.stringify([d.env, d.provider]), d);
  for (const r of ledger) pairs.set(JSON.stringify([r.environment, r.provider]), { env: r.environment, provider: r.provider });

  const keys: Loaded['keys'] = [];
  for (const { env, provider } of [...pairs.values()].sort((a, b) => (a.env + a.provider < b.env + b.provider ? -1 : 1))) {
    if (!isCosted(provider)) {
      gaps.push({
        kind: 'unsupported', provider, project: t.project, environment: env, workspace: t.root,
        message: `${provider} is not a costed provider; ${t.project}/${env} has no cost data.`,
      });
      continue;
    }
    let key: ResolvedKey | null = null;
    try {
      key = resolveKey(t.root, env, provider);
    } catch (e) {
      gaps.push({
        kind: 'missing_key', provider, project: t.project, environment: env, workspace: t.root,
        message: `Could not read env files for ${t.project}/${env}: ${errText(e)}`, fix: keyFix(provider),
      });
      continue;
    }
    if (!key) {
      gaps.push({
        kind: 'missing_key', provider, project: t.project, environment: env, workspace: t.root,
        message: `No ${provider} key for ${t.project}/${env}; amounts are estimated or backfilled, never billed.`,
        fix: keyFix(provider),
      });
      continue;
    }
    keys.push({ env, provider, key, catalogKey: resolveKey(t.root, env, provider, { prefer: 'deploy' }) ?? key });
  }

  // Vercel spend belongs to no environment, so --env leaves it out.
  let vercel: Loaded['vercel'];
  if (!opts.env) {
    const { link, gap } = readVercelLink(t.root);
    if (gap) gaps.push({ ...gap, project: t.project });
    if (link) {
      let token: string | null = null;
      try {
        token = resolveVercelToken(t.root);
      } catch {
        // An unreadable env file is reported as a missing token below.
      }
      if (token) vercel = { link, token };
      else {
        gaps.push({
          kind: 'missing_key', provider: 'vercel', project: t.project, workspace: t.root,
          message: `No Vercel token for ${t.project}; its Vercel charges are left out.`,
          fix: vercelKeyFix(),
        });
      }
    }
  }

  return { input: { root: t.root, project: t.project, ledger, accounts: {}, gaps }, target: t, keys, ...(vercel ? { vercel } : {}) };
}

function monthOf(d: Date): string {
  return d.toISOString().slice(0, 7);
}

const MAX_BILLING_MONTHS_BACK = 36;

/**
 * The selected month plus every closed month from `earliest` up to the month before `now`,
 * at most 36 months back. Older billed history is not fetched; those amounts stay estimated.
 */
function billingMonths(selected: string, earliest: Date | null, now: Date): string[] {
  const months = new Set<string>([selected]);
  if (earliest) {
    const current = monthOf(now);
    const limit = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MAX_BILLING_MONTHS_BACK, 1));
    const start = earliest > limit ? earliest : limit;
    let y = start.getUTCFullYear();
    let m = start.getUTCMonth();
    for (let i = 0; i <= MAX_BILLING_MONTHS_BACK + 1; i++) {
      const label = `${y}-${String(m + 1).padStart(2, '0')}`;
      if (label >= current) break;
      months.add(label);
      if (++m === 12) {
        m = 0;
        y++;
      }
    }
  }
  return [...months].sort();
}

/**
 * Writes the resolved account into the workspace's ledger rows that have none, so a later key
 * rotation doesn't move their history to the new account. Only `cost` does this. A workspace
 * without a database is left alone, and a failed write is logged and ignored: the report
 * still attributes those rows to the resolved account for this run.
 */
function stampLedger(l: Loaded, env: string, provider: CostProvider, account: string): void {
  if (!existsSync(l.target.dbPath)) return;
  let handle: ReturnType<typeof openWorkspaceDatabase> | null = null;
  try {
    handle = openWorkspaceDatabase(l.target.dbPath);
    stampAccount(handle.db, l.target.project, env, provider, account);
  } catch (e) {
    logger.warn(`Could not record the ${provider} account on ledger rows in ${l.target.dbPath}: ${errText(e)}`);
  } finally {
    try {
      handle?.close();
    } catch {
      // Closing a database that failed to open.
    }
  }
}

export async function runCost(opts: CostOptions): Promise<CostReport> {
  const now = opts.now ?? new Date();
  const month = opts.month ?? monthOf(now);
  assertMonth(month);
  const fetchFn: FetchLike = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const gaps: Gap[] = [];

  const targets: Target[] = [];
  if (opts.all) {
    const listed = resolveListedWorkspaces();
    for (const p of listed.problems) gaps.push({ kind: 'workspace_missing', ...p });
    for (const w of listed.workspaces) {
      targets.push({ root: w.root, project: w.project, dbPath: join(w.root, '.boundary', 'boundary.db') });
    }
  } else {
    const root = getInfrastructureWorkspaceRoot();
    targets.push({ root, project: readProjectName(root), dbPath: getBoundaryDbPath() });
  }

  const loaded: Loaded[] = [];
  targets.sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
  for (const t of targets) {
    try {
      loaded.push(await loadWorkspace(t, opts, now));
    } catch (e) {
      gaps.push({
        kind: 'workspace_missing', workspace: t.root, project: t.project,
        message: `Could not read ${t.root}: ${errText(e)}`,
      });
    }
  }

  // Not caught: without billing.db there is no price catalog, so no report can be built and the
  // command exits 1 with this error.
  const store = openBillingStore(opts.billingStorePath);
  try {
    // Identify each key's account once; keys that resolve to the same account are queried once.
    const identified = new Map<string, Promise<{ account: Account } | { gap: Gap }>>();
    const accounts = new Map<string, Account>();
    const catalogKeys = new Map<CostProvider, ResolvedKey>();
    const providers = new Set<CostProvider>();
    for (const l of loaded) {
      for (const r of l.input.ledger) if (isCosted(r.provider)) providers.add(r.provider);
      for (const { env, provider, key, catalogKey } of l.keys) {
        providers.add(provider);
        // Prices are read with a deploy key: the first one in workspace order, else the first billing key.
        const have = catalogKeys.get(provider);
        if (!have || (have.billing && !catalogKey.billing)) catalogKeys.set(provider, catalogKey);
        const k = `${provider}\n${key.token}`;
        let p = identified.get(k);
        if (!p) {
          p = identifyAccount(key, fetchFn).catch((): { gap: Gap } => ({
            gap: { kind: 'provider_unreachable', provider, message: `Could not identify the ${provider} account.`, fix: keyFix(provider) },
          }));
          identified.set(k, p);
        }
        const result = await p;
        if ('gap' in result) {
          gaps.push({ ...result.gap, project: l.input.project, environment: env, workspace: l.input.root });
          continue;
        }
        if (!accounts.has(result.account.id)) accounts.set(result.account.id, result.account);
        l.input.accounts[accountKey(env, provider)] = result.account.id;
        stampLedger(l, env, provider, result.account.id);
      }
    }

    const catalogs: Partial<Record<CostProvider, PriceTable | null>> = {};
    for (const provider of [...providers].sort()) {
      try {
        const c = await loadCatalog(provider, store, catalogKeys.get(provider) ?? null, fetchFn, now, opts.refresh);
        catalogs[provider] = c.table;
        if (c.gap) gaps.push(c.gap);
      } catch (e) {
        catalogs[provider] = null;
        gaps.push({ kind: 'provider_unreachable', provider, message: `Could not load ${provider} prices: ${errText(e)}`, fix: keyFix(provider) });
      }
    }

    const billing = new Map<string, AccountBilling>();
    for (const account of [...accounts.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      // Hetzner and Scaleway have no billed-cost API wired in; their months are ledger estimates.
      if (account.provider === 'hetzner' || account.provider === 'scaleway') continue;
      let earliest: Date | null = null;
      for (const l of loaded) {
        for (const r of l.input.ledger) {
          const owner = r.account ?? l.input.accounts[accountKey(r.environment, r.provider)] ?? null;
          if (r.provider === account.provider && owner === account.id && (!earliest || r.createdAt < earliest)) earliest = r.createdAt;
        }
      }
      const months = billingMonths(month, earliest, now);
      try {
        const fetcher = account.provider === 'digitalocean' ? fetchDigitalOceanBilling : fetchVultrBilling;
        billing.set(account.id, await fetcher(account, months, store, fetchFn, now, opts.refresh));
      } catch (e) {
        gaps.push({
          kind: 'provider_unreachable', provider: account.provider, account: account.id,
          message: `Could not read ${account.provider} billing data: ${errText(e)}`,
          fix: keyFix(account.provider),
        });
      }
    }

    const vercel = await loadVercel(loaded, month, store, fetchFn, now, opts.refresh, gaps);

    return buildReport({ month, now, workspaces: loaded.map((l) => l.input), catalogs, billing, gaps, vercel });
  } finally {
    store.close();
  }
}

/**
 * Fetches each linked team once per (team, token) and keeps one result per Vercel account, so a
 * team linked by slug in one workspace and by id in another is counted once. Fetch and
 * attribution gaps go into `gaps`.
 */
async function loadVercel(
  loaded: Loaded[],
  month: string,
  store: ReturnType<typeof openBillingStore>,
  fetchFn: FetchLike,
  now: Date,
  refresh: boolean,
  gaps: Gap[]
): Promise<ReturnType<typeof attributeVercel>> {
  const months = vercelBillingMonths(month, now);
  const fetched = new Map<string, VercelTeamBilling>();
  const byAccount = new Map<string, VercelTeamBilling>();
  const links: VercelLinkInput[] = [];
  for (const l of loaded) {
    if (!l.vercel) continue;
    const { link, token } = l.vercel;
    const k = `${link.team}\n${createHash('sha256').update(token).digest('hex')}`;
    let b = fetched.get(k);
    if (!b) {
      try {
        b = await fetchVercelBilling(link.team, token, months, store, fetchFn, now, refresh);
      } catch (e) {
        b = {
          team: link.team, account: null, teamName: null, months: [], periods: {}, missing: months, lines: [], noData: false,
          gaps: [{ kind: 'provider_unreachable', provider: 'vercel', message: `Could not read Vercel billing data for team ${link.team}: ${errText(e)}` }],
        };
      }
      fetched.set(k, b);
      // A second token or name for an account already fetched is dropped, never added.
      const kept = b.account ? byAccount.get(b.account) : undefined;
      if (kept) b = kept;
      else {
        if (b.account) byAccount.set(b.account, b);
        for (const g of b.gaps) gaps.push({ ...g, ...(b.account ? { account: b.account } : {}) });
      }
      fetched.set(k, b);
    }
    links.push({ root: l.input.root, project: l.input.project, link, billing: b });
  }
  const result = attributeVercel({ month, now, links });
  gaps.push(...result.gaps);
  return result;
}

/** 0 when any amount was produced (partial results included), 1 when there is none at all. */
export function reportExitCode(report: CostReport): 0 | 1 {
  const any =
    report.projects.some(
      (p) =>
        p.environments.some((e) => e.month.amounts.length > 0 || e.lifetime.amounts.length > 0) ||
        p.vercel.some((v) => v.month.amounts.length > 0 || v.lifetime.amounts.length > 0)
    ) ||
    report.accounts.some((a) => a.month.amounts.length > 0);
  return any ? 0 : 1;
}

/** `boundary-cli cost backfill`: seeds the current workspace's ledger without building a report. */
export async function backfillCurrent(now: Date = new Date()): Promise<{ inserted: number; gaps: Gap[] }> {
  const root = getInfrastructureWorkspaceRoot();
  const dbPath = getBoundaryDbPath();
  if (!existsSync(dbPath)) return { inserted: 0, gaps: [] };
  const handle = openWorkspaceDatabase(dbPath);
  try {
    return await backfillWorkspace(handle.db, root, readProjectName(root), { readState: defaultReadState(root), now });
  } finally {
    handle.close();
  }
}
