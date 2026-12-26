/**
 * `boundary-cli archive <environment> --host <user@address>`: archive a server Boundary didn't
 * deploy. A host context stands in for the Terraform one, a read-only inventory proposes what to
 * keep, and with `--destroy` the provider's API deletes the server once the archive verifies.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import os from 'os';
import fs from 'fs-extra';
import path from 'path';
import dns from 'dns';
import net from 'net';
import type { Provider } from '../types/index';
import { getInfrastructureWorkspaceRoot, inferProjectName, getBoundaryDir, getBoundaryLogsDir } from '../utils/paths';
import { sourceDeployCredentials } from '../utils/deploy-credentials';
import { RunEvents } from '../utils/run-events';
import { emitJson } from '../utils/json-output';
import { outcomeFromError, endRun, runPhaseList, COMPLETED, type RunOutcome } from '../utils/phase-runner';
import { refusedHostPlan } from '../utils/archive-plan-json';
import { resolveStore, LocalArchiveStore } from '../utils/archive-store';
import { loggingFetch, confirmEnvironment, runRootScript, runAppSteps, stopDocker, startApp, takeServerLock, takeSnapshot } from '../utils/server-ops';
import { dockerStopScript } from '../utils/migration-docker';
import { verifyStream } from '../utils/archive-store';
import { CLI_VERSION } from '../utils/version';
import { removeFromKnownHosts } from './destroy';
import { copyEntry, type ArchivePhase } from './archive';
import { findRecordsByAddress, deleteAddressRecord, type AddressRecord } from '../providers/cloudflare-records';
import { findInfrastructureConfig } from '../utils/config-loader';
import {
  extractLifecycleMigrateFromConfig,
  isDockerVolumeRef,
  dockerVolumeName,
  LifecycleMigrateSchema,
  LifecycleArchiveSchema,
  type LifecycleMigrate,
} from '../utils/lifecycle-update';
import { listEnvironmentMigrations, hostArchivedFrom, archivedFrom, saveMigration, createMigration, environmentRuns, ACTIVE_MIGRATION_STATUSES, type MigrationRecord } from '../db/migration-records';
import { sshExec } from '../utils/ssh-remote';
import { resolveIdentity } from '../utils/ssh-target';
import { MigrationRunLog, errorMessage, secretValues } from '../utils/migration-log';
import { RunRefusal } from '../utils/phase-runner';
import type { LeftoverJson, TemporaryServer } from '../utils/snapshot-run-json';
import { generateId } from '../utils/id';
import {
  dockerProbeScript,
  parseDockerProbe,
  assessDockerDefaults,
  dockerAppState,
  dockerVolumesScript,
  parseDockerVolumes,
  parseDockerVolumeUsers,
  resolveDockerVolume,
} from '../utils/migration-docker';
import { describeArchiveContents, inventoryScript, WHOLE_FILESYSTEM_SOURCE, parseInventory, streamName, sha256SumsText, restoreGuide, restartAfterFailure, lockOnResume, deleteArchiveDecision, type ArchiveManifest, type NativeDatabaseRecord, type ArchiveEntry, type ArchiveOwners, type ComposeProject, type Compression } from '../utils/archive-format';
import {
  hostInventoryScript,
  parseHostInventory,
  proposeEntries,
  localImages,
  nativeSizesScript,
  parseNativeSizes,
  systemctlActiveScript,
  parseActiveUnits,
  systemctlScript,
  type ProposedEntry,
  type NativeDatabasePlan,
} from '../utils/host-inventory';
import { matchInstance, bareInstanceId, instanceClientFor, backupNote, PROVIDER_NAMES, type InstanceClient, type InstanceDetails } from '../providers/instances';
import { firstEnv, type FetchLike } from '../providers/snapshots';
import { hostArchivePlanDocument, type PlanPath } from '../utils/archive-plan-json';
import type { ServerContext, AppControl } from '../utils/server-ops';
import type { ArchiveOptions, ArchiveDetails, ArchivePlan } from './archive';
import { installRunSignals, handleInterrupt, forwardFor, isInterrupting } from '../utils/run-signals';
import { handOverToInterrupt } from '../utils/interrupt-state';
import { snapshotClientFor } from '../providers/snapshots';

/** Providers host mode can match an instance at and delete it through. */
export const HOST_PROVIDERS: Provider[] = ['vultr', 'hetzner', 'digitalocean', 'scaleway'];

export interface HostArchiveOptions extends ArchiveOptions {
  /** `user@address`; the user must be root. */
  host: string;
  /** Restrict instance matching to this provider (the positional `[provider]`). */
  only?: Provider | undefined;
  paths?: string[] | undefined;
  extraPaths?: string[] | undefined;
  acceptProposed?: boolean | undefined;
  stop?: string | undefined;
  start?: string | undefined;
  /** Agree to stop databases that run as systemd services for the copy (`--stop-services`). */
  stopServices?: boolean | undefined;
  destroy?: boolean | undefined;
  destroyVolumes?: boolean | undefined;
  store?: string | undefined;
  /** The instance the picker powered on for this archive; powered off again at the end without --destroy. */
  poweredOn?: { provider: Provider; id: string } | undefined;
  /** true: archive `/` only. 'ask': offer whole filesystem or the proposal through io.chooseScope. */
  wholeFilesystem?: boolean | 'ask' | undefined;
  /** Stored in details; never added to snapshotIds. */
  sourceSnapshot?: { provider: Provider; id: string; name: string } | undefined;
  /** The server a snapshot run booted the snapshot on, for run.start and the plan document. */
  temporaryServer?: TemporaryServer | undefined;
  /** What earlier killed snapshot runs left, for the plan document. */
  earlierRunLeftovers?: LeftoverJson[] | undefined;
  /** Called when the run removes its signal handlers, before it releases the server lock. */
  onSignalsReleased?: (() => void) | undefined;
  /** Awaited in the interrupt handler, with the interrupted outcome, before process.exit. */
  onInterruptExit?: ((outcome: RunOutcome) => Promise<void>) | undefined;
}

/** What a host run needs to resume; stored as the record's `details`. */
export interface HostArchiveDetails extends ArchiveDetails {
  origin: 'host';
  hostUser: string;
  /** The provider the record is keyed by: the matched instance's, or `none`. */
  recordProvider: string;
  instance: InstanceDetails | null;
  /** True when this run deletes the instance (`--destroy`). */
  destroyServer: boolean;
  dnsRecords: AddressRecord[];
  /** Volume IDs `--destroy-volumes` deletes after the instance. */
  deleteVolumes: string[];
  /** Records, instance and volumes already deleted, so a resume skips them. */
  deleted?: string[];
  stopCommand?: string;
  startCommand?: string;
  /**
   * Databases outside containers whose systemd units the stop phase stops, after the Docker
   * defaults. `stoppedAt` is set, and saved, before the stop for each unit that was active then;
   * a start after a failure starts only those.
   */
  nativeServices?: NativeService[];
  /** The instance the picker powered on for this archive, or null. */
  poweredOn?: { provider: Provider; id: string } | null;
  /** The provider snapshot this archive was read from (`archive --snapshot`). Not in the record's snapshotIds. */
  sourceSnapshot?: { provider: Provider; id: string; name: string };
  /** What the proposal saw or proposed but the archive doesn't hold; empty for a whole-filesystem archive. */
  notArchived: Array<{ source: string; bytes: number; reason: string }>;
  inventory: {
    arch: string | null;
    owners: ArchiveOwners;
    composeProjects: ComposeProject[];
    localImages: string[];
    /** Every database the inventory found outside a container, for the manifest. */
    nativeDatabases?: NativeDatabaseRecord[];
  };
}

export interface NativeService {
  process: string;
  unit: string;
  version: string | null;
  dataDir: string | null;
  stoppedAt?: string;
}

export interface HostArchivePlan extends ArchivePlan {
  details: HostArchiveDetails | null;
  proposal: ReturnType<typeof proposeEntries>;
  instance: InstanceDetails | null;
  destroyRefusal: string | null;
  dnsRecords: AddressRecord[];
  stillBilling: string[];
  /** Compose containers that exist but aren't running: the defaults neither stop nor start them. */
  stoppedContainers: string[];
}

