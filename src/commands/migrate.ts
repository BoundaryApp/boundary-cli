import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import { inferProjectName } from '../utils/paths';
import {
  classifyMigration,
  changedKnownAttributes,
  PROVIDER_FLAG_ATTRIBUTES,
  resizeBlocker,
  parseVultrPlan,
  type ResizeChange,
  type VolumeAddition,
} from '../utils/terraform-plan-parser';
import {
  migrationPhases,
  DOWNTIME_PHASES,
  movePathProblems,
  targetCollisions,
  openWritersScript,
  preMigrateName,
  volumeTarget,
  preflightScript,
  mountScript,
  copyScript,
  switchScript,
  unswitchScript,
  cleanupScript,
  volumeDevicePath,
  BOOT_ID_COMMAND,
  type MigrationPhase,
} from '../utils/migration-recipes';
import {
  listMigrations,
  createMigration,
  saveMigration,
  ACTIVE_MIGRATION_STATUSES,
  environmentRuns,
  MIGRATE_KINDS,
  archivedFrom,
  archivedMessage,
  type MigrationRecord,
} from '../db/migration-records';
import { recordTerraformStateInLedger, recordSnapshot } from '../cost/ledger-hooks';
import { parseSnapshotTimeout, snapshotClientFor } from '../providers/snapshots';
import { pickSshUser } from '../utils/ssh-target';
import { sshExec, probeSsh } from '../utils/ssh-remote';
import { sourceDeployCredentials } from '../utils/deploy-credentials';
import { DeployManager } from './deploy';
import { logger } from '../utils/logger';
import { findMoveConflicts } from '../utils/host-registry';
import { getBoundaryLogsDir } from '../utils/paths';
import {
  INSTANCE_ADDRESSES,
  terraform,
  terraformJson,
  ledgerOwner,
  runRootScript,
  sshHint,
  loggingFetch,
  captureServerState,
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
  MigrationRunLog,
  secretValues,
  formatMs,
  errorMessage,
} from '../utils/migration-log';
import {
  verifyDomains,
  dockerAppState,
  type ResolvedDockerVolume,
  type DockerAppState,
} from '../utils/migration-docker';

const execFileAsync = promisify(execFile);

export interface MigrateOptions extends ServerOpsOptions {
  dryRun?: boolean | undefined;
  resume?: boolean | undefined;
  rollback?: boolean | undefined;
  cleanup?: boolean | undefined;
  skipSnapshot?: boolean | undefined;
}

/** What a run needs to resume or roll back; stored as the record's `details`. */
interface MigrationDetails {
  phases: MigrationPhase[];
  instanceAddress: string;
  instanceType: string;
  instanceId: string;
  resize?: ResizeChange;
  volume?: VolumeAddition;
  movePaths: string[];
  mountDirectory: string;
  sizeGb: number;
  /** Changes left for `deploy` after the migration (DNS, object storage, provider flags). */
  otherAddresses: string[];
  /** `docker-volume:` entries of move_to_volume and the paths they resolved to. */
  dockerVolumes?: ResolvedDockerVolume[];
  /** How the app is stopped and started: lifecycle.migrate steps, or the Docker defaults. */
  appSteps?: 'config' | 'docker';
  docker?: DockerAppState;
  /** Phase that started but didn't record completion. */
  inProgressPhase?: MigrationPhase;
  bootIdBeforeResize?: string;
  /** One entry per run of this migration (first run, each --resume, --rollback, --cleanup). */
  runs?: RunSummary[];
}

interface RunSummary {
  mode: string;
  logDir: string;
  startedAt: string;
  /** Duration of each top-level span: phases, planning, state captures. */
  ms: Record<string, number>;
  appDownMs: number;
  result: 'completed' | 'failed' | 'rolled_back' | 'cleaned_up' | 'interrupted';
}

/** Phases whose failure leaves the original data untouched, so the app is started again. */
const RESTART_ON_FAILURE: ReadonlySet<MigrationPhase> = new Set(['resize-stop', 'stop', 'sync']);

const PLAN_FILE = 'tfplan.migrate';

function configHash(config: unknown): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function stateValues(state: any, address: string): Record<string, unknown> | undefined {
  const walk = (mod: any): Record<string, unknown> | undefined => {
    for (const r of mod?.resources ?? []) {
      if (r.address === address && r.mode === 'managed') return r.values;
    }
    for (const child of mod?.child_modules ?? []) {
      const found = walk(child);
      if (found) return found;
    }
    return undefined;
  };
  return walk(state?.values?.root_module);
}

/** Addresses a plan changes, ignoring no-ops, reads and provider-only flags. */
function changedAddresses(plan: any): string[] {
  const out: string[] = [];
  for (const rc of plan?.resource_changes ?? []) {
    if (rc.mode !== 'managed') continue;
    const actions: string[] = rc.change?.actions ?? [];
    if (actions.every((a) => a === 'no-op' || a === 'read')) continue;
    if (
      actions.length === 1 &&
      actions[0] === 'update' &&
      changedKnownAttributes(rc).every((a) => PROVIDER_FLAG_ATTRIBUTES.has(a))
    ) {
      continue;
    }
    out.push(rc.address);
  }
  return out;
}

