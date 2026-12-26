import chalk from 'chalk';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { and, eq, isNull } from 'drizzle-orm';
import { openWorkspaceDatabase, type WorkspaceDb } from '../db/workspace-db';
import { resourceLedger } from '../db/schema';
import { closeResource, insertResource } from '../db/resource-ledger';
import { getBoundaryDbPath } from '../utils/paths';
import { syncLedger } from './ledger-sync';
import { extractPricedResources, priceKey } from './state-resources';
import type { CostProvider, LedgerResourceType } from './types';

export interface HookOwner {
  project: string;
  environment: string;
  provider: string;
}

export interface HookOptions {
  /** Ledger database to write; defaults to the current workspace's. */
  dbPath?: string;
  now?: Date;
  warn?: (msg: string) => void;
}

const PROVIDERS: readonly string[] = ['hetzner', 'vultr', 'digitalocean', 'scaleway'];

function isCostProvider(p: string): p is CostProvider {
  return PROVIDERS.includes(p);
}

function defaultWarn(msg: string): void {
  console.log(chalk.yellow(`⚠️  Could not update the cost ledger: ${msg}`));
}

/**
 * Runs `fn` against the ledger database. Never throws: a ledger problem must not change what the
 * calling command does. Without an explicit `dbPath`, does nothing when SKIP_DB_INIT is set.
 */
async function withLedger(opts: HookOptions, fn: (db: WorkspaceDb, now: Date) => void): Promise<void> {
  if (!opts.dbPath && process.env['SKIP_DB_INIT']) return;
  const warn = opts.warn ?? defaultWarn;
  let handle: ReturnType<typeof openWorkspaceDatabase> | undefined;
  try {
    handle = openWorkspaceDatabase(opts.dbPath ?? getBoundaryDbPath());
    fn(handle.db, opts.now ?? new Date());
  } catch (err) {
    try {
      warn(err instanceof Error ? err.message : String(err));
    } catch {
      // A failing warn callback must not escape either.
    }
  } finally {
    try {
      handle?.close();
    } catch {
      // ignore
    }
  }
}

/** Brings the ledger's Terraform rows for this deployment in line with `terraform show -json` output. */
export async function recordStateInLedger(
  owner: HookOwner,
  showJson: unknown,
  opts: HookOptions = {}
): Promise<void> {
  const provider = owner.provider;
  if (!isCostProvider(provider)) return;
  await withLedger(opts, (db, now) => {
    const state = extractPricedResources(provider, showJson);
    syncLedger(
      db,
      { project: owner.project, environment: owner.environment, provider, account: null },
      state,
      now
    );
  });
}

/**
 * Runs `terraform show -json` in `workingDir` and records the result. Never throws; a failed
 * `terraform show` warns like any other ledger problem.
 */
export async function recordTerraformStateInLedger(
  owner: HookOwner,
  workingDir: string,
  opts: HookOptions = {}
): Promise<void> {
  if (!opts.dbPath && process.env['SKIP_DB_INIT']) return;
  if (!isCostProvider(owner.provider)) return;
  try {
    const { stdout } = await promisify(execFile)('terraform', ['show', '-json'], {
      cwd: workingDir,
      env: process.env,
      maxBuffer: 50 * 1024 * 1024,
    });
    await recordStateInLedger(owner, JSON.parse(stdout) as unknown, opts);
  } catch (err) {
    try {
      (opts.warn ?? defaultWarn)(err instanceof Error ? err.message : String(err));
    } catch {
      // ignore
    }
  }
}

function findOpen(db: WorkspaceDb, provider: string, resourceType: LedgerResourceType, remoteId: string) {
  return db
    .select()
    .from(resourceLedger)
    .where(
      and(
        eq(resourceLedger.provider, provider),
        eq(resourceLedger.resourceType, resourceType),
        eq(resourceLedger.remoteId, remoteId),
        isNull(resourceLedger.destroyedAt)
      )
    )
    .get();
}

function openOrClose(
  db: WorkspaceDb,
  owner: HookOwner,
  resourceType: LedgerResourceType,
  remoteId: string,
  region: string | null,
  opened: boolean,
  segment: { priceKey: string | null; quantity: number },
  now: Date
): void {
  const existing = findOpen(db, owner.provider, resourceType, remoteId);
  if (opened) {
    if (existing) return;
    insertResource(
      db,
      {
        project: owner.project,
        environment: owner.environment,
        provider: owner.provider,
        account: null,
        resourceType,
        remoteId,
        terraformAddress: null,
        name: null,
        region,
        createdAt: now,
        destroyedAt: null,
        source: 'observed',
      },
      { startsAt: now, ...segment }
    );
  } else if (existing) {
    closeResource(db, existing.id, now);
  }
}

/** Records a snapshot Boundary created or deleted. Size and region are null when the provider call didn't return them. */
export async function recordSnapshot(
  owner: HookOwner,
  snapshot: { remoteId: string; region: string | null; sizeGb: number | null },
  event: 'created' | 'deleted',
  opts: HookOptions = {}
): Promise<void> {
  if (!isCostProvider(owner.provider)) return;
  await withLedger(opts, (db, now) => {
    const key =
      snapshot.region && snapshot.sizeGb !== null
        ? priceKey(owner.provider as CostProvider, 'snapshot', 'gb', snapshot.region)
        : null;
    openOrClose(db, owner, 'snapshot', snapshot.remoteId, snapshot.region, event === 'created', {
      priceKey: key,
      quantity: snapshot.sizeGb ?? 0,
    }, now);
  });
}

/** Records a reserved IP entering or leaving a project. Time in the pool is not the project's. */
export async function recordReservedIp(
  owner: HookOwner,
  ip: { remoteId: string; region: string },
  event: 'allocated' | 'released',
  opts: HookOptions = {}
): Promise<void> {
  if (!isCostProvider(owner.provider)) return;
  await withLedger(opts, (db, now) => {
    openOrClose(db, owner, 'reserved_ip', ip.remoteId, ip.region, event === 'allocated', {
      priceKey: priceKey(owner.provider as CostProvider, 'reserved_ip', 'ip', ip.region),
      quantity: 1,
    }, now);
  });
}
