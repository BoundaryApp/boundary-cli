import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import { and, eq } from 'drizzle-orm';
import { deployments, environments, migrations, projects, reservedIPs } from '../db/schema';
import { closeResource, hasBackfilled, insertResource, listRows, markBackfilled } from '../db/resource-ledger';
import type { WorkspaceDb } from '../db/workspace-db';
import { collectManagedResources } from '../utils/terraform-show-parser';
import { wantedInstanceType } from '../utils/instance-types';
import { extractPricedResources, priceKey } from './state-resources';
import type { CostProvider, Gap, LedgerResourceType } from './types';

/** `none`: no state file, or one without resources. `error`: the state could not be read (retry later). */
export type StateRead = { state: unknown } | { none: true } | { error: string };

export interface BackfillDeps {
  /** Terraform show JSON for an environment and provider. */
  readState(env: string, provider: string): Promise<StateRead>;
  now: Date;
}

const PROVIDERS: readonly string[] = ['hetzner', 'vultr', 'digitalocean', 'scaleway'];

function isCostProvider(p: string): p is CostProvider {
  return PROVIDERS.includes(p);
}

/** Price-key kind for a compute instance, as state-resources uses it. */
const INSTANCE_KIND: Record<CostProvider, string> = {
  hetzner: 'server',
  vultr: 'instance',
  digitalocean: 'droplet',
  scaleway: 'server',
};

/**
 * Default state reader: runs `terraform show -json` in `<workspaceRoot>/.boundary/<env>/<provider>/`
 * (the layout getDeploymentWorkingDir gives, without creating directories in another workspace).
 * Returns `none` without a terraform.tfstate or with no resources, and `error` when terraform
 * fails or prints invalid JSON. The error text is not kept: terraform output can hold secrets. Never throws.
 */
export function defaultReadState(workspaceRoot: string) {
  return async (env: string, provider: string): Promise<StateRead> => {
    const dir = join(workspaceRoot, '.boundary', env, provider);
    if (!existsSync(join(dir, 'terraform.tfstate'))) return { none: true };
    try {
      const { stdout } = await promisify(execFile)('terraform', ['show', '-json'], {
        cwd: dir,
        env: process.env,
        maxBuffer: 50 * 1024 * 1024,
      });
      const state = JSON.parse(stdout) as unknown;
      return collectManagedResources(state).length === 0 ? { none: true } : { state };
    } catch {
      return { error: 'terraform show failed' };
    }
  };
}