/** Side effects the plan and run go through, so tests can stand in for SSH and the APIs. */
export interface HostIo {
  /** Run a script as root on the server and return its stdout. */
  exec(script: string): Promise<string>;
  clients(): Partial<Record<Provider, InstanceClient>>;
  findDnsRecords(addresses: string[]): Promise<AddressRecord[] | null>;
  /** Every migration record for the project's environment, any provider, newest first. */
  environmentRecords(): Promise<MigrationRecord[]>;
  /** `<environment>/<provider>` for each Terraform state in the workspace that mentions this instance ID. */
  terraformMentions(instanceId: string): Promise<string[]>;
  /** Providers with Terraform state for this environment in the workspace. */
  terraformProviders(): Promise<string[]>;
  /** The addresses a host name resolves to; an IP address resolves to itself. */
  resolve(address: string): Promise<string[]>;
  /** Ask which proposed entries to keep; absent without a terminal. */
  choose?: ((proposal: ProposedEntry[]) => Promise<string[]>) | undefined;
  /** Ask whether to stop these databases' units for the copy; absent without a terminal. */
  confirmServices?: ((dbs: NativeDatabasePlan[]) => Promise<boolean>) | undefined;
  /** Ask whether to archive the whole file system or the proposed paths; absent without a terminal. */
  chooseScope?: ((p: { wholeBytes: number; proposal: ProposedEntry[] }) => Promise<'whole' | 'paths'>) | undefined;
}

export function parseHostTarget(target: string): { user: string; address: string } {
  const at = target.lastIndexOf('@');
  const user = at > 0 ? target.slice(0, at) : '';
  const address = at > 0 ? target.slice(at + 1).replace(/^\[(.*)\]$/, '$1') : target;
  if (!user || !address) throw new RunRefusal(`--host takes user@address, for example root@203.0.113.10; got ${target}.`);
  if (user !== 'root') throw new RunRefusal(`archive reads every path as root, so --host needs root@${address}, not ${user}@${address}.`);
  return { user, address };
}

/** Steps for `--stop`/`--start`: one `run` step each, as root in /root. */
function hostMigrate(options: HostArchiveOptions): LifecycleMigrate {
  return LifecycleMigrateSchema.parse({
    ...(options.stop || options.start ? { workdir: '/root' } : {}),
    stop: options.stop ? [{ run: options.stop }] : [],
    start: options.start ? [{ run: options.start }] : [],
  });
}

/** `<environment>/<provider>` for each Terraform state in the workspace that mentions this instance ID. */
export async function terraformStatesMentioning(instanceId: string): Promise<string[]> {
  const root = getBoundaryDir();
  if (!instanceId || !(await fs.pathExists(root))) return [];
  const found: string[] = [];
  for (const env of await fs.readdir(root)) {
    if (env.startsWith('.')) continue;
    const envDir = path.join(root, env);
    if (!(await fs.stat(envDir)).isDirectory()) continue;
    for (const p of await fs.readdir(envDir)) {
      const state = path.join(envDir, p, 'terraform.tfstate');
      if ((await fs.pathExists(state)) && (await fs.readFile(state, 'utf8')).includes(instanceId)) found.push(`${env}/${p}`);
    }
  }
  return found;
}

/** The run directory for host archives of an environment; it has no Terraform. */
export function hostWorkingDir(environment: string): string {
  return path.join(getBoundaryDir(), 'host', environment);
}

/**
 * The context `archive --host` runs with. `config` is the workspace's infra.json when there is
 * one, else `{}`: it only names the project and the store.
 */
export async function buildHostContext(options: HostArchiveOptions, log: MigrationRunLog): Promise<ServerContext<HostArchiveOptions>> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const project = inferProjectName();
  const { address } = parseHostTarget(options.host);
  let config: unknown = {};
  try {
    config = (await findInfrastructureConfig({ projectRoot: workspaceRoot, environment: options.environment })).config;
  } catch {
    config = {};
  }
  const migrate = hostMigrate(options);
  const identity = resolveIdentity(options.identity);
  if (identity && !(await fs.pathExists(identity))) throw new Error(`SSH identity file not found: ${identity}`);
  const workingDir = hostWorkingDir(options.environment);
  await fs.mkdirp(workingDir);
  log.event('context', { workingDir, host: address, identity: identity ?? null, stop: Boolean(options.stop), start: Boolean(options.start) });
  return {
    options,
    command: 'archive',
    project,
    workspaceRoot,
    workingDir,
    config,
    migrate: { ...extractLifecycleMigrateFromConfig({}), ...migrate },
    host: address,
    identity,
    sshOpts: { identity, batchMode: true, connectTimeout: 15 },
    envVars: {},
    secretSources: [],
    workdir: migrate.workdir as string | undefined,
    appUser: 'root',
    log,
  };
}