/**
 * Apply only `targets`. `-target` also pulls in the targets' dependencies, so the targeted plan is
 * checked first: if it would change anything else, nothing is applied.
 */
async function applyTargets(ctx: ServerContext<MigrateOptions>, targets: string[]): Promise<void> {
  const planFile = `${PLAN_FILE}.targeted`;
  await terraform(ctx, [
    'plan',
    '-input=false',
    `-out=${planFile}`,
    ...targets.map((t) => `-target=${t}`),
  ]);
  const plan = await terraformJson(ctx, ['show', '-json', planFile], `plan-targeted-${Date.now()}.json`);
  const changed = changedAddresses(plan);
  ctx.log.event('plan.targeted', { targets, changed });
  const extra = changed.filter((a) => !targets.includes(a));
  if (extra.length > 0) {
    throw new Error(`Targeted plan would also change ${extra.join(', ')}; refusing to apply it.`);
  }
  await terraform(ctx, ['apply', '-input=false', planFile]);
  await fs.remove(`${ctx.workingDir}/${planFile}`);
  await recordTerraformStateInLedger(ledgerOwner(ctx), ctx.workingDir);
}

async function readBootId(ctx: ServerContext<MigrateOptions>): Promise<string> {
  return (await sshExec(ctx.host, 'root', BOOT_ID_COMMAND, ctx.sshOpts)).trim();
}

/** Log the server's CPU and memory after a resize; warn when they don't match a Vultr plan id. */
async function checkResizedServer(ctx: ServerContext<MigrateOptions>, d: MigrationDetails): Promise<void> {
  try {
    const out = await sshExec(ctx.host, 'root', "nproc; awk '/MemTotal/ {print $2}' /proc/meminfo", ctx.sshOpts);
    const [cpus, memKb] = out.trim().split(/\s+/).map(Number);
    const memGb = Math.round(((memKb ?? 0) / 1024 / 1024) * 10) / 10;
    ctx.log.event('server.size', { cpus, memKb, target: d.resize?.to });
    console.log(chalk.gray(`  Server now has ${cpus} CPUs and ${memGb} GB memory`));
    const expected = d.resize?.type === 'vultr_instance' ? parseVultrPlan(String(d.resize.to)) : null;
    if (expected && cpus !== expected.vcpus) {
      console.log(chalk.yellow(`  Expected ${expected.vcpus} CPUs for ${d.resize?.to}; the resize may not have taken effect yet.`));
      ctx.log.event('server.size.mismatch', { expected, cpus });
    }
  } catch (err) {
    ctx.log.event('server.size.failed', { error: errorMessage(err) });
  }
}

/**
 * Wait for the server to come back with a new boot id. If it never reboots (a provider that
 * resizes live), continue once the timeout passes and SSH still answers.
 */