/** deployment_config is stored as JSON text, and may be encoded twice. */
function parseConfig(raw: unknown): unknown {
  let v = raw;
  for (let i = 0; i < 2 && typeof v === 'string'; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  return v;
}

/**
 * Plan and region for a destroyed deployment. `deploy` stores its options in deployment_config,
 * which carry the region but no machine size; a size is only known when the config also holds
 * `infrastructure.compute.{vcpus,ram_gb}`, from which the plan is derived the way the Terraform
 * generator does. Without one the price key is null and the report shows a no_price gap.
 */
export function planFromDeployment(
  provider: CostProvider,
  config: unknown,
  region: string | null
): { region: string | null; priceKey: string | null } {
  const cfgRegion = (config as { region?: unknown } | undefined)?.region;
  const r = region ?? (typeof cfgRegion === 'string' && cfgRegion ? cfgRegion : null);
  const plan = wantedInstanceType(provider, config);
  return { region: r, priceKey: plan && r ? priceKey(provider, INSTANCE_KIND[provider], plan, r) : null };
}

function identity(provider: string, type: string, remoteId: string): string {
  return `${provider}\u0000${type}\u0000${remoteId}`;
}

/**
 * Fills the ledger from records that predate it: Terraform state, destroyed deployments, migration
 * snapshots and reserved IPs. Runs once per environment (see hasBackfilled). A resource whose provider,
 * type and remote id already exist in the ledger, open or closed, is skipped.
 */
export async function backfillWorkspace(
  db: WorkspaceDb,
  // Unused here: state reading is injected (see defaultReadState(workspaceRoot)), and every other
  // source is in the ledger database itself. Kept so callers pass the workspace they backfill.
  _workspaceRoot: string,
  project: string,
  deps: BackfillDeps
): Promise<{ inserted: number; gaps: Gap[] }> {
  const gaps: Gap[] = [];
  let inserted = 0;

  const known = new Set(listRows(db).map((r) => identity(r.provider, r.resourceType, r.remoteId)));

  const deployRows = db
    .select({
      env: environments.name,
      provider: deployments.provider,
      status: deployments.status,
      region: deployments.region,
      instanceId: deployments.instanceId,
      config: deployments.deploymentConfig,
      startedAt: deployments.startedAt,
      createdAt: deployments.createdAt,
      updatedAt: deployments.updatedAt,
    })
    .from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .innerJoin(environments, eq(deployments.environmentId, environments.id))
    .where(eq(projects.name, project))
    .all();

  const migrationRows = db.select().from(migrations).where(eq(migrations.projectId, project)).all();
  const ipRows = db.select().from(reservedIPs).where(eq(reservedIPs.project, project)).all();

  const envNames = new Set<string>([
    ...deployRows.map((d) => d.env),
    ...migrationRows.map((m) => m.environmentId),
    ...ipRows.map((i) => i.environment).filter((e): e is string => !!e),
  ]);

  const startOf = (d: (typeof deployRows)[number]): Date | null => d.startedAt ?? d.createdAt ?? null;

  for (const env of [...envNames].sort()) {
    if (hasBackfilled(db, project, env)) continue;
    const envDeploys = deployRows.filter((d) => d.env === env && isCostProvider(d.provider));

    // Read state first (async); the database work below is one synchronous transaction.
    const states: { provider: CostProvider; show: unknown }[] = [];
    let failed = false;
    for (const provider of [...new Set(envDeploys.map((d) => d.provider as CostProvider))]) {
      let read: StateRead;
      try {
        read = await deps.readState(env, provider);
      } catch {
        read = { error: 'readState threw' };
      }
      if ('error' in read) {
        failed = true;
        gaps.push({
          kind: 'provider_unreachable',
          provider,
          project,
          environment: env,
          message: 'Could not read Terraform state; backfill will retry on the next run.',
        });
      } else if ('state' in read) {
        states.push({ provider, show: read.state });
      }
    }
    if (failed) continue;

    const newKeys: string[] = [];
    let envInserted = 0;
    try {
      db.transaction((tx) => {
        const txDb = tx as unknown as WorkspaceDb;
        const add = (
          provider: CostProvider,
          resourceType: LedgerResourceType,
          remoteId: string,
          f: {
            terraformAddress?: string | null;
            name?: string | null;
            region: string | null;
            createdAt: Date;
            destroyedAt: Date | null;
            priceKey: string | null;
            quantity: number;
          }
        ): void => {
          const key = identity(provider, resourceType, remoteId);
          if (known.has(key)) return;
          const id = insertResource(
            txDb,
            {
              project,
              environment: env,
              provider,
              account: null,
              resourceType,
              remoteId,
              terraformAddress: f.terraformAddress ?? null,
              name: f.name ?? null,
              region: f.region,
              createdAt: f.createdAt,
              destroyedAt: null,
              source: 'backfilled',
            },
            { startsAt: f.createdAt, priceKey: f.priceKey, quantity: f.quantity }
          );
          // closeResource sets destroyed_at and ends the open segment together.
          if (f.destroyedAt) closeResource(txDb, id, f.destroyedAt);
          known.add(key);
          newKeys.push(key);
          envInserted++;
        };

        // Current state.
        for (const { provider, show } of states) {
          const starts = envDeploys
            .filter((d) => d.provider === provider)
            .map(startOf)
            .filter((d): d is Date => d !== null)
            .sort((a, b) => a.getTime() - b.getTime());
          for (const res of extractPricedResources(provider, show)) {
            add(provider, res.resourceType, res.remoteId, {
              terraformAddress: res.terraformAddress,
              name: res.name,
              region: res.region,
              createdAt: res.createdAt ?? starts[0] ?? deps.now,
              destroyedAt: null,
              priceKey: res.priceKey,
              quantity: res.quantity,
            });
          }
        }

        // Destroyed deployments. Without an instance id there is nothing to key the row on, so it is skipped.
        for (const d of envDeploys) {
          if (d.status !== 'destroyed' || !d.instanceId) continue;
          const provider = d.provider as CostProvider;
          const start = startOf(d);
          if (!start) continue;
          const end = d.updatedAt && d.updatedAt.getTime() > start.getTime() ? d.updatedAt : start;
          const plan = planFromDeployment(provider, parseConfig(d.config), d.region);
          add(provider, 'instance', d.instanceId, {
            region: plan.region,
            createdAt: start,
            destroyedAt: end,
            priceKey: plan.priceKey,
            quantity: 1,
          });
        }

        // Snapshots from migrations: size and region are unknown, so the price key is null.
        for (const m of migrationRows) {
          if (m.environmentId !== env || !isCostProvider(m.provider)) continue;
          const ids = Array.isArray(m.snapshotIds) ? (m.snapshotIds as unknown[]) : [];
          const start = m.startedAt ?? deps.now;
          for (const id of ids) {
            if (typeof id !== 'string' || id === '') continue;
            add(m.provider, 'snapshot', id, {
              region: null,
              createdAt: start,
              destroyedAt: m.status === 'cleaned_up' && m.updatedAt && m.updatedAt > start ? m.updatedAt : null,
              priceKey: null,
              quantity: 0,
            });
          }
        }

        // Reserved IPs, keyed by address.
        for (const ip of ipRows) {
          if (ip.environment !== env || !isCostProvider(ip.provider)) continue;
          const start = ip.allocatedAt ?? ip.createdAt;
          if (!start) continue;
          add(ip.provider, 'reserved_ip', ip.ip, {
            region: ip.region,
            createdAt: start,
            destroyedAt: ip.releasedAt && ip.releasedAt > start ? ip.releasedAt : null,
            priceKey: priceKey(ip.provider, 'reserved_ip', 'ip', ip.region),
            quantity: 1,
          });
        }

        markBackfilled(txDb, project, env);
      });
      inserted += envInserted;
    } catch (err) {
      // Rolled back: forget this environment's keys so a later run can insert them.
      for (const k of newKeys) known.delete(k);
      throw err;
    }
  }

  return { inserted, gaps };
}
