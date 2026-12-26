import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { createHash } from 'crypto';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import { inferProjectName, getBoundaryLogsDir, getInfrastructureWorkspaceRoot, getBoundaryDir } from '../utils/paths';
import { archiveMode, environmentExists, runPickArchive, snapshotOptionError } from './archive-pick';
import { runSnapshotArchive } from './archive-snapshot';
import { extractLifecycleArchiveFromConfig, isDockerVolumeRef } from '../utils/lifecycle-update';
import {
  listMigrations,
  createMigration,
  saveMigration,
  archivedFrom,
  archivedMessage,
  ACTIVE_MIGRATION_STATUSES,
  type MigrationRecord,
  type RunDetails,
} from '../db/migration-records';
import { recordTerraformStateInLedger, recordSnapshot } from '../cost/ledger-hooks';
import { parseSnapshotTimeout, snapshotClientFor } from '../providers/snapshots';
import { sshExec, sshStream } from '../utils/ssh-remote';
import { pickSshUser } from '../utils/ssh-target';
import { sourceDeployCredentials } from '../utils/deploy-credentials';
import { DeployManager } from './deploy';
import { removeFromKnownHosts, updateDeploymentRecords } from './destroy';
import { removeMailgunIpAllowlist } from '../services/email-allowlist-manager';
import { logger } from '../utils/logger';
import { MigrationRunLog, secretValues, formatMs, errorMessage } from '../utils/migration-log';
import { verifyDomains, dockerAppState } from '../utils/migration-docker';
import {
  INSTANCE_ADDRESSES,
  terraform,
  terraformJson,
  ledgerOwner,
  sshHint,
  loggingFetch,
  takeServerLock,
  stopApp,
  startApp,
  resolveDockerVolumeRefs,
  probeDocker,
  dockerBlockedError,
  confirmEnvironment,
  buildServerContext,
  takeSnapshot,
  type ServerContext,
  type ServerOpsOptions,
  type AppControl,
} from '../utils/server-ops';
import {
  inventoryScript,
  parseInventory,
  imageScript,
  parseImageReport,
  imageReportProblems,
  streamName,
  tarCreateCommand,
  sha256SumsText,
  deleteArchiveDecision,
  describeArchiveContents,
  type ArchiveEntry,
  type ArchiveManifest,
  type Compression,
  interruptedMessage,
  lockOnResume,
  restartAfterFailure,
} from '../utils/archive-format';
import { LocalArchiveStore, verifyStream, resolveStore } from '../utils/archive-store';

export { resolveStore };
import { destroyTargets, destroyStages } from '../utils/archive-targets';
import { collectManagedResources } from '../utils/terraform-show-parser';
import { generateId } from '../utils/id';
import { CLI_VERSION } from '../utils/version';
import { RunEvents, throttle } from '../utils/run-events';
import { installRunSignals, handleInterrupt, forwardFor, isInterrupting } from '../utils/run-signals';
import { handOverToInterrupt } from '../utils/interrupt-state';
import { runPhaseList, outcomeFromError, endRun, endRunWithoutLog, COMPLETED, EXIT, RunRefusal, type RunOutcome } from '../utils/phase-runner';
import { archivePlanDocument, refusedArchivePlan, refusedHostPlan, type ArchivePlanJson, type PlanPath } from '../utils/archive-plan-json';
import { emitJson } from '../utils/json-output';
import { runHostArchive } from './archive-host';
import type { Provider } from '../types/index';

export interface ArchiveOptions extends ServerOpsOptions {
  dryRun?: boolean | undefined;
  resume?: boolean | undefined;
  cleanup?: boolean | undefined;
  list?: boolean | undefined;
  deleteArchive?: string | undefined;
  /** Mark the environment no longer archived (with --delete of its archive, or alone when the store is lost). */
  forget?: boolean | undefined;
  skipSnapshot?: boolean | undefined;
  /** Print run events (or, with dryRun, the plan) as JSON on stdout. */
  json?: boolean | undefined;
}

export type ArchivePhase = 'snapshot' | 'stop' | 'copy' | 'verify-archive' | 'destroy' | 'record';

/** What a run needs to resume; stored as the record's `details`. */
export interface ArchiveDetails extends AppControl, RunDetails {
  phases: ArchivePhase[];
  archiveId: string;
  storePath: string;
  compression: Compression;
  entries: ArchiveEntry[];
  instanceId: string;
  /** The server's address when the run started; the state no longer has it after destroy. */
  host: string;
  region: string | null;
  size: string | null;
  image: string | null;
  osRelease: string | null;
  /** `uname -m` on the server; absent in records from before manifest version 2. */
  arch?: string | null;
  imageDigests: Record<string, string>;
  destroy: string[];
  keep: string[];
  inProgressPhase?: ArchivePhase;
}

/** Phases whose failure leaves the server and its data in place, so the app is started again. */
const RESTART_ON_FAILURE: ReadonlySet<ArchivePhase> = new Set(['stop', 'copy', 'verify-archive']);

const PLAN_FILE = 'tfplan.archive';

/** Provider attributes in state that describe the server, for the manifest. */
const SERVER_ATTRIBUTES: Record<string, { region: string; size: string; image: string }> = {
  vultr: { region: 'region', size: 'plan', image: 'os_id' },
  hetzner: { region: 'location', size: 'server_type', image: 'image' },
  digitalocean: { region: 'region', size: 'size', image: 'image' },
  scaleway: { region: 'zone', size: 'type', image: 'image' },
};

export function configHash(config: unknown): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

/** sha256 of the rendered user_data in the working directory, if deploy left one. */
export async function userDataHash(workingDir: string): Promise<string | null> {
  for (const name of ['user_data.sh', 'user_data.rendered']) {
    const file = path.join(workingDir, name);
    if (await fs.pathExists(file)) return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  }
  return null;
}