async function waitForReboot(ctx: ServerContext<MigrateOptions>, previousBootId: string | undefined, timeoutMs = 10 * 60_000): Promise<void> {
  const start = Date.now();
  let firstUnreachableMs: number | undefined;
  let attempt = 0;
  await new Promise((r) => setTimeout(r, 10_000));
  for (;;) {
    attempt += 1;
    const elapsed = Date.now() - start;
    try {
      await probeSsh(ctx.host, 'root', { ...ctx.sshOpts, connectTimeout: 10 });
      const bootId = await readBootId(ctx);
      ctx.log.event('reboot.poll', { attempt, elapsedMs: elapsed, reachable: true, rebooted: bootId !== previousBootId });
      if (!previousBootId || bootId !== previousBootId) {
        ctx.log.event('reboot.done', { elapsedMs: elapsed, firstUnreachableMs, attempts: attempt });
        console.log(chalk.green(`  Server is back (${formatMs(Date.now() - start)})`));
        return;
      }
      if (Date.now() - start > timeoutMs) {
        ctx.log.event('reboot.none', { elapsedMs: elapsed, firstUnreachableMs });
        console.log(chalk.yellow('  Server did not reboot; continuing because SSH still answers.'));
        return;
      }
    } catch (err) {
      if (firstUnreachableMs === undefined) {
        firstUnreachableMs = elapsed;
        console.log(chalk.gray(`  SSH stopped answering after ${formatMs(elapsed)}`));
      }
      ctx.log.event('reboot.poll', { attempt, elapsedMs: elapsed, reachable: false, error: errorMessage(err).slice(0, 500) });
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Server did not answer SSH within ${Math.round(timeoutMs / 60_000)} minutes of the resize.`);
      }
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

function describePhase(phase: MigrationPhase, d: MigrationDetails): string {
  switch (phase) {
    case 'preflight':
      return `Check ${d.movePaths.join(', ')} exist and fit on the ${d.sizeGb} GB volume`;
    case 'snapshot':
      return `Snapshot ${d.instanceAddress} through the provider API`;
    case 'resize-stop':
      return stopDescription(d);
    case 'resize-apply':
      return resizeAttaches(d)
        ? `Resize ${d.resize?.attribute} ${d.resize?.from} → ${d.resize?.to} and create and attach ${d.volume?.volumeAddress} (terraform apply, server reboots)`
        : `Resize ${d.resize?.attribute} ${d.resize?.from} → ${d.resize?.to} (terraform apply, server reboots)`;
    case 'resize-wait':
      return 'Wait for the server to come back';
    case 'resize-start':
      return startDescription(d);
    case 'volume-apply':
      return d.volume?.attachedByServer
        ? `Create ${d.volume.volumeAddress} and attach it through ${d.volume.attachmentAddress} (terraform apply)`
        : `Create and attach ${d.volume?.volumeAddress} (terraform apply)`;
    case 'volume-mount':
      return `Mount the volume at ${d.mountDirectory} and add it to /etc/fstab`;
    case 'copy':
      return `Copy ${d.movePaths.join(', ')} onto the volume while the app runs`;
    case 'stop':
      return stopDescription(d);
    case 'sync':
      return 'Copy what changed since (rsync --delete)';
    case 'switch':
      return `Move originals to <path>.pre-migrate-<id> and bind-mount the copies in their place`;
    case 'start':
      return startDescription(d);
  }
}

/** The resize apply also creates and attaches the volume (Scaleway, resize and add-volume together). */
function resizeAttaches(d: MigrationDetails): boolean {
  return d.volume?.attachedByServer === true && d.resize !== undefined && !d.phases.includes('volume-apply');
}

function stopDescription(d: MigrationDetails): string {
  return d.appSteps === 'docker' ? `Stop the ${d.docker?.containers.length ?? 0} running containers` : 'Run lifecycle.migrate.stop';
}

function startDescription(d: MigrationDetails): string {
  return d.appSteps === 'docker' ? 'Start the containers again and verify' : 'Run lifecycle.migrate.start and verify';
}

function printRecipe(kind: string, d: MigrationDetails, warnings: string[] = []): void {
  console.log(chalk.blue.bold(`\nMigration: ${kind}`));
  d.phases.forEach((phase, i) => {
    const down = DOWNTIME_PHASES.has(phase) ? chalk.red(' [app stopped]') : '';
    console.log(`  ${i + 1}. ${chalk.bold(phase)}: ${describePhase(phase, d)}${down}`);
  });
  for (const v of d.dockerVolumes ?? []) {
    const users = v.usedBy.length > 0 ? `, used by ${v.usedBy.join(', ')}` : ', used by no container';
    console.log(chalk.gray(`\n  ${v.ref} is ${v.path}${users}. Its copy goes to ${volumeTarget(d.mountDirectory, v.path)}.`));
  }
  if (d.appSteps === 'docker' && d.docker) {
    const app = d.docker;
    console.log(chalk.blue('\n  lifecycle.migrate has no stop and start steps, so migrate uses the Docker defaults:'));
    const order = (cs: DockerAppState['containers']) => cs.map((c) => c.name).join(', ') || '(probe skipped)';
    console.log(`    stop:   docker stop, dependents first: ${order([...app.containers].reverse())}`);
    console.log(`    start:  docker start, dependencies first: ${order(app.containers)}`);
    const checks = ['each container running', 'healthchecks healthy', 'no restarts for 20 s'];
    if (app.domains.length > 0) checks.push(`HTTPS answers from ${app.domains.join(', ')} no worse than before`);
    console.log(`    verify: ${checks.join(', ')}; then lifecycle.migrate.verify, if set`);
  }
  for (const w of warnings) console.log(chalk.yellow(`\n  Warning: ${w}`));
  if (d.otherAddresses.length > 0) {
    console.log(chalk.yellow(`\n  Left for \`boundary-cli deploy\` afterwards: ${d.otherAddresses.join(', ')}`));
  }
  if (d.phases.includes('snapshot')) {
    console.log(chalk.gray('\n  The snapshot is kept, and billed by the provider, until `--cleanup`.'));
  }
}