/** The default HostIo: SSH as root, the providers' APIs, boundary.db and the workspace. */
export function defaultHostIo(ctx: ServerContext<HostArchiveOptions>, fetchFn: FetchLike): HostIo {
  return {
    exec: (script) => sshExec(ctx.host, 'root', script, ctx.sshOpts),
    clients: () => {
      const out: Partial<Record<Provider, InstanceClient>> = {};
      for (const p of HOST_PROVIDERS) {
        const c = instanceClientFor(p, fetchFn);
        if (c) out[p] = c;
      }
      return out;
    },
    findDnsRecords: async (addresses) => {
      const token = firstEnv(['TF_VAR_cloudflare_api_token', 'CLOUDFLARE_API_TOKEN']);
      return token ? findRecordsByAddress(token, addresses, fetchFn) : null;
    },
    environmentRecords: () => listEnvironmentMigrations(ctx.project, ctx.options.environment),
    terraformProviders: async () => {
      const envDir = path.join(getBoundaryDir(), ctx.options.environment);
      if (!(await fs.pathExists(envDir))) return [];
      const found: string[] = [];
      for (const p of await fs.readdir(envDir)) {
        const state = path.join(envDir, p, 'terraform.tfstate');
        if (!(await fs.pathExists(state))) continue;
        const parsed = JSON.parse(await fs.readFile(state, 'utf8')) as { resources?: unknown[] };
        if ((parsed.resources ?? []).length > 0) found.push(p);
      }
      return found;
    },
    terraformMentions: terraformStatesMentioning,
    resolve: async (address) => {
      if (net.isIP(address)) return [address];
      const all = await dns.promises.lookup(address, { all: true });
      return all.map((a) => a.address);
    },
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** The `lifecycle` block a target infra.json needs to restore an archive with these entries. */
export function lifecycleSnippet(entries: Array<Pick<ArchiveEntry, 'source' | 'role'>>, stop?: string, start?: string): string {
  const migrate: Record<string, unknown> = { data_paths: entries.filter((e) => e.role === 'data').map((e) => e.source) };
  if (stop && start) {
    migrate['workdir'] = '/root';
    migrate['stop'] = [{ run: stop }];
    migrate['start'] = [{ run: start }];
  }
  const block = { migrate, archive: { extra_paths: entries.filter((e) => e.role === 'extra').map((e) => e.source) } };
  return JSON.stringify(block, null, 2);
}

/** Refusals that must stop host mode before it touches the server. */
export async function hostPreconditions(ctx: ServerContext<HostArchiveOptions>, io: HostIo): Promise<void> {
  const env = ctx.options.environment;
  const tf = await io.terraformProviders();
  if (tf.length > 0) {
    throw new RunRefusal(
      `${env} has Terraform state for ${tf.join(', ')} in this workspace, so Boundary deployed it. ` +
        `Archive it with \`boundary-cli archive ${env} ${tf[0]}\` instead.`
    );
  }
  const records = environmentRuns(await io.environmentRecords());
  // A plain archive leaves its Terraform state empty, so the state check above doesn't catch it.
  const archived = hostArchivedFrom(records) ?? archivedFrom(records);
  if (archived) {
    throw new RunRefusal(`${env} is already archived as ${archived.archiveId}. Restore it, or use \`--delete ${archived.archiveId} --forget\`, before archiving it again.`);
  }
  // A run read from a snapshot can't be resumed: its temporary server is gone. Unfinished, it doesn't block a new run.
  const active = records.find((r) => ACTIVE_MIGRATION_STATUSES.has(r.status) && !r.details['sourceSnapshot']);
  if (active) {
    const hint = active.kind === 'archive' && active.details['origin'] === 'host' ? ' Continue it with --resume.' : '';
    throw new RunRefusal(`A ${active.kind} run (${active.id}) for ${env} is ${active.status}.${hint}`);
  }
}

/** Which entries to keep: `--path`/`--extra-path`, the proposal (`--accept-proposed`, a dry run), or the user's pick. */
async function chosenEntries(
  options: HostArchiveOptions,
  proposal: ProposedEntry[],
  io: HostIo
): Promise<Array<{ source: string; role: 'data' | 'extra' }>> {
  if ((options.paths?.length ?? 0) > 0 || (options.extraPaths?.length ?? 0) > 0) {
    return [
      ...(options.paths ?? []).map((source) => ({ source, role: 'data' as const })),
      ...(options.extraPaths ?? []).map((source) => ({ source, role: 'extra' as const })),
    ];
  }
  if (options.acceptProposed || options.dryRun) return proposal.map(({ source, role }) => ({ source, role }));
  if (!io.choose) {
    throw new RunRefusal('Without a terminal, pass --accept-proposed to keep the proposed paths, or name them with --path and --extra-path.');
  }
  const picked = new Set(await io.choose(proposal));
  return proposal.filter((e) => picked.has(e.source)).map(({ source, role }) => ({ source, role }));
}

/** Instance details for the plan, as the confirmation and the manifest name them. */
export function instanceLine(i: InstanceDetails): string {
  return `${i.label} (${PROVIDER_NAMES[i.provider] ?? i.provider} ${i.id}${i.region ? `, ${i.region}` : ''}${i.plan ? `, ${i.plan}` : ''}${i.createdAt ? `, created ${i.createdAt.slice(0, 10)}` : ''})`;
}

/**
 * Inventory the server, match it to a provider instance, settle the entries and measure them.
 * Collects every refusal before returning, as the environment plan does. `destroyRefusal` is
 * kept apart: it stops only `--destroy`, never the archive.
 */
export async function planHostArchive(ctx: ServerContext<HostArchiveOptions>, store: LocalArchiveStore, io: HostIo): Promise<HostArchivePlan> {
  const { options } = ctx;
  const refusals: string[] = [];
  const warnings: string[] = [];
  const plan: HostArchivePlan = {
    details: null, warnings, refusals, paths: [], store: null, snapshot: false, destroy: [], keep: [], state: null,
    proposal: { proposed: [], seen: [], refusals: [], nativeDatabases: [] }, instance: null, destroyRefusal: null, dnsRecords: [], stillBilling: [], stoppedContainers: [],
  };
  if (Boolean(options.stop) !== Boolean(options.start)) refusals.push('Pass both --stop and --start, or neither to use the Docker defaults.');
  if (options.destroyVolumes && !options.destroy) refusals.push('--destroy-volumes only applies with --destroy.');

  const invOut = await ctx.log.span('host inventory', () => io.exec(hostInventoryScript())).catch((err) => {
    throw new RunRefusal(`archive reads the server as root over SSH, and that failed: ${errorMessage(err)}`);
  });
  const inv = parseHostInventory(invOut);
  ctx.log.event('host.inventory', {
    containers: inv.containers.length, volumes: [...inv.volumes.keys()], native: inv.native, metadata: inv.metadata, compose: inv.composeProjects,
  });
  const nativePaths = inv.nativeDatabases.flatMap((d) => [d.dataDir, d.configPath]).filter((p): p is string => Boolean(p));
  if (nativePaths.length > 0) {
    const sizes = parseNativeSizes(await ctx.log.span('native database folders', () => io.exec(nativeSizesScript(nativePaths))));
    for (const d of inv.nativeDatabases) {
      if (d.dataDir) d.bytes = sizes.get(d.dataDir) ?? 0;
      if (d.configPath && !sizes.has(d.configPath)) d.configPath = null;
    }
  }
  const proposal = proposeEntries(inv, {
    customSteps: Boolean(options.stop && options.start),
    stopServices: Boolean(options.stopServices),
    canAsk: Boolean(io.confirmServices),
  });
  plan.proposal = proposal;
  refusals.push(...proposal.refusals);
  plan.stoppedContainers = inv.containers.filter((c) => c.composeProject && c.state !== 'running').map((c) => c.name);

  const explicitPaths = (options.paths?.length ?? 0) > 0 || (options.extraPaths?.length ?? 0) > 0;
  if (options.wholeFilesystem === true && explicitPaths) refusals.push("--whole-filesystem can't be combined with --path or --extra-path.");
  let whole = options.wholeFilesystem === true;
  if (options.wholeFilesystem === 'ask' && io.chooseScope && !explicitPaths && !options.acceptProposed) {
    const out = parseInventory(
      await ctx.log.span('measure whole filesystem', () => io.exec(inventoryScript([{ serverPath: WHOLE_FILESYSTEM_SOURCE, wholeFilesystem: true }])))
    );
    whole = (await io.chooseScope({ wholeBytes: out.paths.get(WHOLE_FILESYSTEM_SOURCE)?.bytes ?? 0, proposal: proposal.proposed })) === 'whole';
  }
  const chosen = whole ? [{ source: WHOLE_FILESYSTEM_SOURCE, role: 'data' as const }] : await chosenEntries(options, proposal.proposed, io);
  if (chosen.length === 0) refusals.push('No paths to archive. Name them with --path and --extra-path.');
  for (const c of whole ? [] : chosen) {
    if (c.role === 'extra' && isDockerVolumeRef(c.source)) refusals.push(`${c.source}: Docker volumes go in --path, not --extra-path.`);
  }
  if (!whole) {
    try {
      LifecycleMigrateSchema.parse({ data_paths: chosen.filter((c) => c.role === 'data').map((c) => c.source) });
      LifecycleArchiveSchema.parse({ extra_paths: chosen.filter((c) => c.role === 'extra' && !isDockerVolumeRef(c.source)).map((c) => c.source) });
    } catch (err) {
      refusals.push(`These paths can't be archived: ${errorMessage(err)}`);
    }
  }
  if (refusals.length > 0) return plan;

  // Resolve Docker volumes to their directories, with the labels restore recreates them with.
  const refs = chosen.filter((c) => isDockerVolumeRef(c.source));
  const resolved = new Map<string, { name: string; path: string; labels: Record<string, string> }>();
  if (refs.length > 0) {
    const out = await ctx.log.span('docker volumes', () => io.exec(dockerVolumesScript()));
    const volumes = parseDockerVolumes(out);
    const users = parseDockerVolumeUsers(out);
    for (const r of refs) {
      try {
        const v = resolveDockerVolume(r.source, dockerVolumeName(r.source), volumes, users);
        const labelsOut = await io.exec(`docker volume inspect -f '{{json .Labels}}' '${v.name}'`);
        const labels = (JSON.parse(labelsOut.trim() || 'null') as Record<string, string> | null) ?? {};
        resolved.set(r.source, { name: v.name, path: v.path, labels });
      } catch (err) {
        refusals.push(errorMessage(err));
      }
    }
  }
  const sources = chosen.map((c) => {
    const v = resolved.get(c.source);
    return { ...c, serverPath: v?.path ?? c.source, volumeName: v?.name, ...(whole ? { wholeFilesystem: true } : {}) };
  });
  const measured = parseInventory(await ctx.log.span('inventory', () => io.exec(inventoryScript(sources))));
  plan.paths = sources.map((s): PlanPath => {
    const p = measured.paths.get(s.serverPath);
    return {
      source: s.source, serverPath: s.serverPath, role: s.role, kind: p?.kind ?? 'missing',
      bytes: p?.bytes ?? 0, files: p?.files ?? 0, dockerVolume: s.volumeName ?? null,
    };
  });
  const missing = plan.paths.filter((p) => p.kind === 'missing');
  if (missing.length > 0) refusals.push(`These paths don't exist on the server:\n  ${missing.map((m) => m.source).join('\n  ')}`);
  const compression: Compression = measured.zstd ? 'zstd' : 'gzip';
  const total = plan.paths.reduce((n, e) => n + e.bytes, 0);
  const free = await store.freeBytes();
  plan.store = { root: store.root, freeBytes: free };
  if (free < total) refusals.push(`The store at ${store.root} has ${formatBytes(free)} free; the paths hold ${formatBytes(total)} before compression.`);

  // The Docker defaults stop what runs now and start only that again. Nothing running is fine.
  let docker: AppControl['docker'];
  const customSteps = Boolean(options.stop && options.start);
  if (!customSteps) {
    const probe = parseDockerProbe(await ctx.log.span('docker probe', () => io.exec(dockerProbeScript())));
    const assessment = assessDockerDefaults(probe, []);
    const blockers = assessment.blockers.filter((b) => !/^No containers are running|^Docker is not running/.test(b));
    if (blockers.length > 0) {
      refusals.push(`The Docker defaults can't be used on this server:\n  ${blockers.join('\n  ')}\nPass --stop and --start instead.`);
    }
    warnings.push(...assessment.warnings);
    docker = dockerAppState(assessment.containers, [], probe.curl);
  }

  // Match the server to a provider instance; DNS records follow the addresses it has.
  const addresses = await io.resolve(ctx.host).catch((err) => {
    warnings.push(`Couldn't resolve ${ctx.host}: ${errorMessage(err)}`);
    return [] as string[];
  });
  const address = addresses.find((a) => net.isIPv4(a)) ?? addresses[0] ?? ctx.host;
  const match = await ctx.log.span('match instance', () =>
    matchInstance({ address, metadata: inv.metadata, ...(options.only ? { only: options.only } : {}), clients: io.clients() })
  );
  warnings.push(...match.warnings);
  plan.instance = match.instance;
  plan.destroyRefusal = match.destroyRefusal;
  if (match.instance && !plan.destroyRefusal) {
    const managed = await io.terraformMentions(bareInstanceId(match.instance));
    if (managed.length > 0) {
      plan.destroyRefusal =
        `${match.instance.label} is in the Terraform state of ${managed.join(', ')} in this workspace, so Boundary manages it there. ` +
        'Archive that environment with `boundary-cli archive` instead.';
    }
  }
  // Only the matched instance's addresses were checked against its metadata; a name can resolve to other servers too.
  const dnsAddresses = match.instance ? match.instance.addresses : addresses;
  // A snapshot run boots on a new server whose address the provider may have recycled: records
  // that point at it belong to some earlier server, so they are neither looked up nor deleted.
  const sourceSnapshot = Boolean(options.sourceSnapshot);
  const dnsRecords = sourceSnapshot
    ? []
    : await io.findDnsRecords(dnsAddresses).catch((err) => {
        warnings.push(`Couldn't list Cloudflare records: ${errorMessage(err)}`);
        return null;
      });
  plan.dnsRecords = dnsRecords ?? [];

  const destroying = Boolean(options.destroy && match.instance && !plan.destroyRefusal);
  const instance = match.instance;
  plan.snapshot = destroying && !options.skipSnapshot;
  if (destroying && instance) {
    plan.destroy = [
      ...plan.dnsRecords.map((r) => `Cloudflare ${r.type} ${r.name} -> ${r.content} (zone ${r.zoneName})`),
      `instance ${instanceLine(instance)}`,
      ...(options.destroyVolumes ? instance.volumes.map((v) => `volume ${v.name} (${v.id})`) : []),
    ];
    plan.stillBilling = [
      ...(options.destroyVolumes ? [] : instance.volumes.map((v) => `volume ${v.name} (${v.id}, ${formatBytes(v.bytes)})`)),
      ...instance.reservedIps.map((ip) => `reserved IP ${ip}`),
      ...(plan.snapshot ? ['the snapshot this run takes, until `archive --cleanup`'] : []),
      ...(instance.backups ? [backupNote(instance.provider)] : []),
    ];
    if (sourceSnapshot) {
      // No DNS lookup and the source snapshot still exists, so neither warning applies.
    } else if (dnsRecords === null) warnings.push('TF_VAR_cloudflare_api_token is not set, so no DNS records were looked up; records at other DNS providers are never checked.');
    else warnings.push('Only Cloudflare was checked for DNS records pointing at the server.');
    if (options.skipSnapshot && !sourceSnapshot) {
      warnings.push(
        `With --skip-snapshot the archive is the only copy left once the server is deleted.${instance.backups ? ` ${backupNote(instance.provider)}` : ''}`
      );
    }
  } else {
    const server = `the server itself${instance ? `, ${instanceLine(instance)}` : ` at ${ctx.host}`}`;
    const powered = options.poweredOn;
    plan.stillBilling = [
      powered && powered.provider !== 'scaleway'
        ? `${server}: powered off again at the end; ${PROVIDER_NAMES[powered.provider] ?? powered.provider} bills a stopped instance until you delete it`
        : powered
          ? `${server}: powered off again at the end`
          : `${server}: it keeps running and billing until you delete it`,
    ];
  }
  plan.keep = plan.stillBilling;
  if (refusals.length > 0) return plan;

  const entries: ArchiveEntry[] = sources.map((s, index) => {
    const p = measured.paths.get(s.serverPath)!;
    const v = resolved.get(s.source);
    return {
      index,
      source: s.source,
      role: s.role,
      kind: p.kind === 'file' ? 'file' : 'dir',
      serverPath: s.serverPath,
      ...(v ? { dockerVolume: { name: v.name, labels: v.labels } } : {}),
      ...(whole ? { wholeFilesystem: true as const } : {}),
      bytes: p.bytes,
      files: p.files,
      stream: streamName(index, compression),
    };
  });
  if (!destroying && docker && docker.containers.length > 0) {
    plan.stillBilling.push(
      `the ${docker.containers.length} running containers this archive stops stay stopped afterwards; \`docker start\` them on the server if it should keep serving`
    );
  }
  const nativeServices: NativeService[] = proposal.nativeDatabases
    .filter((db) => db.action === 'stop' && db.unit)
    .map((db) => ({ process: db.process, unit: db.unit!, version: db.version, dataDir: db.dataDir }));
  if (!destroying && nativeServices.length > 0) {
    const one = nativeServices.length === 1;
    plan.stillBilling.push(
      `${joinAnd(nativeServices.map((n) => n.unit))}, which this archive stops, ${one ? 'stays' : 'stay'} stopped afterwards; ` +
        `\`systemctl start\` ${one ? 'it' : 'them'} on the server if it should keep serving`
    );
  }
  const { user } = parseHostTarget(options.host);
  const kept = new Set(chosen.map((c) => c.source));
  const notArchived = whole
    ? []
    : [...proposal.seen, ...proposal.proposed.filter((e) => !kept.has(e.source))].map(({ source, bytes, reason }) => ({ source, bytes, reason }));
  plan.details = {
    origin: 'host',
    phases: [...(plan.snapshot ? (['snapshot'] as const) : []), 'stop', 'copy', 'verify-archive', 'destroy', 'record'],
    archiveId: `${new Date().toISOString().slice(0, 10)}-${generateId().slice(0, 8)}`,
    storePath: store.root,
    compression,
    entries,
    instanceId: instance?.id ?? '',
    host: ctx.host,
    hostUser: user,
    recordProvider: instance?.provider ?? 'none',
    instance,
    poweredOn: options.poweredOn ?? null,
    ...(options.sourceSnapshot ? { sourceSnapshot: options.sourceSnapshot } : {}),
    notArchived,
    destroyServer: destroying,
    dnsRecords: destroying ? plan.dnsRecords : [],
    deleteVolumes: destroying && options.destroyVolumes && instance ? instance.volumes.map((v) => v.id) : [],
    region: instance?.region ?? null,
    size: instance?.plan ?? null,
    image: null,
    osRelease: measured.osRelease ?? inv.osRelease,
    arch: inv.arch,
    imageDigests: measured.imageDigests,
    destroy: plan.destroy,
    keep: plan.keep,
    appSteps: customSteps ? 'config' : 'docker',
    ...(docker ? { docker } : {}),
    ...(!customSteps && nativeServices.length > 0 ? { nativeServices } : {}),
    ...(options.stop ? { stopCommand: options.stop } : {}),
    ...(options.start ? { startCommand: options.start } : {}),
    inventory: {
      arch: inv.arch,
      owners: inv.owners,
      composeProjects: inv.composeProjects,
      localImages: localImages(inv),
      ...(inv.nativeDatabases.length > 0
        ? { nativeDatabases: inv.nativeDatabases.map(({ process, unit, version, dataDir }) => ({ process, unit, version, dataDir })) }
        : {}),
    },
  };
  return plan;
}

export function printHostPlan(ctx: ServerContext<HostArchiveOptions>, plan: HostArchivePlan): void {
  const { options } = ctx;
  const d = plan.details;
  console.log(chalk.blue.bold(`\nHost archive${d ? ` ${d.archiveId}` : ' (refused)'} of ${options.host}`));
  console.log(
    `  Instance: ${plan.instance ? instanceLine(plan.instance) : 'not matched; the provider is recorded as unknown'}`
  );
  if (plan.destroyRefusal) console.log(chalk.yellow(`  --destroy isn't possible: ${plan.destroyRefusal}`));
  console.log('  Proposed:');
  for (const e of plan.proposal.proposed) console.log(`    ${e.source}: ${formatBytes(e.bytes)}${e.role === 'extra' ? ' (extra)' : ''} - ${e.reason}`);
  if (plan.proposal.seen.length > 0) {
    console.log(chalk.gray('  Seen, not proposed (add with --path):'));
    for (const e of plan.proposal.seen) console.log(chalk.gray(`    ${e.source}: ${formatBytes(e.bytes)} - ${e.reason}`));
  }
  if (plan.paths.length > 0) {
    console.log('  Archived:');
    for (const p of plan.paths) {
      const what = p.dockerVolume ? `${p.source} (${p.serverPath})` : p.source;
      console.log(`    ${what}: ${p.kind === 'missing' ? 'missing' : `${formatBytes(p.bytes)}, ${p.files} entries`}${p.role === 'extra' ? ' (extra)' : ''}`);
    }
  }
  if (plan.stoppedContainers.length > 0) {
    console.log(chalk.gray(`  Stopped Compose containers, left as they are: ${plan.stoppedContainers.join(', ')}`));
  }
  if (d) {
    console.log(`  Store: ${path.join(d.storePath, ctx.project, options.environment, d.archiveId)}`);
    console.log(`  Compression: ${d.compression}`);
    const running = d.docker?.containers.length ?? 0;
    console.log(`  App: ${d.appSteps === 'config' ? 'the --stop and --start commands' : running > 0 ? `stop the ${running} running containers` : 'nothing is running, so nothing is stopped or started'}`);
    for (const n of d.nativeServices ?? []) {
      console.log(`  Database: stop ${n.unit} (${n.process}${n.version ? ` ${n.version}` : ''})`);
    }
    console.log(`  Phases: ${d.phases.join(', ')}`);
    if (d.poweredOn && !d.destroyServer) console.log('  Powered on for this archive; powered off again at the end.');
    if (d.inventory.localImages.length > 0) {
      console.log(chalk.yellow(`  Built on the server, not pullable: ${d.inventory.localImages.join(', ')}`));
    }
  }
  if (plan.destroy.length > 0) {
    console.log('  Deleted after the archive is checked:');
    for (const a of plan.destroy) console.log(`    ${a}`);
  }
  if (plan.stillBilling.length > 0) {
    console.log(chalk.yellow('  Still billing afterwards:'));
    for (const a of plan.stillBilling) console.log(chalk.yellow(`    ${a}`));
  }
  if (d) {
    console.log('  lifecycle block for the infra.json you restore into:');
    for (const line of lifecycleSnippet(d.entries, d.stopCommand, d.startCommand).split('\n')) console.log(chalk.gray(`    ${line}`));
  }
  for (const w of plan.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
  for (const r of plan.refusals) console.log(chalk.red(`  Refused: ${r}`));
}

/** The plan as printed by `--host --dry-run --json`. */
export function hostPlanDocument(ctx: ServerContext<HostArchiveOptions>, plan: HostArchivePlan) {
  const d = plan.details;
  const i = plan.instance;
  return hostArchivePlanDocument(
    {
      project: ctx.project,
      environment: ctx.options.environment,
      provider: d?.recordProvider ?? i?.provider ?? 'none',
      archiveId: d?.archiveId ?? null,
      store: plan.store ? { type: 'local', ...plan.store } : null,
      paths: plan.paths,
      snapshot: plan.snapshot,
      destroy: plan.destroy,
      keep: plan.keep,
      warnings: plan.warnings,
      refusals: plan.refusals,
    },
    {
      host: ctx.options.host,
      instance: i
        ? { provider: i.provider, id: i.id, label: i.label, region: i.region, plan: i.plan, createdAt: i.createdAt, addresses: i.addresses, backups: i.backups }
        : null,
      destroyRefusal: plan.destroyRefusal,
      dnsRecords: plan.dnsRecords.map((r) => ({ zone: r.zoneName, type: r.type, name: r.name, content: r.content, proxied: r.proxied })),
      stillBilling: plan.stillBilling,
      proposal: { proposed: plan.proposal.proposed, seen: plan.proposal.seen },
      nativeDatabases: plan.proposal.nativeDatabases,
      stoppedContainers: plan.stoppedContainers,
      localImages: d?.inventory.localImages ?? [],
      lifecycle: d ? JSON.parse(lifecycleSnippet(d.entries, d.stopCommand, d.startCommand)) : null,
      ...(ctx.options.sourceSnapshot
        ? {
            sourceSnapshot: ctx.options.sourceSnapshot,
            temporaryServer: ctx.options.temporaryServer ?? null,
            earlierRunLeftovers: ctx.options.earlierRunLeftovers ?? [],
          }
        : {}),
    }
  );
}

/** The variables each provider's client reads its credentials from. */
const CREDENTIAL_NAMES: Record<string, string[]> = {
  vultr: ['TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key'],
  hetzner: ['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token'],
  digitalocean: ['TF_VAR_digitalocean_token', 'DIGITALOCEAN_TOKEN', 'digitalocean_token'],
  scaleway: ['TF_VAR_scaleway_secret_key', 'SCW_SECRET_KEY', 'scaleway_secret_key', 'TF_VAR_scaleway_region', 'SCW_DEFAULT_REGION', 'scaleway_region'],
};

/**
 * Load every provider's credentials as deploy does. Loading one provider re-normalizes TF_VAR_*
 * names from the lowercase ones already in the environment, which can replace a provider's key
 * loaded earlier, so each provider's own variables are kept as its own load left them.
 */
export function loadHostCredentials(project: string, environment: string, load = sourceDeployCredentials): void {
  const kept: Record<string, string | undefined> = {};
  for (const p of HOST_PROVIDERS) {
    load(project, environment, p);
    for (const name of CREDENTIAL_NAMES[p] ?? []) kept[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(kept)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** The store: `--store`, else the workspace's `lifecycle.archive.store`, else `.boundary/archives`. */
export function hostStore(ctx: ServerContext<HostArchiveOptions>): LocalArchiveStore {
  if (ctx.options.store) {
    const p = ctx.options.store.startsWith('~/') ? path.join(os.homedir(), ctx.options.store.slice(2)) : ctx.options.store;
    return new LocalArchiveStore(path.resolve(ctx.workspaceRoot, p));
  }
  return resolveStore(ctx.workspaceRoot, ctx.config);
}

async function chooseInteractively(proposal: ProposedEntry[]): Promise<string[]> {
  const { picked } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'picked',
      message: 'Keep these paths in the archive:',
      choices: proposal.map((e) => ({
        name: `${e.source} (${formatBytes(e.bytes)}${e.role === 'extra' ? ', extra' : ''}): ${e.reason}`,
        value: e.source,
        checked: true,
      })),
    },
  ]);
  return picked as string[];
}

/** The choices of the whole-filesystem prompt: the whole filesystem first, the proposal second unless it is empty. */
export function scopeChoices(wholeBytes: number, proposal: ProposedEntry[]): Array<{ name: string; value: 'whole' | 'paths' }> {
  const choices: Array<{ name: string; value: 'whole' | 'paths' }> = [{ name: `Whole filesystem (${formatBytes(wholeBytes)})`, value: 'whole' }];
  if (proposal.length > 0) {
    choices.push({ name: `Only these paths (${formatBytes(proposal.reduce((sum, e) => sum + e.bytes, 0))})`, value: 'paths' });
  }
  return choices;
}

async function chooseScopeInteractively(p: { wholeBytes: number; proposal: ProposedEntry[] }): Promise<'whole' | 'paths'> {
  const { picked } = await inquirer.prompt([
    { type: 'list', name: 'picked', message: 'What do you want to archive?', choices: scopeChoices(p.wholeBytes, p.proposal) },
  ]);
  return picked as 'whole' | 'paths';
}

export async function runHostArchive(options: HostArchiveOptions): Promise<RunOutcome> {
  const modes = [options.resume, options.cleanup, options.list, options.deleteArchive || options.forget].filter(Boolean).length;
  if (modes > 1) throw new Error('Use only one of --resume, --cleanup, --list and --delete.');
  if (options.json && (options.list || options.deleteArchive || options.forget || options.cleanup)) {
    throw new Error("--json isn't supported with --list, --delete, --forget or --cleanup.");
  }
  const mode = options.list ? 'list' : options.deleteArchive || options.forget ? 'delete' : options.cleanup ? 'cleanup' : options.resume ? 'resume' : options.dryRun ? 'dry-run' : 'run';
  const { address } = parseHostTarget(options.host);
  const project = inferProjectName();
  console.log(chalk.blue.bold(`boundary-cli archive: ${project} ${options.environment} from ${address}`));
  loadHostCredentials(project, options.environment);
  const log = MigrationRunLog.create(getBoundaryLogsDir(), `${options.environment}-host-archive-${mode}`, secretValues(process.env));
  console.log(chalk.gray(`  Run log: ${log.dir}`));
  const { confirm: _confirm, ...loggedOptions } = options;
  log.event('start', { project, mode, options: loggedOptions });
  // A snapshot run prints the last run.end itself, after it deletes the temporary server.
  const events = new RunEvents(log, 'archive', {
    stdout: !options.dryRun,
    holdEnd: Boolean(options.sourceSnapshot),
    startFields: options.temporaryServer ? { temporaryServer: options.temporaryServer } : undefined,
  });
  const key = { project, environment: options.environment, provider: options.only ?? 'none' };
  // A copy: the finally block sets logDir on it, and COMPLETED is shared.
  let outcome: RunOutcome = { ...COMPLETED };
  let planPrinted = false;
  let entered = false;
  let running: MigrationRecord | undefined;
  let current: ServerContext<HostArchiveOptions> | undefined;
  const removeSignals = installRunSignals({
    onInterrupt: async (signal) => {
      log.event('interrupted', { signal });
      console.error(chalk.yellow('\nInterrupted. Releasing the server lock before exiting.'));
      if (running && !options.sourceSnapshot) console.error(chalk.yellow(`\`boundary-cli archive ${options.environment} --host ${options.host} --resume\` continues from the interrupted phase.`));
      const interrupted = await handleInterrupt({
        signal,
        record: running,
        save: saveMigration,
        release: () => current?.hostSession?.release() ?? Promise.resolve(),
        events,
        logDir: log.dir,
        forward: forwardFor(signal),
        timeoutMs: 60_000,
        restart: async (phase) => {
          if (!current || !running) return false;
          const r = running;
          return restartHostApp(r, { save: () => saveMigration(r), start: (d, save) => hostStartApp(current!, d, save) }, phase);
        },
      });
      await options.onInterruptExit?.({ ...interrupted, logDir: log.dir });
      log.event('finish', { result: 'interrupted' });
      process.exit(interrupted.exitCode);
    },
  });
  try {
    const ctx = await buildHostContext(options, log);
    current = ctx;
    const store = hostStore(ctx);
    if (options.list) {
      await listHostArchives(store, project, options.environment);
      return outcome;
    }
    const records = await listEnvironmentMigrations(project, options.environment);
    const hostRecords = records.filter((r) => r.kind === 'archive' && r.details['origin'] === 'host');
    if (options.deleteArchive || options.forget) {
      entered = await deleteHostArchive(options, store, project, records);
      return outcome;
    }
    if (options.cleanup) {
      entered = true;
      await cleanupHostSnapshots(ctx, hostRecords);
      return outcome;
    }
    if (options.resume) {
      const active = environmentRuns(records).find((r) => ACTIVE_MIGRATION_STATUSES.has(r.status));
      if (!active || active.kind !== 'archive' || active.details['origin'] !== 'host') throw new RunRefusal('No running or failed host archive to resume.');
      const d = active.details as unknown as HostArchiveDetails;
      if (d.host !== ctx.host) throw new RunRefusal(`The run being resumed archives ${d.host}, not ${ctx.host}.`);
      if (d.instance) ctx.options.provider = d.instance.provider;
      if (lockOnResume('archive', active.completedPhases)) await takeServerLock(ctx, options.breakLock);
      active.status = 'running';
      entered = true;
      running = active;
      await saveMigration(active);
      outcome = await runHostPhases(ctx, store, active, events, 'resume', defaultRunDeps(ctx, store, active, events));
      return outcome;
    }
    const terminal = process.stdin.isTTY && !options.json;
    const io = {
      ...defaultHostIo(ctx, loggingFetch(ctx)),
      ...(terminal
        ? {
            choose: chooseInteractively,
            chooseScope: chooseScopeInteractively,
            confirmServices: (dbs: NativeDatabasePlan[]) => confirmServicesInteractively(dbs, Boolean(options.destroy)),
          }
        : {}),
    };
    await hostPreconditions(ctx, io);
    const plan = await planHostArchive(ctx, store, io);
    if (options.dryRun && options.json) {
      emitJson(hostPlanDocument(ctx, plan), { pretty: true });
      planPrinted = true;
    }
    printHostPlan(ctx, plan);
    if (!plan.details) throw new RunRefusal(plan.refusals.join('\n'));
    const details = plan.details;
    for (const message of plan.warnings) events.emit({ type: 'warning', message });
    if (options.destroy && plan.destroyRefusal) throw new RunRefusal(`--destroy can't run: ${plan.destroyRefusal}`);
    if (options.dryRun) {
      console.log(chalk.yellow('\nDry run: nothing was changed on the server or in the cloud account.'));
      return outcome;
    }
    await agreeToStopServices(options, plan.proposal.nativeDatabases, io);
    await confirmHost(options, details);
    if (details.instance) ctx.options.provider = details.instance.provider;
    const record = await createMigration({
      ...hostRecordKey(project, options.environment, details),
      kind: 'archive',
      configSha256: '',
      details: details as unknown as Record<string, unknown>,
    });
    log.event('archive.created', { id: record.id, archiveId: details.archiveId });
    entered = true;
    running = record;
    outcome = await runHostPhases(ctx, store, record, events, 'run', defaultRunDeps(ctx, store, record, events));
    return outcome;
  } catch (err) {
    if (isInterrupting()) await handOverToInterrupt();
    log.event('error', { message: errorMessage(err) });
    outcome = outcomeFromError(err, entered, Boolean(running));
    if (options.dryRun && options.json) {
      if (!planPrinted) {
        const snapshot = options.sourceSnapshot
          ? { sourceSnapshot: options.sourceSnapshot, temporaryServer: options.temporaryServer ?? null, earlierRunLeftovers: options.earlierRunLeftovers ?? [] }
          : undefined;
        emitJson(refusedHostPlan(key, outcome.message, snapshot), { pretty: true });
      }
    } else {
      endRun(events, outcome, log.dir);
    }
    return outcome;
  } finally {
    outcome.logDir = log.dir;
    removeSignals();
    options.onSignalsReleased?.();
    await current?.hostSession?.release();
    if (outcome.exitCode !== 0) {
      console.error(chalk.red(`❌ archive ${outcome.status === 'refused' ? 'refused' : 'failed'}:`), outcome.message);
      console.error(`  Run log: ${log.dir}`);
    }
    log.event('finish', { result: outcome.status, appDownMs: log.downtimeMs() });
  }
}

/** `--delete <id>` and `--forget` for a host archive; returns whether anything was changed. */
async function deleteHostArchive(options: HostArchiveOptions, store: LocalArchiveStore, project: string, records: MigrationRecord[]): Promise<boolean> {
  const archived = hostArchivedFrom(records);
  const id = options.deleteArchive;
  let changed = false;
  if (id) {
    if (!(await fs.pathExists(store.dir(project, options.environment, id)))) throw new Error(`No archive ${id} in ${store.root}`);
    const decision = deleteArchiveDecision({ archivedId: archived?.archiveId ?? null, id, forget: Boolean(options.forget) });
    if (decision === 'refuse') {
      throw new Error(`${options.environment} is archived as ${id}; deleting it leaves nothing to restore from. Restore it first, or add --forget.`);
    }
    await confirmEnvironment(options, `permanently delete archive ${id}`);
    await store.remove(project, options.environment, id);
    changed = true;
    console.log(chalk.green(`Deleted ${store.dir(project, options.environment, id)}`));
  } else if (!archived) {
    throw new Error(`${options.environment} isn't archived from a host; there is nothing to forget.`);
  } else {
    await confirmEnvironment(options, `mark ${options.environment} as no longer archived (${archived.archiveId})`);
  }
  if (options.forget && archived) {
    const r = records.find((x) => x.id === archived.recordId)!;
    r.status = 'cleaned_up';
    await saveMigration(r);
    changed = true;
    console.log(chalk.green(`${options.environment} is no longer archived.`));
  }
  return changed;
}

/** `--cleanup`: delete the snapshots finished host archives kept, through each record's provider. */
export async function cleanupHostSnapshots(ctx: ServerContext<HostArchiveOptions>, records: MigrationRecord[]): Promise<void> {
  const withSnapshots = records.filter((r) => r.status === 'completed' && r.snapshotIds.length > 0);
  if (withSnapshots.length === 0) {
    console.log('No archive snapshots to delete.');
    return;
  }
  for (const r of withSnapshots) for (const s of r.snapshotIds) console.log(`  delete ${r.provider} snapshot ${s} (archive ${String(r.details['archiveId'])})`);
  await confirmEnvironment(ctx.options, 'delete these');
  for (const r of withSnapshots) {
    const client = snapshotClientFor(r.provider as Provider, loggingFetch(ctx));
    const left: string[] = [];
    for (const s of r.snapshotIds) {
      try {
        await ctx.log.span(`delete snapshot ${s}`, () => client.delete(s));
        console.log(chalk.gray(`  Deleted snapshot ${s}`));
      } catch (err) {
        left.push(s);
        console.error(chalk.red(`  Could not delete snapshot ${s}: ${errorMessage(err)}`));
      }
    }
    r.snapshotIds = left;
    await saveMigration(r);
  }
}

/** `--list` with `--host`: every archive of the environment, and the lifecycle block for host archives. */
export async function listHostArchives(store: LocalArchiveStore, project: string, environment: string): Promise<void> {
  const all = await store.list(project, environment);
  if (all.length === 0) {
    console.log(`No archives for ${project} ${environment} in ${store.root}`);
    return;
  }
  for (const m of all) {
    const bytes = m.entries.reduce((n, e) => n + e.bytes, 0);
    const from = m.origin === 'host' ? `host ${m.host?.address ?? '?'}${m.instance ? ` (${m.instance.provider} ${m.instance.label})` : ''}` : (m.provider ?? 'none');
    console.log(`${m.id}  ${m.environment}  ${from}  ${m.createdAt}  ${formatBytes(bytes)} in ${describeArchiveContents(m)}`);
    if (m.origin === 'host') {
      console.log(chalk.gray('  lifecycle block for the infra.json you restore into:'));
      for (const line of lifecycleSnippet(m.entries).split('\n')) console.log(chalk.gray(`    ${line}`));
    }
  }
}

/** The record key: project, environment and the matched provider, or `none`. */
export function hostRecordKey(project: string, environment: string, d: Pick<HostArchiveDetails, 'recordProvider'>) {
  return { project, environment, provider: d.recordProvider };
}

/**
 * The confirmation: with `--destroy`, the instance's label, so the server is confirmed by a
 * name the user knows; otherwise the environment name.
 */
export async function confirmHost(options: HostArchiveOptions, d: HostArchiveDetails): Promise<void> {
  // A snapshot run deletes its own temporary server, so the name typed back is the snapshot's.
  const expected = options.sourceSnapshot?.name ?? (d.destroyServer && d.instance ? d.instance.label : options.environment);
  const action = d.destroyServer && d.instance
    ? `archive ${options.environment} and then delete ${instanceLine(d.instance)}`
    : `archive ${options.environment} from ${d.host}`;
  if (options.confirm !== undefined) {
    if (options.confirm !== expected) throw new Error(`--confirm ${options.confirm} does not match ${expected}; type ${expected} to ${action}.`);
    return;
  }
  if (!process.stdin.isTTY) throw new Error(`Pass --confirm ${expected} to ${action} without a terminal.`);
  const { typed } = await inquirer.prompt([{ type: 'input', name: 'typed', message: `Type ${expected} to ${action}:` }]);
  if (typeof typed !== 'string' || typed.trim() !== expected) throw new Error('Cancelled; nothing was changed.');
}

type RunScript = (name: string, script: string) => Promise<void>;
/** Runs a read-only script as root and returns its output. */
type Query = (script: string) => Promise<string>;

function defaultQuery(ctx: ServerContext<HostArchiveOptions>): Query {
  return (script) => {
    ctx.log.attach('script: systemctl is-active', script);
    return ctx.log.span('ssh root: systemctl is-active', () => sshExec(ctx.host, 'root', script, ctx.sshOpts));
  };
}

/**
 * Stop the app. The Docker defaults stop only what runs now; with nothing running they stop
 * nothing and leave no stop time, so a failure later starts nothing either. Then the native
 * database units: each one active now gets a stop time, saved before it is stopped.
 */
export async function hostStopApp(
  ctx: ServerContext<HostArchiveOptions>,
  d: HostArchiveDetails,
  save: () => Promise<void>,
  runScript: RunScript = (name, script) => runRootScript(ctx, name, script),
  query: Query = defaultQuery(ctx)
): Promise<void> {
  if (d.appSteps === 'config') {
    await runAppSteps(ctx, ctx.migrate.stop, 'stop');
    ctx.log.appDown();
    return;
  }
  let stopped = false;
  if (d.docker?.stoppedAt) {
    await runScript('docker stop', dockerStopScript(d.docker));
    stopped = true;
  } else if ((d.docker?.containers.length ?? 0) > 0) {
    await stopDocker(ctx, d, save);
    stopped = true;
  }
  const services = d.nativeServices ?? [];
  const unrecorded = services.filter((n) => !n.stoppedAt);
  if (unrecorded.length > 0) {
    const active = parseActiveUnits(await query(systemctlActiveScript(unrecorded.map((n) => n.unit))));
    const at = new Date().toISOString();
    for (const n of unrecorded) if (active.has(n.unit)) n.stoppedAt = at;
    await save();
  }
  const toStop = services.filter((n) => n.stoppedAt);
  if (toStop.length > 0) {
    await runScript('systemctl stop', systemctlScript('stop', toStop.map((n) => n.unit)));
    stopped = true;
  }
  if (!stopped) {
    console.log(chalk.gray('  Nothing was running when the plan was made, so nothing is stopped'));
    return;
  }
  ctx.log.appDown();
}

/** Start what hostStopApp stopped, units first; nothing when it stopped nothing. */
export async function hostStartApp(
  ctx: ServerContext<HostArchiveOptions>,
  d: HostArchiveDetails,
  save: () => Promise<void>,
  runScript: RunScript = (name, script) => runRootScript(ctx, name, script),
  startContainers: () => Promise<void> = () => startApp(ctx, d, save)
): Promise<void> {
  if (d.appSteps === 'config') {
    await startApp(ctx, d, save);
    return;
  }
  const units = (d.nativeServices ?? []).filter((n) => n.stoppedAt);
  const containers = Boolean(d.docker?.stoppedAt);
  if (units.length === 0 && !containers) {
    console.log(chalk.gray('  Nothing was stopped, so nothing is started.'));
    return;
  }
  if (units.length > 0) {
    await runScript('systemctl start', systemctlScript('start', units.map((n) => n.unit)));
    for (const n of units) delete n.stoppedAt;
    await save();
    if (!containers) ctx.log.appUp();
  }
  if (containers) await startContainers();
}

/**
 * On a terminal, ask before stopping database units the run hasn't been told to stop
 * (`--stop-services`). Without a terminal the plan has already refused.
 */
export async function agreeToStopServices(
  options: HostArchiveOptions,
  dbs: NativeDatabasePlan[],
  io: Pick<HostIo, 'confirmServices'>
): Promise<void> {
  const toStop = dbs.filter((db) => db.action === 'stop');
  if (options.stopServices || toStop.length === 0 || !io.confirmServices) return;
  if (!(await io.confirmServices(toStop))) {
    throw new RunRefusal(`Nothing was changed; the archive needs to stop ${joinAnd(toStop.map((db) => db.unit!))}.`);
  }
}

async function confirmServicesInteractively(dbs: NativeDatabasePlan[], destroying: boolean): Promise<boolean> {
  const units = joinAnd(dbs.map((db) => `${db.unit} (${db.process})`));
  const after = destroying ? '' : ` ${dbs.length === 1 ? 'It stays' : 'They stay'} stopped afterwards.`;
  const { ok } = await inquirer.prompt([
    { type: 'confirm', name: 'ok', default: false, message: `Stop ${units} while files are copied?${after}` },
  ]);
  return ok === true;
}

function joinAnd(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** What a host run calls outside itself; tests stand in for each. */
export interface HostRunDeps {
  save(): Promise<void>;
  clients: Partial<Record<Provider, InstanceClient>>;
  deleteDnsRecord(r: AddressRecord): Promise<'deleted' | 'gone' | 'changed' | void>;
  lock(): Promise<void>;
  stop(d: HostArchiveDetails, save: () => Promise<void>): Promise<void>;
  start(d: HostArchiveDetails, save: () => Promise<void>): Promise<void>;
  /** Stream an entry into the store; returns its sha256. */
  copy(e: ArchiveEntry): Promise<string>;
  verify(e: ArchiveEntry): Promise<string[]>;
  snapshot(record: MigrationRecord): Promise<void>;
  forgetHost(address: string): Promise<void>;
}

/** The manifest (version 2, origin host) and SHA256SUMS. No infra.json or user_data: there are none. */
export async function writeHostArchiveFiles(ctx: ServerContext<HostArchiveOptions>, store: LocalArchiveStore, d: HostArchiveDetails): Promise<void> {
  const env = ctx.options.environment;
  const i = d.instance;
  const manifest: ArchiveManifest = {
    version: 2,
    id: d.archiveId,
    createdAt: new Date().toISOString(),
    cliVersion: CLI_VERSION,
    project: ctx.project,
    environment: env,
    origin: 'host',
    provider: i?.provider ?? null,
    instance: i ? { provider: i.provider, id: i.id, label: i.label, region: i.region, plan: i.plan } : null,
    host: { address: d.host, user: d.hostUser, arch: d.inventory.arch },
    region: d.region,
    size: d.size,
    image: null,
    osRelease: d.osRelease,
    configSha256: null,
    userDataSha256: null,
    compression: d.compression,
    entries: d.entries,
    ...(d.entries.some((e) => e.wholeFilesystem) ? { wholeFilesystem: true } : {}),
    imageDigests: d.imageDigests,
    appCommit: null,
    owners: d.inventory.owners,
    composeProjects: d.inventory.composeProjects,
    localImages: d.inventory.localImages,
    ...(d.inventory.nativeDatabases?.length ? { nativeDatabases: d.inventory.nativeDatabases } : {}),
  };
  await store.writeFile(ctx.project, env, d.archiveId, 'SHA256SUMS', sha256SumsText(d.entries));
  await store.writeFile(ctx.project, env, d.archiveId, 'RESTORE.md', restoreGuide(manifest));
  // The manifest goes last: list() treats a directory with one as a finished archive.
  await store.writeFile(ctx.project, env, d.archiveId, 'manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Retry a volume delete while the provider still has it attached to the instance being deleted. */
export async function deleteVolumeWhenDetached(client: InstanceClient, id: string, attempts = 12, waitMs = 5_000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await client.deleteVolume(id);
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** Delete the DNS records, then the instance, then the volumes. Each is skipped once done, so a resume finishes the rest. */
async function destroyHost(ctx: ServerContext<HostArchiveOptions>, d: HostArchiveDetails, deps: HostRunDeps): Promise<void> {
  d.deleted ??= [];
  if (!d.destroyServer && d.poweredOn) {
    const key = `poweroff:${d.poweredOn.id}`;
    if (!d.deleted.includes(key)) {
      const client = deps.clients[d.poweredOn.provider];
      if (!client) throw new Error(`No ${PROVIDER_NAMES[d.poweredOn.provider] ?? d.poweredOn.provider} credentials; load them and run --resume.`);
      await ctx.log.span(`power off ${d.poweredOn.id}`, () => client.powerOff(d.poweredOn!.id));
      d.deleted.push(key);
      await deps.save();
    }
    console.log(
      chalk.yellow(
        d.poweredOn.provider === 'scaleway'
          ? `  Powered ${d.host} off again.`
          : `  Powered ${d.host} off again. It keeps billing while stopped on Vultr, Hetzner and DigitalOcean; --destroy deletes it.`
      )
    );
    return;
  }
  if (!d.destroyServer || !d.instance) {
    console.log(chalk.yellow(`  ${d.host} is still running and billing; nothing was deleted (no --destroy).`));
    if (d.docker?.stoppedAt) console.log(chalk.yellow('  The containers this archive stopped stay stopped.'));
    return;
  }
  const client = deps.clients[d.instance.provider];
  if (!client) throw new Error(`No ${PROVIDER_NAMES[d.instance.provider] ?? d.instance.provider} credentials; load them and run --resume.`);
  const done = async (key: string, label: string, fn: () => Promise<void>) => {
    if (d.deleted!.includes(key)) {
      console.log(chalk.gray(`  ${label}: deleted earlier`));
      return;
    }
    await ctx.log.span(`delete ${label}`, fn);
    d.deleted!.push(key);
    await deps.save();
    console.log(chalk.gray(`  Deleted ${label}`));
  };
  for (const r of d.dnsRecords) {
    await done(`dns:${r.zoneId}/${r.id}`, `${r.type} ${r.name}`, async () => {
      if ((await deps.deleteDnsRecord(r)) === 'changed') {
        console.log(chalk.yellow(`  ${r.type} ${r.name} no longer points at ${r.content}; left as it is`));
      }
    });
  }
  await done(`instance:${d.instance.id}`, `instance ${d.instance.label}`, () => client.deleteInstance(d.instance!.id));
  for (const v of d.deleteVolumes) await done(`volume:${v}`, `volume ${v}`, () => deleteVolumeWhenDetached(client, v));
  await deps.forgetHost(d.host);
}

async function runHostPhase(
  ctx: ServerContext<HostArchiveOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  phase: ArchivePhase,
  deps: HostRunDeps
): Promise<void> {
  const d = record.details as unknown as HostArchiveDetails;
  switch (phase) {
    case 'snapshot':
      return deps.snapshot(record);
    case 'stop':
      await deps.lock();
      return deps.stop(d, deps.save);
    case 'copy':
      for (const e of d.entries) {
        if (e.sha256) {
          console.log(chalk.gray(`  ${e.source}: copied earlier`));
          continue;
        }
        e.sha256 = await ctx.log.span(`copy ${e.source}`, () => deps.copy(e));
        await deps.save();
      }
      return;
    case 'verify-archive': {
      const problems: string[] = [];
      for (const e of d.entries) {
        const p = await ctx.log.span(`verify ${e.stream}`, () => deps.verify(e));
        if (p.length > 0) {
          delete e.sha256;
          problems.push(...p);
        }
      }
      await deps.save();
      if (problems.length > 0) {
        const again = d.sourceSnapshot ? '' : '; --resume copies these again';
        throw new Error(`The archive didn't check out${again}:\n  ${problems.join('\n  ')}`);
      }
      console.log(chalk.green(`  All ${d.entries.length} streams check out`));
      return;
    }
    case 'destroy':
      await writeHostArchiveFiles(ctx, store, d);
      await ctx.hostSession?.release();
      delete ctx.hostSession;
      return destroyHost(ctx, d, deps);
    case 'record':
      return;
  }
}

/** Run (or resume) a host archive's phases, starting the app again after a failed stop, copy or verify. */
export async function runHostPhases(
  ctx: ServerContext<HostArchiveOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  events: RunEvents,
  mode: 'run' | 'resume',
  deps: HostRunDeps
): Promise<RunOutcome> {
  const d = record.details as unknown as HostArchiveDetails;
  if (!ctx.host) ctx.host = d.host;
  // A snapshot run's temporary server is deleted when the run ends, so there is nothing to resume.
  const resumeCommand = d.sourceSnapshot ? null : `boundary-cli archive ${ctx.options.environment} --host ${d.hostUser}@${d.host} --resume`;
  // A copy: runPhaseList returns the shared COMPLETED, and archiveId is set on it below.
  const outcome: RunOutcome = { ...(await runPhaseList({
    record,
    phases: d.phases,
    events,
    mode,
    logDir: ctx.log.dir,
    ids: { archiveId: d.archiveId },
    run: (phase) => runHostPhase(ctx, store, record, phase, deps),
    span: (phase, fn) => ctx.log.span(phase, fn),
    save: deps.save,
    resumeCommand,
    onFailure: async (phase) => ({ appRestarted: await restartHostApp(record, deps, phase) }),
  })) };
  if (outcome.status !== 'completed') return outcome;
  outcome.archiveId = d.archiveId;
  console.log(chalk.green.bold(`\n✅ Archived ${ctx.options.environment} from ${d.host} as ${d.archiveId}`));
  console.log(`  ${store.dir(ctx.project, ctx.options.environment, d.archiveId)}`);
  console.log(`  Restore with: boundary-cli restore ${ctx.options.environment} <provider> --archive ${d.archiveId}`);
  if (record.snapshotIds.length > 0) {
    console.log(chalk.gray(`  Snapshot ${record.snapshotIds.join(', ')} is kept, and billed, until \`boundary-cli archive ${ctx.options.environment} --host ${d.hostUser}@${d.host} --cleanup\`.`));
  }
  return outcome;
}

const HOST_RESTART_ON_FAILURE: ReadonlySet<ArchivePhase> = new Set(['stop', 'copy', 'verify-archive']);

/** After a failure or an interrupt in stop, copy or verify-archive, start again what was stopped. */
export async function restartHostApp(record: MigrationRecord, deps: Pick<HostRunDeps, 'save' | 'start'>, phase: string): Promise<boolean> {
  if (!HOST_RESTART_ON_FAILURE.has(phase as ArchivePhase)) return false;
  const d = record.details as unknown as HostArchiveDetails;
  console.error(chalk.yellow('  The server is untouched; starting again what was stopped.'));
  if (d.poweredOn) {
    console.error(chalk.yellow(`  Boundary powered ${d.host} on for this archive; it stays on so --resume can continue, and --resume powers it off at the end.`));
  }
  try {
    await restartAfterFailure(record, d.entries, { save: deps.save, start: () => deps.start(d, deps.save) });
    return true;
  } catch (err) {
    console.error(chalk.red(`  start failed too: ${errorMessage(err)}`));
    return false;
  }
}

/** The real dependencies of a run. */
export function defaultRunDeps(ctx: ServerContext<HostArchiveOptions>, store: LocalArchiveStore, record: MigrationRecord, events: RunEvents): HostRunDeps {
  const fetchFn = loggingFetch(ctx);
  const d = record.details as unknown as HostArchiveDetails;
  const io = defaultHostIo(ctx, fetchFn);
  return {
    save: () => saveMigration(record),
    clients: io.clients(),
    deleteDnsRecord: async (r) => {
      const token = firstEnv(['TF_VAR_cloudflare_api_token', 'CLOUDFLARE_API_TOKEN']);
      if (!token) throw new Error('TF_VAR_cloudflare_api_token is no longer set, so the DNS records can\'t be deleted. Set it and run --resume.');
      return deleteAddressRecord(token, r, fetchFn);
    },
    lock: () => takeServerLock(ctx, ctx.options.breakLock),
    stop: (det, save) => hostStopApp(ctx, det, save),
    start: (det, save) => hostStartApp(ctx, det, save),
    copy: (e) => copyEntry(ctx, store, d, e, events),
    verify: (e) => verifyStream(store, ctx.project, ctx.options.environment, d.archiveId, e, d.compression),
    snapshot: async (r) => {
      await takeSnapshot(ctx, d.instanceId, `boundary-archive-${d.archiveId}`, r.snapshotIds[0], async (id) => {
        r.snapshotIds = [id];
        await saveMigration(r);
      });
    },
    forgetHost: (a) => removeFromKnownHosts(a),
  };
}