function formatBytes(n: number): string {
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

function stateAttr(state: unknown, address: string, attr: string): string | null {
  const r = collectManagedResources(state).find((x) => x.address === address);
  const v = r?.values?.[attr];
  return v === undefined || v === null ? null : String(v);
}

/** What planArchive found, including when it refuses. */
export interface ArchivePlan {
  /** Null when the plan is refused. */
  details: ArchiveDetails | null;
  warnings: string[];
  refusals: string[];
  paths: PlanPath[];
  store: { root: string; freeBytes: number } | null;
  snapshot: boolean;
  destroy: string[];
  keep: string[];
  state: unknown;
}

/**
 * Resolve the configured paths and measure them on the server. Collects every reason to refuse
 * (a missing path, no room in the store, Docker blockers) before anything is stopped, so a plan
 * can show all of them; throws only when it can't measure at all.
 */
async function planArchive(ctx: ServerContext<ArchiveOptions>, store: LocalArchiveStore): Promise<ArchivePlan> {
  const { options } = ctx;
  const archive = extractLifecycleArchiveFromConfig(ctx.config);
  const refusals: string[] = [];
  const warnings: string[] = [];
  const plan: ArchivePlan = {
    details: null, warnings, refusals, paths: [], store: null,
    snapshot: !options.skipSnapshot, destroy: [], keep: [], state: null,
  };
  if (archive.encrypt_to) refusals.push('lifecycle.archive.encrypt_to isn\'t supported yet; remove it to archive unencrypted.');
  const dataPaths = ctx.migrate.data_paths;
  if (dataPaths.length === 0 && archive.extra_paths.length === 0) {
    refusals.push(
      'lifecycle.migrate.data_paths and lifecycle.archive.extra_paths are both empty, so archive would ' +
        'destroy the server and keep nothing. List the paths that hold data first.'
    );
    return plan;
  }
  const hasStop = ctx.migrate.stop.length > 0;
  if (hasStop !== ctx.migrate.start.length > 0) {
    refusals.push('lifecycle.migrate needs both stop and start steps, or neither to use the Docker defaults.');
  }
  if (!ctx.host) throw new RunRefusal(`No server address in ${ctx.workingDir}; is ${options.environment} deployed on ${options.provider}?`);
  await ctx.log.span('check root SSH', () => pickSshUser(ctx.host, ['root'], ctx.sshOpts)).catch((err) => {
    throw new RunRefusal(`archive reads every data path as root, so it needs SSH as root: ${err.message}`);
  });

  const volumes = await resolveDockerVolumeRefs(ctx, dataPaths);
  const sources = [
    ...dataPaths.map((source) => ({ source, role: 'data' as const })),
    ...archive.extra_paths.map((source) => ({ source, role: 'extra' as const })),
  ].map((s) => {
    const vol = isDockerVolumeRef(s.source) ? volumes.find((v) => v.ref === s.source) : undefined;
    return { ...s, serverPath: vol?.path ?? s.source, volumeName: vol?.name };
  });

  const labels: Record<string, Record<string, string>> = {};
  for (const s of sources) {
    if (!s.volumeName) continue;
    const out = await sshExec(ctx.host, 'root', `docker volume inspect -f '{{json .Labels}}' '${s.volumeName}'`, ctx.sshOpts);
    labels[s.volumeName] = (JSON.parse(out.trim() || 'null') as Record<string, string> | null) ?? {};
  }

  const out = await ctx.log.span('inventory', () => sshExec(ctx.host, 'root', inventoryScript(sources), ctx.sshOpts));
  const inv = parseInventory(out);
  plan.paths = sources.map((s) => {
    const p = inv.paths.get(s.serverPath);
    return {
      source: s.source, serverPath: s.serverPath, role: s.role, kind: p?.kind ?? 'missing',
      bytes: p?.bytes ?? 0, files: p?.files ?? 0, dockerVolume: s.volumeName ?? null,
    };
  });
  const missing = plan.paths.filter((p) => p.kind === 'missing');
  if (missing.length > 0) {
    refusals.push(`These paths don't exist on the server:\n  ${missing.map((m) => m.source).join('\n  ')}`);
  }
  const compression: Compression = inv.zstd ? 'zstd' : 'gzip';
  const total = plan.paths.reduce((n, e) => n + e.bytes, 0);
  const free = await store.freeBytes();
  plan.store = { root: store.root, freeBytes: free };
  if (free < total) {
    refusals.push(`The store at ${store.root} has ${formatBytes(free)} free; the paths hold ${formatBytes(total)} before compression.`);
  }

  const images = Object.keys(inv.imageDigests);
  if (images.length > 0) {
    const out = await ctx.log.span('image registry check', () =>
      sshExec(ctx.host, 'root', imageScript(images, 'check'), ctx.sshOpts)
    );
    warnings.push(...imageReportProblems(parseImageReport(out), inv.imageDigests, 'check').warnings);
  }
  let docker: AppControl['docker'];
  if (!hasStop) {
    const domains = verifyDomains(ctx.config);
    const { assessment, curl } = await probeDocker(ctx, domains);
    if (assessment.blockers.length > 0) refusals.push(dockerBlockedError(assessment.blockers).message);
    warnings.push(...assessment.warnings);
    docker = dockerAppState(assessment.containers, domains, curl);
  }

  await terraform(ctx, ['init', '-input=false']);
  const state = await terraformJson(ctx, ['show', '-json'], 'state-before.json');
  plan.state = state;
  const instanceAddress = INSTANCE_ADDRESSES[options.provider];
  if (!instanceAddress) throw new RunRefusal(`archive does not support provider ${options.provider}`);
  const instanceId = stateAttr(state, instanceAddress, 'id');
  if (!instanceId) refusals.push(`${instanceAddress} is not in Terraform state; nothing to archive.`);
  const attrs = SERVER_ATTRIBUTES[options.provider];
  const { destroy, keep } = destroyTargets(state);
  plan.destroy = destroy;
  plan.keep = keep;
  if (refusals.length > 0 || !instanceId) return plan;

  const entries: ArchiveEntry[] = sources.map((s, index) => {
    const p = inv.paths.get(s.serverPath)!;
    return {
      index,
      source: s.source,
      role: s.role,
      kind: p.kind === 'file' ? 'file' : 'dir',
      serverPath: s.serverPath,
      ...(s.volumeName ? { dockerVolume: { name: s.volumeName, labels: labels[s.volumeName] ?? {} } } : {}),
      bytes: p.bytes,
      files: p.files,
      stream: streamName(index, compression),
    };
  });
  const phases: ArchivePhase[] = [
    ...(options.skipSnapshot ? [] : (['snapshot'] as const)),
    'stop',
    'copy',
    'verify-archive',
    'destroy',
    'record',
  ];
  plan.details = {
    phases,
    archiveId: `${new Date().toISOString().slice(0, 10)}-${generateId().slice(0, 8)}`,
    storePath: store.root,
    compression,
    entries,
    instanceId,
    host: ctx.host,
    region: attrs ? stateAttr(state, instanceAddress, attrs.region) : null,
    size: attrs ? stateAttr(state, instanceAddress, attrs.size) : null,
    image: attrs ? stateAttr(state, instanceAddress, attrs.image) : null,
    osRelease: inv.osRelease,
    arch: inv.arch,
    imageDigests: inv.imageDigests,
    destroy,
    keep,
    appSteps: hasStop ? 'config' : 'docker',
    ...(docker ? { docker } : {}),
  };
  return plan;
}

/** The plan as printed by --dry-run --json. */
function planDocument(ctx: ServerContext<ArchiveOptions>, plan: ArchivePlan): ArchivePlanJson {
  return archivePlanDocument({
    project: ctx.project,
    environment: ctx.options.environment,
    provider: ctx.options.provider,
    archiveId: plan.details?.archiveId ?? null,
    store: plan.store,
    paths: plan.paths,
    snapshot: plan.snapshot,
    destroy: plan.destroy,
    keep: plan.keep,
    state: plan.state,
    warnings: plan.warnings,
    refusals: plan.refusals,
  });
}

function printPlan(ctx: ServerContext<ArchiveOptions>, d: ArchiveDetails, warnings: string[]): void {
  const total = d.entries.reduce((n, e) => n + e.bytes, 0);
  console.log(chalk.blue.bold(`\nArchive ${d.archiveId}`));
  console.log(`  Store: ${path.join(d.storePath, ctx.project, ctx.options.environment, d.archiveId)}`);
  console.log(`  Compression: ${d.compression}`);
  console.log('  Paths:');
  for (const e of d.entries) {
    const what = e.dockerVolume ? `${e.source} (${e.serverPath})` : e.source;
    console.log(`    ${what}: ${formatBytes(e.bytes)}, ${e.files} entries${e.role === 'extra' ? ' (extra)' : ''}`);
  }
  console.log(`  Total before compression: ${formatBytes(total)}`);
  console.log(`  App: ${d.appSteps === 'docker' ? `stop the ${d.docker?.containers.length ?? 0} running containers` : 'lifecycle.migrate.stop'}`);
  console.log(`  Phases: ${d.phases.join(', ')}`);
  console.log('  Destroyed after the archive is checked:');
  for (const a of d.destroy) console.log(`    ${a}`);
  if (d.keep.length > 0) {
    console.log(chalk.yellow('  Kept (these keep billing):'));
    for (const a of d.keep) console.log(chalk.yellow(`    ${a}`));
  }
  if (d.storePath.startsWith(ctx.workspaceRoot)) {
    console.log(chalk.yellow('  The store is inside the project directory; deleting the project deletes the archive.'));
  }
  for (const w of warnings) console.log(chalk.yellow(`  Warning: ${w}`));
}

function printRefusedPlan(plan: ArchivePlan): void {
  if (plan.paths.length > 0) {
    console.log(chalk.blue.bold('\nArchive plan (refused)'));
    for (const p of plan.paths) {
      console.log(`    ${p.source}: ${p.kind === 'missing' ? 'missing' : `${formatBytes(p.bytes)}, ${p.files} entries`}${p.role === 'extra' ? ' (extra)' : ''}`);
    }
  }
  for (const w of plan.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
  for (const r of plan.refusals) console.log(chalk.red(`  Refused: ${r}`));
}

/** Stream one entry from the server into the store; returns its sha256 once both ends succeeded. */
export async function copyEntry(ctx: ServerContext<ArchiveOptions>, store: LocalArchiveStore, d: ArchiveDetails, e: ArchiveEntry, events: RunEvents): Promise<string> {
  const out = await sshExec(ctx.host, 'root', inventoryScript([e]), ctx.sshOpts);
  const now = parseInventory(out).paths.get(e.serverPath);
  if (!now || now.kind === 'missing') throw new Error(`${e.source} disappeared from the server`);
  e.bytes = now.bytes;
  e.files = now.files;
  const { stdout, done } = sshStream(ctx.host, 'root', tarCreateCommand(e, d.compression), ctx.sshOpts);
  // The measured size is before compression, so a copy has no total to report against.
  const progress = throttle((bytes: number) => events.emit({ type: 'progress', phase: 'copy', path: e.source, bytes, totalBytes: null }), 2000);
  const [written, remote] = await Promise.allSettled([
    store.writeStream(ctx.project, ctx.options.environment, d.archiveId, e.stream, stdout, progress),
    done,
  ]);
  if (written.status === 'rejected' || remote.status === 'rejected') {
    await fs.remove(path.join(store.dir(ctx.project, ctx.options.environment, d.archiveId), e.stream));
    const reason = remote.status === 'rejected' ? remote.reason : (written as PromiseRejectedResult).reason;
    throw new Error(`Copying ${e.source} failed: ${errorMessage(reason)}${sshHint(reason)}`);
  }
  progress.flush();
  console.log(chalk.gray(`  ${e.source}: ${formatBytes(written.value.bytes)} written`));
  return written.value.sha256;
}

async function writeArchiveFiles(ctx: ServerContext<ArchiveOptions>, store: LocalArchiveStore, d: ArchiveDetails): Promise<void> {
  const { project } = ctx;
  const env = ctx.options.environment;
  const manifest: ArchiveManifest = {
    version: 2,
    id: d.archiveId,
    createdAt: new Date().toISOString(),
    cliVersion: CLI_VERSION,
    project,
    environment: env,
    origin: 'environment',
    provider: ctx.options.provider,
    instance: null,
    host: { address: d.host, user: 'root', arch: d.arch ?? null },
    region: d.region,
    size: d.size,
    image: d.image,
    osRelease: d.osRelease,
    configSha256: configHash(ctx.config),
    userDataSha256: await userDataHash(ctx.workingDir),
    compression: d.compression,
    entries: d.entries,
    imageDigests: d.imageDigests,
    appCommit: null,
    owners: { users: {}, groups: {} },
    composeProjects: [],
    localImages: [],
  };
  await store.writeFile(project, env, d.archiveId, 'infra.json', `${JSON.stringify(ctx.config, null, 2)}\n`);
  const tpl = path.join(ctx.workspaceRoot, 'user_data.tftpl');
  if (await fs.pathExists(tpl)) await store.writeFile(project, env, d.archiveId, 'user_data.tftpl', await fs.readFile(tpl, 'utf8'));
  await store.writeFile(project, env, d.archiveId, 'SHA256SUMS', sha256SumsText(d.entries));
  // The manifest goes last: list() treats a directory with one as a finished archive.
  await store.writeFile(project, env, d.archiveId, 'manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Destroy what planArchive listed, after checking the targeted plan deletes nothing it keeps. */
async function destroyServer(ctx: ServerContext<ArchiveOptions>, d: ArchiveDetails): Promise<void> {
  const { options } = ctx;
  try {
    const result = await removeMailgunIpAllowlist({
      project: ctx.project,
      environment: options.environment,
      cloudProvider: options.provider,
      workingDir: ctx.workingDir,
      ipAddress: d.host,
    });
    if (result.skipped) logger.info('Mailgun allowlist remove skipped', { reason: result.reason });
  } catch (err) {
    console.log(chalk.yellow(`  Mailgun allowlist cleanup failed (continuing): ${errorMessage(err)}`));
  }

  await ctx.log.span('generate terraform', () =>
    new DeployManager().deploy({
      project: ctx.project,
      provider: options.provider,
      environment: options.environment,
      workingDir: ctx.workingDir,
      generateOnly: true,
      skipDnsChecks: true,
      skipPostflight: true,
      skipPreflight: true,
    })
  );
  await terraform(ctx, ['init', '-input=false', '-reconfigure']);
  let state = await terraformJson(ctx, ['show', '-json']);
  const remaining = new Set(destroyTargets(state).destroy);
  const stages = destroyStages(state, d.destroy.filter((a) => remaining.has(a)));
  if (stages.length > 1) {
    console.log(chalk.gray(`  A volume's attachment isn't in state, so ${stages[0]!.join(', ')} goes first`));
  }
  for (const [i, stage] of stages.entries()) {
    if (i > 0) state = await terraformJson(ctx, ['show', '-json']);
    const left = new Set(destroyTargets(state).destroy);
    const targets = stage.filter((a) => left.has(a));
    if (targets.length === 0) continue;
    await terraform(ctx, ['plan', '-destroy', '-input=false', `-out=${PLAN_FILE}`, ...targets.map((t) => `-target=${t}`)]);
    const plan = await terraformJson(ctx, ['show', '-json', PLAN_FILE], 'plan-destroy.json');
    const deleting = ((plan?.resource_changes ?? []) as Array<{ address: string; change?: { actions?: string[] } }>)
      .filter((rc) => rc.change?.actions?.includes('delete'))
      .map((rc) => rc.address);
    const kept = deleting.filter((a) => d.keep.includes(a) || !d.destroy.includes(a));
    if (kept.length > 0) {
      throw new Error(`The destroy plan would also delete ${kept.join(', ')}; refusing to apply it.`);
    }
    await terraform(ctx, ['apply', '-input=false', PLAN_FILE]);
    await fs.remove(path.join(ctx.workingDir, PLAN_FILE));
  }
  await recordTerraformStateInLedger(ledgerOwner(ctx), ctx.workingDir);
  await updateDeploymentRecords(ctx.project, options.environment, options.provider);
  await removeFromKnownHosts(d.host);
}

async function runPhase(
  ctx: ServerContext<ArchiveOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  phase: ArchivePhase,
  events: RunEvents
): Promise<void> {
  const d = record.details as unknown as ArchiveDetails;
  const save = () => saveMigration(record);
  switch (phase) {
    case 'snapshot':
      await takeSnapshot(ctx, d.instanceId, `boundary-archive-${d.archiveId}`, record.snapshotIds[0], async (id) => {
        record.snapshotIds = [id];
        await save();
      });
      return;
    case 'stop':
      await takeServerLock(ctx, ctx.options.breakLock);
      return stopApp(ctx, d, save);
    case 'copy':
      for (const e of d.entries) {
        if (e.sha256) {
          console.log(chalk.gray(`  ${e.source}: copied earlier`));
          continue;
        }
        e.sha256 = await ctx.log.span(`copy ${e.source}`, () => copyEntry(ctx, store, d, e, events));
        await save();
      }
      return;
    case 'verify-archive': {
      const problems: string[] = [];
      for (const e of d.entries) {
        const p = await ctx.log.span(`verify ${e.stream}`, () =>
          verifyStream(store, ctx.project, ctx.options.environment, d.archiveId, e, d.compression)
        );
        if (p.length > 0) {
          delete e.sha256;
          problems.push(...p);
        }
      }
      await save();
      if (problems.length > 0) {
        throw new Error(`The archive didn't check out; --resume copies these again:\n  ${problems.join('\n  ')}`);
      }
      console.log(chalk.green(`  All ${d.entries.length} streams check out`));
      return;
    }
    case 'destroy':
      await writeArchiveFiles(ctx, store, d);
      await ctx.hostSession?.release();
      delete ctx.hostSession;
      return destroyServer(ctx, d);
    case 'record':
      return;
  }
}

async function runPhases(
  ctx: ServerContext<ArchiveOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  events: RunEvents,
  mode: 'run' | 'resume'
): Promise<RunOutcome> {
  const d = record.details as unknown as ArchiveDetails;
  // The server is gone once destroy has run, but the address is needed until then.
  if (!ctx.host) ctx.host = d.host;
  const base = `boundary-cli archive ${ctx.options.environment} ${ctx.options.provider}`;
  const outcome = await runPhaseList({
    record,
    phases: d.phases,
    events,
    mode,
    logDir: ctx.log.dir,
    ids: { archiveId: d.archiveId },
    run: (phase) => runPhase(ctx, store, record, phase, events),
    span: (phase, fn) => ctx.log.span(phase, fn),
    save: () => saveMigration(record),
    resumeCommand: `${base} --resume`,
    onFailure: async (phase) => {
      if (!RESTART_ON_FAILURE.has(phase)) return { appRestarted: false };
      console.log(chalk.yellow('  The server is untouched; starting the app again.'));
      try {
        await restartAfterFailure(record, d.entries, {
          save: () => saveMigration(record),
          start: () => startApp(ctx, d, () => saveMigration(record)),
        });
        return { appRestarted: true };
      } catch (startErr) {
        console.error(chalk.red(`  start failed too: ${errorMessage(startErr)}`));
        return { appRestarted: false };
      }
    },
  });
  if (outcome.status !== 'completed') return outcome;
  const dir = store.dir(ctx.project, ctx.options.environment, d.archiveId);
  console.log(chalk.green.bold(`\n✅ Archived ${ctx.options.environment} as ${d.archiveId}`));
  console.log(`  ${dir}`);
  console.log(`  Restore with: boundary-cli restore ${ctx.options.environment} ${ctx.options.provider}`);
  if (record.snapshotIds.length > 0) {
    console.log(chalk.gray(`  Snapshot ${record.snapshotIds.join(', ')} is kept, and billed, until \`${base} --cleanup\`.`));
  }
  return outcome;
}

async function listArchives(store: LocalArchiveStore, project: string, environment?: string): Promise<void> {
  const all = await store.list(project, environment);
  if (all.length === 0) {
    console.log(`No archives for ${project}${environment ? ` ${environment}` : ''} in ${store.root}`);
    return;
  }
  for (const m of all) {
    const bytes = m.entries.reduce((n, e) => n + e.bytes, 0);
    console.log(`${m.id}  ${m.environment}  ${m.provider ?? 'none'}  ${m.createdAt}  ${formatBytes(bytes)} in ${describeArchiveContents(m)}`);
  }
}

async function cleanupSnapshots(ctx: ServerContext<ArchiveOptions>, records: MigrationRecord[]): Promise<void> {
  const withSnapshots = records.filter((r) => r.kind === 'archive' && r.status === 'completed' && r.snapshotIds.length > 0);
  if (withSnapshots.length === 0) {
    console.log('No archive snapshots to delete.');
    return;
  }
  for (const r of withSnapshots) for (const s of r.snapshotIds) console.log(`  delete snapshot ${s} (archive ${String(r.details['archiveId'])})`);
  await confirmEnvironment(ctx.options, 'delete these');
  const client = snapshotClientFor(ctx.options.provider, loggingFetch(ctx));
  for (const r of withSnapshots) {
    const left: string[] = [];
    for (const s of r.snapshotIds) {
      try {
        await ctx.log.span(`delete snapshot ${s}`, () => client.delete(s));
        await recordSnapshot(ledgerOwner(ctx), { remoteId: s, region: null, sizeGb: null }, 'deleted');
        console.log(chalk.gray(`  Deleted snapshot ${s}`));
      } catch (err) {
        left.push(s);
        console.error(chalk.red(`  Could not delete snapshot ${s}: ${errorMessage(err)}`));
      }
    }
    // Status stays `completed`: the environment is still archived.
    r.snapshotIds = left;
    await saveMigration(r);
  }
}

export async function runArchive(options: ArchiveOptions): Promise<RunOutcome> {
  const modes = [options.resume, options.cleanup, options.list, options.deleteArchive || options.forget].filter(Boolean).length;
  if (modes > 1) throw new Error('Use only one of --resume, --cleanup, --list and --delete.');
  if (options.json) {
    const unsupported = options.list ? '--list' : options.deleteArchive ? '--delete' : options.forget ? '--forget' : options.cleanup ? '--cleanup' : null;
    if (unsupported) throw new Error(`--json isn't supported with ${unsupported}.`);
  }
  const mode = options.list ? 'list' : options.deleteArchive || options.forget ? 'delete' : options.cleanup ? 'cleanup' : options.resume ? 'resume' : options.dryRun ? 'dry-run' : 'run';
  const project = inferProjectName();
  const key = { project, environment: options.environment, provider: options.provider };
  console.log(chalk.blue.bold(`boundary-cli archive: ${project} ${options.environment} on ${options.provider}`));
  sourceDeployCredentials(project, options.environment, options.provider);

  const log = MigrationRunLog.create(getBoundaryLogsDir(), `${options.environment}-${options.provider}-archive-${mode}`, secretValues(process.env));
  console.log(chalk.gray(`  Run log: ${log.dir}`));
  const { confirm: _confirm, ...loggedOptions } = options;
  log.event('start', { project, mode, options: loggedOptions });
  // A dry run's stdout holds only its plan document.
  const events = new RunEvents(log, 'archive', { stdout: !options.dryRun });
  let current: ServerContext<ArchiveOptions> | undefined;
  let entered = false;
  let planPrinted = false;
  let outcome: RunOutcome = COMPLETED;
  let running: MigrationRecord | undefined;
  // The run a --resume found, which is still there to resume if this one is refused.
  let resumeTarget: MigrationRecord | undefined;
  const removeSignals = installRunSignals({
    onInterrupt: async (signal) => {
      log.event('interrupted', { signal });
      console.error(chalk.yellow(`\n${interruptedMessage('archive', options.environment, options.provider, mode).join('\n')}`));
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
          const ctx = current;
          if (!ctx || !running || !RESTART_ON_FAILURE.has(phase as ArchivePhase)) return false;
          const r = running;
          const d = r.details as unknown as ArchiveDetails;
          console.error(chalk.yellow('  The server is untouched; starting the app again.'));
          try {
            await restartAfterFailure(r, d.entries, {
              save: () => saveMigration(r),
              start: () => startApp(ctx, d, () => saveMigration(r)),
            });
            return true;
          } catch (err) {
            console.error(chalk.red(`  start failed: ${errorMessage(err)}`));
            return false;
          }
        },
      });
      if (options.dryRun && options.json && !planPrinted) {
        emitJson(refusedArchivePlan(key, `Interrupted by ${signal} before the plan was complete`), { pretty: true });
      }
      log.event('finish', { result: 'interrupted', appDownMs: log.downtimeMs() });
      process.exit(interrupted.exitCode);
    },
  });
  try {
    const records = await listMigrations(key);
    const hostOptional = mode !== 'run' && mode !== 'dry-run';
    const ctx = await buildServerContext(options, log, 'archive', { hostOptional });
    log.addSecrets(secretValues(ctx.envVars));
    current = ctx;
    const store = resolveStore(ctx.workspaceRoot, ctx.config);

    if (options.list) {
      await listArchives(store, project, options.environment);
      return outcome;
    }
    if (options.deleteArchive || options.forget) {
      const archived = archivedFrom(records);
      const id = options.deleteArchive;
      if (id) {
        if (!(await fs.pathExists(store.dir(project, options.environment, id)))) throw new Error(`No archive ${id} in ${store.root}`);
        const decision = deleteArchiveDecision({ archivedId: archived?.archiveId ?? null, id, forget: Boolean(options.forget) });
        if (decision === 'refuse') {
          throw new Error(
            `${options.environment} is archived as ${id}; deleting it leaves nothing to restore from. Restore it first, ` +
              'or add --forget to delete it and let deploy create the environment from scratch.'
          );
        }
        await confirmEnvironment(options, `permanently delete archive ${id}`);
        await store.remove(project, options.environment, id);
        // The archive is gone, so a later error is a failure rather than a refusal.
        entered = true;
        console.log(chalk.green(`Deleted ${store.dir(project, options.environment, id)}`));
      } else if (!archived) {
        throw new Error(`${options.environment} on ${options.provider} isn't archived; there is nothing to forget.`);
      } else {
        await confirmEnvironment(options, `mark ${options.environment} as no longer archived (${archived.archiveId})`);
      }
      if (options.forget && archived) {
        const r = records.find((x) => x.id === archived.recordId)!;
        r.status = 'cleaned_up';
        await saveMigration(r);
        console.log(chalk.green(`${options.environment} is no longer archived; \`boundary-cli deploy\` creates it from scratch.`));
      }
      return outcome;
    }
    if (options.cleanup) {
      entered = true;
      await cleanupSnapshots(ctx, records);
      return outcome;
    }

    const active = records.find((r) => ACTIVE_MIGRATION_STATUSES.has(r.status));
    if (options.resume) {
      if (!active || active.kind !== 'archive') throw new Error('No running or failed archive to resume.');
      resumeTarget = active;
      if (configHash(ctx.config) !== active.configSha256) {
        throw new Error('infra.json changed since this archive started. Put it back before resuming.');
      }
      // Taken before the run is marked running, so a lock that can't be taken refuses the resume.
      if (lockOnResume('archive', active.completedPhases)) {
        const host = (active.details as { host?: string }).host;
        if (!ctx.host && host) ctx.host = host;
        await takeServerLock(ctx, options.breakLock);
      }
      active.status = 'running';
      entered = true;
      running = active;
      await saveMigration(active);
      outcome = await runPhases(ctx, store, active, events, 'resume');
      return outcome;
    }
    const archived = archivedFrom(records);
    if (archived) throw new Error(archivedMessage(key, archived.archiveId));
    if (active) {
      const cmd = active.kind === 'archive' || active.kind === 'restore' ? active.kind : 'migrate';
      throw new Error(`A ${active.kind} run (${active.id}) is ${active.status}. Finish it with \`boundary-cli ${cmd} ${options.environment} ${options.provider} --resume\` first.`);
    }

    const plan = await planArchive(ctx, store);
    if (options.dryRun && options.json) {
      emitJson(planDocument(ctx, plan), { pretty: true });
      planPrinted = true;
    }
    if (!plan.details) {
      printRefusedPlan(plan);
      throw new RunRefusal(plan.refusals.join('\n'));
    }
    const details = plan.details;
    const warnings = plan.warnings;
    printPlan(ctx, details, warnings);
    for (const message of warnings) events.emit({ type: 'warning', message });
    if (options.dryRun) {
      console.log(chalk.yellow('\nDry run: nothing was changed on the server or in the cloud account.'));
      return outcome;
    }
    await confirmEnvironment(options, 'stop the app, archive it and destroy the server');
    const record = await createMigration({
      ...key,
      kind: 'archive',
      configSha256: configHash(ctx.config),
      details: details as unknown as Record<string, unknown>,
    });
    log.event('archive.created', { id: record.id, archiveId: details.archiveId });
    entered = true;
    running = record;
    outcome = await runPhases(ctx, store, record, events, 'run');
    return outcome;
  } catch (err) {
    // The interrupt handler ends the run and the process.
    if (isInterrupting()) await handOverToInterrupt();
    log.event('error', { message: errorMessage(err) });
    outcome = outcomeFromError(err, entered, Boolean(resumeTarget ?? running));
    if (options.dryRun && options.json) {
      // A dry run prints one plan document; refused before planning, it lists only the refusal.
      if (!planPrinted) emitJson(refusedArchivePlan(key, outcome.message), { pretty: true });
    } else {
      endRun(events, outcome, log.dir);
    }
    return outcome;
  } finally {
    removeSignals();
    await current?.hostSession?.release();
    if (outcome.exitCode !== 0) {
      console.error(chalk.red(`❌ archive ${outcome.status === 'refused' ? 'refused' : 'failed'}:`), outcome.message);
      console.error(`  Run log: ${log.dir}`);
      logger.error(`archive ${outcome.status}`, { error: outcome.message });
    }
    log.event('finish', { result: outcome.status, appDownMs: log.downtimeMs() });
    if (log.downtimeMs() > 0) console.log(chalk.gray(`  App was down for ${formatMs(log.downtimeMs())}`));
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function archiveCommand(program: Command) {
  program
    .command('archive')
    .description('Copy an environment\'s data to the archive store and destroy its billed resources')
    .argument('<environment>', 'Environment to archive, or a provider to pick an instance from')
    .argument('[provider]', `Cloud provider (${formatProviderHelpList()}); default vultr. With --host, limits instance matching to this provider`)
    .option('--host <user@address>', 'Archive a server Boundary didn\'t deploy, over SSH as root')
    .option('--pick', 'Pick an instance from the provider account, even when an environment has the provider\'s name')
    .option('--snapshot [name or id]', 'When picking: archive a provider snapshot instead of an instance; without a value, list them (a value is needed without a terminal)')
    .option('--whole-filesystem', 'With --snapshot: archive the root filesystem instead of proposed paths')
    .option('--create-instance', 'With --snapshot: create the temporary server without a prompt (needed without a terminal)')
    .option('--delete-snapshot', 'With --snapshot: delete the snapshot after the archive verifies, without a prompt (needed without a terminal to delete it)')
    .option('--allow-outbound', 'With --snapshot: boot on a provider whose firewall can\'t block outbound traffic (Vultr)')
    .option('--instance <label or id>', 'When picking: the instance, instead of choosing from the list')
    .option('--name <environment>', 'When picking: the environment name to record the archive under (default: the instance label)')
    .option('--power-on', 'When picking: power on a stopped instance without asking')
    .option('--path <entry>', 'With --host: keep this path or docker-volume:<name> (repeatable); replaces the proposal', collect, [])
    .option('--extra-path <entry>', 'With --host: as --path, for files needed to run the app (repeatable)', collect, [])
    .option('--accept-proposed', 'With --host: keep the proposed paths without asking')
    .option('--stop <cmd>', 'With --host: shell command, run as root, that stops the app (with --start)')
    .option('--start <cmd>', 'With --host: shell command, run as root, that starts the app (with --stop)')
    .option('--stop-services', 'With --host or when picking: stop databases that run as systemd services for the copy')
    .option('--destroy', 'With --host: delete the server and its DNS records after the archive checks out')
    .option('--destroy-volumes', 'With --host --destroy: also delete the block volumes attached to the server')
    .option('--store <path>', 'With --host: store directory, when the workspace sets no lifecycle.archive.store')
    .option('-u, --user <name>', 'SSH user for stop/start/verify steps (default: sudo_username, then root, ubuntu)')
    .option('-i, --identity <path>', 'SSH private key path (or set BOUNDARY_SSH_IDENTITY)')
    .option('--dry-run', 'Measure the paths and print the plan without changing anything')
    .option('--resume', 'Continue a failed or interrupted archive')
    .option('--cleanup', 'Delete the snapshots finished archives kept')
    .option('--list', 'List the archives in the store')
    .option('--delete <archive id>', 'Delete an archive from the store')
    .option('--forget', 'Mark the environment no longer archived; needed to --delete its current archive')
    .option('--confirm <name>', 'Type the environment name (with --host --destroy, the instance label) here instead of at a prompt')
    .option('--skip-snapshot', 'Do not snapshot the server first')
    .option('--snapshot-timeout <minutes>', 'How long to wait for the snapshot before stopping (default 30); --resume waits for the same snapshot')
    .option('--break-lock', 'Remove a leftover server-wide update lock before taking it')
    .option('--json', 'Print run events as JSON lines on stdout (with --dry-run, the plan as JSON); human output goes to stderr')
    .action(async (environment: string, providerArg: string | undefined, opts) => {
      try {
        const snapshotTimeout = opts.snapshotTimeout === undefined ? undefined : parseSnapshotTimeout(opts.snapshotTimeout);
        const mode = archiveMode({
          first: environment,
          second: providerArg,
          host: Boolean(opts.host),
          pick: Boolean(opts.pick),
          environmentExists: (name) => environmentExists(getInfrastructureWorkspaceRoot(), getBoundaryDir(), name),
        });
        if (mode.kind === 'refuse') {
          console.error(chalk.red(mode.message));
          process.exit(3);
        }
        if (mode.kind === 'environment') {
          const pickOnly = ['instance', 'name', 'powerOn'].filter((k) => opts[k] !== undefined && opts[k] !== false);
          if (pickOnly.length > 0) {
            throw new Error(`--${pickOnly[0]!.replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)} only applies when picking an instance (boundary-cli archive <provider>).`);
          }
        }
        const snapshotError = snapshotOptionError(opts, mode.kind === 'pick');
        if (snapshotError) throw new Error(snapshotError);
        if (mode.kind === 'pick' && opts.snapshot !== undefined) {
          const snapshotOutcome = await runSnapshotArchive({
            provider: mode.provider,
            snapshot: opts.snapshot,
            name: opts.name,
            wholeFilesystem: opts.wholeFilesystem ? true : undefined,
            createInstance: Boolean(opts.createInstance),
            deleteSnapshot: Boolean(opts.deleteSnapshot),
            allowOutbound: Boolean(opts.allowOutbound),
            paths: opts.path,
            extraPaths: opts.extraPath,
            acceptProposed: Boolean(opts.acceptProposed),
            stop: opts.stop,
            start: opts.start,
            store: opts.store,
            identity: opts.identity,
            dryRun: Boolean(opts.dryRun),
            confirm: opts.confirm,
            snapshotTimeout,
            breakLock: Boolean(opts.breakLock),
            json: Boolean(opts.json),
          });
          if (snapshotOutcome.exitCode !== 0) {
            if (!snapshotOutcome.reported && (snapshotOutcome.status === 'refused' || snapshotOutcome.phase === null)) console.error(chalk.red(snapshotOutcome.message));
            process.exit(snapshotOutcome.exitCode);
          }
          return;
        }
        if (mode.kind === 'pick') {
          const pickOutcome = await runPickArchive({
            provider: mode.provider,
            instance: opts.instance,
            name: opts.name,
            powerOn: Boolean(opts.powerOn),
            paths: opts.path,
            extraPaths: opts.extraPath,
            acceptProposed: Boolean(opts.acceptProposed),
            stop: opts.stop,
            start: opts.start,
            stopServices: Boolean(opts.stopServices),
            destroy: Boolean(opts.destroy),
            destroyVolumes: Boolean(opts.destroyVolumes),
            store: opts.store,
            identity: opts.identity,
            dryRun: Boolean(opts.dryRun),
            resume: Boolean(opts.resume),
            cleanup: Boolean(opts.cleanup),
            list: Boolean(opts.list),
            deleteArchive: opts.delete,
            forget: Boolean(opts.forget),
            confirm: opts.confirm,
            skipSnapshot: Boolean(opts.skipSnapshot),
            snapshotTimeout,
            breakLock: Boolean(opts.breakLock),
            json: Boolean(opts.json),
          });
          if (pickOutcome.exitCode !== 0) {
            if (pickOutcome.status === 'refused' || pickOutcome.phase === null) console.error(chalk.red(pickOutcome.message));
            process.exit(pickOutcome.exitCode);
          }
          return;
        }
        if (opts.host) {
          const only = providerArg ? resolveRunnableProvider(providerArg) : undefined;
          const hostOutcome = await runHostArchive({
            environment,
            provider: only ?? ('none' as Provider),
            only,
            host: opts.host,
            paths: opts.path,
            extraPaths: opts.extraPath,
            acceptProposed: Boolean(opts.acceptProposed),
            stop: opts.stop,
            start: opts.start,
            stopServices: Boolean(opts.stopServices),
            destroy: Boolean(opts.destroy),
            destroyVolumes: Boolean(opts.destroyVolumes),
            store: opts.store,
            identity: opts.identity,
            dryRun: Boolean(opts.dryRun),
            resume: Boolean(opts.resume),
            cleanup: Boolean(opts.cleanup),
            list: Boolean(opts.list),
            deleteArchive: opts.delete,
            forget: Boolean(opts.forget),
            confirm: opts.confirm,
            skipSnapshot: Boolean(opts.skipSnapshot),
            snapshotTimeout,
            breakLock: Boolean(opts.breakLock),
            json: Boolean(opts.json),
          });
          if (hostOutcome.exitCode !== 0) process.exit(hostOutcome.exitCode);
          return;
        }
        const hostOnly = ['path', 'extraPath', 'acceptProposed', 'stop', 'start', 'stopServices', 'destroy', 'destroyVolumes', 'store'].filter(
          (k) => opts[k] !== undefined && opts[k] !== false && !(Array.isArray(opts[k]) && opts[k].length === 0)
        );
        if (hostOnly.length > 0) throw new Error(`--${hostOnly[0]!.replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)} only applies with --host.`);
        const outcome = await runArchive({
          environment,
          provider: resolveRunnableProvider(providerArg ?? 'vultr'),
          user: opts.user,
          identity: opts.identity,
          dryRun: Boolean(opts.dryRun),
          resume: Boolean(opts.resume),
          cleanup: Boolean(opts.cleanup),
          list: Boolean(opts.list),
          deleteArchive: opts.delete,
          forget: Boolean(opts.forget),
          confirm: opts.confirm,
          skipSnapshot: Boolean(opts.skipSnapshot),
          snapshotTimeout,
          breakLock: Boolean(opts.breakLock),
          json: Boolean(opts.json),
        });
        if (outcome.exitCode !== 0) process.exit(outcome.exitCode);
      } catch (error) {
        console.error(chalk.red('❌ archive refused:'), errorMessage(error));
        if (opts.dryRun && opts.json) {
          const key = { project: null, environment, provider: providerArg ?? (opts.host ? 'none' : 'vultr') };
          emitJson(opts.host ? refusedHostPlan(key, errorMessage(error)) : refusedArchivePlan(key, errorMessage(error)), { pretty: true });
          process.exit(EXIT.refused);
        }
        process.exit(endRunWithoutLog('archive', error).exitCode);
      }
    });
}