/** Generate Terraform the way `deploy` does, plan, and turn the plan into migration details. */
async function planMigration(
  ctx: ServerContext<MigrateOptions>
): Promise<{ kind: 'resize' | 'add-volume'; details: MigrationDetails; warnings: string[] }> {
  const { options } = ctx;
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
  console.log(chalk.blue('\n  Planning...'));
  await terraform(ctx, ['init', '-input=false', '-reconfigure']);
  await terraform(ctx, ['plan', '-input=false', `-out=${PLAN_FILE}`]);
  const plan = await terraformJson(ctx, ['show', '-json', PLAN_FILE], 'plan.json');
  await fs.remove(`${ctx.workingDir}/${PLAN_FILE}`);
  const c = classifyMigration(plan);
  ctx.log.event('plan.classified', { ...c, changed: changedAddresses(plan) });

  if (c.unplaced.length > 0) {
    throw new Error(`The plan has changes migrate can't carry out:\n  ${c.unplaced.join('\n  ')}`);
  }
  if (c.kind === 'none') {
    throw new Error('Nothing to migrate: the plan doesn\'t resize the server or add a volume. Use `boundary-cli deploy`.');
  }
  if (c.kind === 'replace-instance') {
    throw new Error(
      'The plan replaces the server, which migrate does not support yet. If user_data, image or SSH keys ' +
        'force it, set compute.preserve_instance to true. Otherwise `boundary-cli deploy --allow-replace` ' +
        'replaces the server without moving data.'
    );
  }
  if (c.resize) {
    const blocker = resizeBlocker(c.resize);
    if (blocker) throw new Error(blocker);
  }

  const infra = (ctx.config as any)?.infrastructure ?? {};
  const ev = infra.storage?.external_volume ?? {};
  const configured = c.kind === 'add-volume' ? ctx.migrate.move_to_volume : [];
  const dockerVolumes = await resolveDockerVolumeRefs(ctx, configured);
  const movePaths = configured.map((p) => dockerVolumes.find((v) => v.ref === p)?.path ?? p);
  const problems = c.kind === 'add-volume'
    ? [...movePathProblems(String(ev.mount_directory ?? ''), movePaths), ...targetCollisions(movePaths)]
    : [];
  if (problems.length > 0) throw new Error(problems.join('\n'));
  const downtime = c.kind === 'resize' || c.resize !== undefined || movePaths.length > 0;
  const hasStop = ctx.migrate.stop.length > 0;
  const hasStart = ctx.migrate.start.length > 0;
  if (hasStop !== hasStart) {
    throw new Error(
      `lifecycle.migrate has ${hasStop ? 'stop' : 'start'} steps but no ${hasStop ? 'start' : 'stop'} steps. ` +
        'Set both, or neither to use the Docker defaults.'
    );
  }
  const useDocker = downtime && !hasStop;
  let docker: DockerAppState | undefined;
  let warnings: string[] = [];
  if (useDocker) {
    const domains = verifyDomains(ctx.config);
    try {
      const { assessment, curl } = await probeDocker(ctx, domains);
      if (assessment.blockers.length > 0) throw dockerBlockedError(assessment.blockers);
      warnings = assessment.warnings;
      docker = dockerAppState(assessment.containers, domains, curl);
    } catch (err) {
      if (/Docker defaults can't be used/.test(errorMessage(err))) throw err;
      if (!options.dryRun) {
        throw new Error(`migrate checks the server as root before using the Docker defaults: ${errorMessage(err)}${sshHint(err)}`);
      }
      warnings = [`Could not check the server for the Docker defaults (${errorMessage(err)}). The run checks again before stopping anything.`];
      docker = dockerAppState([], domains, true);
    }
  }

  const state = await terraformJson(ctx, ['show', '-json']);
  const instanceAddress = INSTANCE_ADDRESSES[options.provider];
  if (!instanceAddress) throw new Error(`migrate does not support provider ${options.provider}`);
  const instanceId = stateValues(state, instanceAddress)?.['id'];
  if (typeof instanceId !== 'string' && typeof instanceId !== 'number') {
    throw new Error(`${instanceAddress} is not in Terraform state; deploy first.`);
  }

  const details: MigrationDetails = {
    phases: migrationPhases({
      kind: c.kind,
      withResize: c.resize !== undefined,
      movePaths,
      snapshot: !options.skipSnapshot,
      attachedByServer: c.volume?.attachedByServer === true,
    }),
    instanceAddress,
    instanceType: instanceAddress.split('.')[0]!,
    instanceId: String(instanceId),
    movePaths,
    mountDirectory: String(ev.mount_directory ?? '').replace(/\/+$/, ''),
    sizeGb: Number(ev.size_gb ?? 0),
    otherAddresses: c.otherAddresses,
    ...(dockerVolumes.length > 0 ? { dockerVolumes } : {}),
    appSteps: useDocker ? 'docker' : 'config',
    ...(docker ? { docker } : {}),
    ...(c.resize ? { resize: c.resize } : {}),
    ...(c.volume ? { volume: c.volume } : {}),
  };
  ctx.log.event('plan.details', { kind: c.kind, details });
  return { kind: c.kind, details, warnings };
}

async function runPhase(ctx: ServerContext<MigrateOptions>, record: MigrationRecord, phase: MigrationPhase): Promise<void> {
  const d = record.details as unknown as MigrationDetails;
  switch (phase) {
    case 'preflight':
      return runRootScript(ctx, 'preflight', preflightScript({ movePaths: d.movePaths, sizeGb: d.sizeGb }));
    case 'snapshot':
      await takeSnapshot(ctx, d.instanceId, `boundary-migrate-${record.id}`, record.snapshotIds[0], async (id) => {
        record.snapshotIds = [id];
        await saveMigration(record);
      });
      return;
    case 'resize-stop':
    case 'stop':
      return stopApp(ctx, record.details as AppControl, () => saveMigration(record));
    case 'resize-apply':
      if (!d.bootIdBeforeResize) {
        d.bootIdBeforeResize = await readBootId(ctx);
        await saveMigration(record);
      }
      // With a Scaleway attach pending, this apply also creates and attaches the volume.
      return applyTargets(ctx, resizeAttaches(d) ? [d.resize!.address, d.volume!.volumeAddress] : [d.resize!.address]);
    case 'resize-wait':
      await waitForReboot(ctx, d.bootIdBeforeResize);
      await takeServerLock(ctx);
      await checkResizedServer(ctx, d);
      return captureServerState(ctx, 'after resize', d);
    case 'resize-start':
    case 'start':
      return startApp(ctx, record.details as AppControl, () => saveMigration(record));
    case 'volume-apply':
      await applyTargets(
        ctx,
        [d.volume!.volumeAddress, d.volume!.attachmentAddress].filter((a): a is string => Boolean(a))
      );
      // The device path rule for each provider is the likeliest thing to be wrong; record what appeared.
      return captureServerState(ctx, 'after volume attach', d);
    case 'volume-mount': {
      const state = await terraformJson(ctx, ['show', '-json']);
      const values = stateValues(state, d.volume!.volumeAddress);
      if (!values) throw new Error(`${d.volume!.volumeAddress} is not in state after apply`);
      ctx.log.event('volume.state', { address: d.volume!.volumeAddress, values });
      const device = volumeDevicePath(d.volume!.volumeType, values);
      ctx.log.event('volume.device', { device });
      return runRootScript(
        ctx,
        'mount',
        mountScript({ migrationId: record.id, device, mountDirectory: d.mountDirectory, sizeGb: d.sizeGb })
      );
    }
    case 'copy':
      return runRootScript(ctx, 'copy', copyScript({ movePaths: d.movePaths, mountDirectory: d.mountDirectory, final: false }));
    case 'sync':
      await runRootScript(ctx, 'open writers', openWritersScript({ movePaths: d.movePaths }));
      return runRootScript(ctx, 'sync', copyScript({ movePaths: d.movePaths, mountDirectory: d.mountDirectory, final: true }));
    case 'switch':
      return runRootScript(
        ctx,
        'switch',
        switchScript({ migrationId: record.id, movePaths: d.movePaths, mountDirectory: d.mountDirectory })
      );
  }
}

async function runPhases(ctx: ServerContext<MigrateOptions>, record: MigrationRecord): Promise<void> {
  const d = record.details as unknown as MigrationDetails;
  await ctx.log.span('check root SSH', () => pickSshUser(ctx.host, ['root'], ctx.sshOpts)).catch((err) => {
    throw new Error(`migrate mounts volumes and edits /etc/fstab, so it needs SSH as root: ${err.message}`);
  });
  await takeServerLock(ctx, ctx.options.breakLock);
  const conflicts = findMoveConflicts(d.movePaths, ctx.hostSession?.others ?? []);
  if (conflicts.length > 0) {
    throw new Error(`move_to_volume overlaps other projects on ${ctx.host}:\n  ${conflicts.join('\n  ')}`);
  }
  await captureServerState(ctx, 'before', d);
  for (let i = 0; i < d.phases.length; i++) {
    const phase = d.phases[i]!;
    if (record.completedPhases.includes(phase)) {
      console.log(chalk.gray(`\n[${i + 1}/${d.phases.length}] ${phase}: done earlier`));
      continue;
    }
    console.log(chalk.blue.bold(`\n[${i + 1}/${d.phases.length}] ${phase}: ${describePhase(phase, d)}`));
    d.inProgressPhase = phase;
    await saveMigration(record);
    try {
      await ctx.log.span(phase, () => runPhase(ctx, record, phase));
    } catch (err) {
      record.status = 'failed';
      await saveMigration(record);
      console.error(chalk.red(`\n✗ ${phase} failed: ${err instanceof Error ? err.message : String(err)}`));
      await captureServerState(ctx, `after ${phase} failed`, d);
      if (RESTART_ON_FAILURE.has(phase)) {
        console.log(chalk.yellow('  The original data is untouched; starting the app again.'));
        await startApp(ctx, record.details as AppControl, () => saveMigration(record)).catch((startErr) =>
          console.error(chalk.red(`  start failed too: ${startErr instanceof Error ? startErr.message : String(startErr)}`))
        );
      }
      const base = `boundary-cli migrate ${ctx.options.environment} ${ctx.options.provider}`;
      throw new Error(`Migration ${record.id} stopped at ${phase}. Fix the cause and run \`${base} --resume\`, or undo it with \`${base} --rollback\`.`);
    }
    record.completedPhases.push(phase);
    delete d.inProgressPhase;
    await saveMigration(record);
  }
  record.status = 'completed';
  await saveMigration(record);
  await captureServerState(ctx, 'after', d);

  console.log(chalk.green.bold(`\n✅ Migration ${record.id} completed`));
  if (d.otherAddresses.length > 0) {
    console.log(chalk.yellow(`  Run \`boundary-cli deploy ${ctx.options.environment} ${ctx.options.provider}\` to apply: ${d.otherAddresses.join(', ')}`));
  }
  const kept = d.phases.includes('switch') ? d.movePaths.map((p) => preMigrateName(p, record.id)) : [];
  if (kept.length > 0 || record.snapshotIds.length > 0) {
    console.log(chalk.gray('  Kept until you run --cleanup after checking the app:'));
    for (const k of kept) console.log(chalk.gray(`    ${k}`));
    for (const s of record.snapshotIds) console.log(chalk.gray(`    snapshot ${s}`));
  }
}

async function rollback(ctx: ServerContext<MigrateOptions>, record: MigrationRecord): Promise<void> {
  const d = record.details as unknown as MigrationDetails;
  const done = new Set<string>(record.completedPhases);
  const touched = (p: MigrationPhase) => done.has(p) || d.inProgressPhase === p;
  await confirmEnvironment(ctx.options, `roll back migration ${record.id}`);

  const switched = touched('switch');
  const stopped = touched('stop') && !done.has('start');
  const resizeStopped = touched('resize-stop') && !done.has('resize-start');

  ctx.log.event('rollback.plan', { switched, stopped, resizeStopped, completedPhases: record.completedPhases });

  if (resizeStopped) {
    await ctx.log.span('wait for SSH', () => waitForReboot(ctx, undefined, 5 * 60_000));
  }
  await takeServerLock(ctx, ctx.options.breakLock);
  await captureServerState(ctx, 'before rollback', d);
  if (switched) {
    if (!stopped) await ctx.log.span('stop', () => stopApp(ctx, record.details as AppControl, () => saveMigration(record)));
    await runRootScript(ctx, 'unswitch', unswitchScript({ migrationId: record.id, movePaths: d.movePaths, mountDirectory: d.mountDirectory }));
  }
  if (switched || stopped || resizeStopped) {
    await ctx.log.span('start', () => startApp(ctx, record.details as AppControl, () => saveMigration(record)));
  }
  await captureServerState(ctx, 'after rollback', d);

  record.status = 'rolled_back';
  await saveMigration(record);
  console.log(chalk.green.bold(`\n✅ Migration ${record.id} rolled back`));
  if (switched || touched('copy')) {
    console.log(chalk.gray(`  Copies on the volume are left in place: ${d.movePaths.map((p) => volumeTarget(d.mountDirectory, p)).join(', ')}`));
  }
  if (touched('volume-apply') || (resizeAttaches(d) && touched('resize-apply'))) {
    console.log(chalk.gray('  The volume stays attached. To remove it, set external_volume.enabled to false and run deploy.'));
  }
  if (touched('resize-apply')) {
    console.log(
      chalk.yellow(
        `  The server was resized to ${d.resize?.to}. Set compute back in infra.json and run deploy where the provider ` +
          `allows shrinking (Vultr doesn't), or restore snapshot ${record.snapshotIds[0] ?? '(none taken)'} in the provider console.`
      )
    );
  }
}

/**
 * Delete what the latest migration kept, and the snapshots earlier finished migrations still
 * hold. Originals kept by earlier migrations are left alone.
 */
async function cleanup(ctx: ServerContext<MigrateOptions>, record: MigrationRecord, earlier: MigrationRecord[]): Promise<void> {
  const d = record.details as unknown as MigrationDetails;
  const kept = record.status === 'completed' && record.completedPhases.includes('switch')
    ? d.movePaths.map((p) => preMigrateName(p, record.id))
    : [];
  const older = earlier.filter((r) => r.snapshotIds.length > 0 && ['completed', 'rolled_back'].includes(r.status));
  console.log(chalk.blue.bold(`\nCleanup for migration ${record.id}:`));
  for (const k of kept) console.log(`  delete ${k} on the server`);
  for (const s of record.snapshotIds) console.log(`  delete snapshot ${s}`);
  for (const r of older) for (const s of r.snapshotIds) console.log(`  delete snapshot ${s} (from migration ${r.id})`);
  if (kept.length === 0 && record.snapshotIds.length === 0 && older.length === 0) {
    console.log('  nothing to delete');
  } else {
    await confirmEnvironment(ctx.options, 'delete these');
  }
  if (kept.length > 0) {
    if (!ctx.host) throw new Error(`No server address in ${ctx.workingDir}, so the kept originals can't be deleted.`);
    await takeServerLock(ctx, ctx.options.breakLock);
    await runRootScript(ctx, 'cleanup', cleanupScript({ migrationId: record.id, movePaths: d.movePaths }));
  }
  const remaining: string[] = [];
  if (record.snapshotIds.length > 0) {
    const client = snapshotClientFor(ctx.options.provider, loggingFetch(ctx));
    for (const s of record.snapshotIds) {
      try {
        await ctx.log.span(`delete snapshot ${s}`, () => client.delete(s));
        await recordSnapshot(ledgerOwner(ctx), { remoteId: s, region: null, sizeGb: null }, 'deleted');
        console.log(chalk.gray(`  Deleted snapshot ${s}`));
      } catch (err) {
        remaining.push(s);
        console.error(chalk.red(`  Could not delete snapshot ${s}: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }
  record.snapshotIds = remaining;
  record.status = remaining.length === 0 ? 'cleaned_up' : record.status;
  await saveMigration(record);
  let failed = remaining.length > 0;
  for (const r of older) {
    const client = snapshotClientFor(ctx.options.provider, loggingFetch(ctx));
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
    r.snapshotIds = left;
    if (left.length === 0 && !r.completedPhases.includes('switch')) r.status = 'cleaned_up';
    await saveMigration(r);
    failed ||= left.length > 0;
  }
  if (failed) throw new Error('Some snapshots were not deleted; rerun --cleanup.');
  console.log(chalk.green.bold('✅ Cleanup done'));
}

/** Durations of this run's spans, and where the log is. */
function printTimings(log: MigrationRunLog): void {
  const lines = log.summaryLines();
  if (lines.length === 0) return;
  console.log(chalk.blue.bold('\nTimings'));
  for (const line of lines) console.log(chalk.gray(line));
  const down = log.downtimeMs();
  if (down > 0) console.log(chalk.gray(`  App stopped for ${formatMs(down)} in this run`));
  console.log(chalk.gray(`  Run log: ${log.dir}`));
}

async function saveRun(record: MigrationRecord, log: MigrationRunLog, mode: string, result: RunSummary['result']): Promise<void> {
  const d = record.details as unknown as MigrationDetails;
  d.runs = [
    ...(d.runs ?? []),
    {
      mode,
      logDir: log.dir,
      startedAt: log.spans[0]?.startedAt ?? new Date().toISOString(),
      ms: log.topLevelMs(),
      appDownMs: log.downtimeMs(),
      result,
    },
  ];
  await saveMigration(record);
}

async function toolVersions(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { node: process.version, platform: `${process.platform}-${process.arch}` };
  try {
    const { stdout } = await execFileAsync('terraform', ['version', '-json']);
    out['terraform'] = JSON.parse(stdout);
  } catch (err) {
    out['terraform'] = `unavailable: ${errorMessage(err)}`;
  }
  try {
    const { stderr } = await execFileAsync('ssh', ['-V']);
    out['ssh'] = stderr.trim();
  } catch (err) {
    out['ssh'] = `unavailable: ${errorMessage(err)}`;
  }
  return out;
}

export async function runMigrate(options: MigrateOptions): Promise<void> {
  const modes = [options.resume, options.rollback, options.cleanup].filter(Boolean).length;
  if (modes > 1) throw new Error('Use only one of --resume, --rollback and --cleanup.');
  const mode = options.cleanup
    ? 'cleanup'
    : options.rollback
      ? 'rollback'
      : options.resume
        ? 'resume'
        : options.dryRun
          ? 'dry-run'
          : 'run';

  const project = inferProjectName();
  const key = { project, environment: options.environment, provider: options.provider };
  console.log(chalk.blue.bold(`boundary-cli migrate: ${project} ${options.environment} on ${options.provider}`));
  sourceDeployCredentials(project, options.environment, options.provider);

  const log = MigrationRunLog.create(
    getBoundaryLogsDir(),
    `${options.environment}-${options.provider}-${mode}`,
    secretValues(process.env)
  );
  console.log(chalk.gray(`  Run log: ${log.dir}`));
  const { confirm: _confirm, ...loggedOptions } = options;
  log.event('start', { project, mode, options: loggedOptions, versions: await toolVersions() });

  let record: MigrationRecord | null = null;
  let result: RunSummary['result'] | undefined;
  let current: ServerContext<MigrateOptions> | undefined;
  const onSigint = () => {
    log.event('interrupted');
    console.error(chalk.yellow('\nInterrupted — releasing the server lock before exiting.'));
    printTimings(log);
    void (current?.hostSession?.release() ?? Promise.resolve()).finally(() => process.exit(130));
  };
  process.once('SIGINT', onSigint);

  const context = async () => {
    const ctx = await buildServerContext(options, log, 'migrate', { hostOptional: Boolean(options.cleanup) });
    log.addSecrets(secretValues(ctx.envVars));
    current = ctx;
    return ctx;
  };

  try {
    const all = await listMigrations(key);
    const archived = archivedFrom(all);
    if (archived) throw new Error(archivedMessage(key, archived.archiveId));
    const others = environmentRuns(all).find((r) => !MIGRATE_KINDS.has(r.kind) && ACTIVE_MIGRATION_STATUSES.has(r.status));
    if (others) {
      throw new Error(
        `A ${others.kind} run (${others.id}) is ${others.status}. Finish it with ` +
          `\`boundary-cli ${others.kind} ${options.environment} ${options.provider} --resume\` first.`
      );
    }
    const migrations = all.filter((r) => MIGRATE_KINDS.has(r.kind));
    const latest = migrations[0] ?? null;
    const active = latest && ACTIVE_MIGRATION_STATUSES.has(latest.status) ? latest : null;
    log.event('latest', latest ? { id: latest.id, status: latest.status, completedPhases: latest.completedPhases } : {});

    if (options.cleanup) {
      if (!latest || !['completed', 'rolled_back', 'cleaned_up'].includes(latest.status)) {
        throw new Error('No completed or rolled-back migration to clean up.');
      }
      record = latest;
      const earlier = migrations.filter((r) => r.id !== latest.id);
      await cleanup(await context(), latest, earlier);
      result = 'cleaned_up';
      return;
    }
    if (options.rollback) {
      if (!active) throw new Error('No running or failed migration to roll back.');
      record = active;
      await rollback(await context(), active);
      result = 'rolled_back';
      return;
    }
    if (options.resume) {
      if (!active) throw new Error('No running or failed migration to resume.');
      const ctx = await context();
      if (configHash(ctx.config) !== active.configSha256) {
        throw new Error(
          'infra.json changed since this migration started. Put it back, or roll the migration back first.'
        );
      }
      record = active;
      active.status = 'running';
      await saveMigration(active);
      await runPhases(ctx, active);
      result = 'completed';
      return;
    }
    if (active) {
      const base = `boundary-cli migrate ${options.environment} ${options.provider}`;
      throw new Error(`Migration ${active.id} is ${active.status}. Run \`${base} --resume\` or \`${base} --rollback\`.`);
    }

    const ctx = await context();
    const { kind, details, warnings } = await planMigration(ctx);
    printRecipe(kind, details, warnings);
    if (options.dryRun) {
      console.log(chalk.yellow('\nDry run: nothing was changed on the server or in the cloud account.'));
      return;
    }
    await confirmEnvironment(options, `run this migration`);
    record = await createMigration({
      ...key,
      kind,
      configSha256: configHash(ctx.config),
      details: details as unknown as Record<string, unknown>,
    });
    log.event('migration.created', { id: record.id, kind });
    logger.info('migration started', { id: record.id, kind, ...key, log: log.dir });
    await runPhases(ctx, record);
    result = 'completed';
  } catch (err) {
    log.event('error', { message: errorMessage(err), ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) });
    throw new Error(`${errorMessage(err)}\n  Run log: ${log.dir}`);
  } finally {
    process.off('SIGINT', onSigint);
    await current?.hostSession?.release();
    log.event('finish', { result: result ?? 'failed', appDownMs: log.downtimeMs(), ms: log.topLevelMs() });
    printTimings(log);
    if (record) await saveRun(record, log, mode, result ?? 'failed');
  }
}

export function migrateCommand(program: Command) {
  program
    .command('migrate')
    .description('Move a running deployment to the infrastructure in infra.json: resize in place, or add a volume and move data onto it')
    .argument('<environment>', 'Target environment')
    .argument('[provider]', `Cloud provider (${formatProviderHelpList()})`, 'vultr')
    .option('-u, --user <name>', 'SSH user for stop/start/verify steps (default: sudo_username, then root, ubuntu)')
    .option('-i, --identity <path>', 'SSH private key path (or set BOUNDARY_SSH_IDENTITY)')
    .option('--dry-run', 'Plan and print the migration without changing anything')
    .option('--resume', 'Continue a failed or interrupted migration')
    .option('--rollback', 'Undo a failed or interrupted migration')
    .option('--cleanup', 'Delete the originals and snapshot a finished migration kept')
    .option('--confirm <environment>', 'Type the environment name here instead of at a prompt')
    .option('--skip-snapshot', 'Do not snapshot the server first')
    .option('--snapshot-timeout <minutes>', 'How long to wait for the snapshot before stopping (default 30); --resume waits for the same snapshot')
    .option('--break-lock', 'Remove a leftover server-wide update lock before taking it')
    .action(async (environment: string, providerArg: string, opts) => {
      try {
        await runMigrate({
          environment,
          provider: resolveRunnableProvider(providerArg),
          user: opts.user,
          identity: opts.identity,
          dryRun: Boolean(opts.dryRun),
          resume: Boolean(opts.resume),
          rollback: Boolean(opts.rollback),
          cleanup: Boolean(opts.cleanup),
          confirm: opts.confirm,
          skipSnapshot: Boolean(opts.skipSnapshot),
          snapshotTimeout: opts.snapshotTimeout === undefined ? undefined : parseSnapshotTimeout(opts.snapshotTimeout),
          breakLock: Boolean(opts.breakLock),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red('❌ migrate failed:'), message);
        logger.error('migrate failed', { error: message });
        process.exit(1);
      }
    });
}
