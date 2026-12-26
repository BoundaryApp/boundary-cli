/**
 * Server operations shared by `migrate`, `archive` and `restore`: the run context, Terraform
 * calls, root scripts, the server lock, app stop/start (configured steps or the Docker
 * defaults), and provider snapshots.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import fs from 'fs-extra';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { Readable } from 'stream';
import type { EnvironmentType, Provider } from '../types/index';
import { getInfrastructureWorkspaceRoot, getDeploymentWorkingDir, inferProjectName } from './paths';
import { findInfrastructureConfig } from './config-loader';
import { trackChild } from './run-signals';
import { loadUserDataEnvVars } from './user-data-substitution';
import { extractUserDataSpecFromConfig } from './user-data-assembler';
import { extractUserDataFilesFromConfig } from './user-data-files';
import {
  extractLifecycleMigrateFromConfig,
  extractLifecycleUpdateFromConfig,
  resolveUpdateWorkdir,
  describeUpdateStep,
  isDockerVolumeRef,
  dockerVolumeName,
  type LifecycleMigrate,
  type UpdateStep,
} from './lifecycle-update';
import { serverStateScript } from './migration-recipes';
import { recordSnapshot } from '../cost/ledger-hooks';
import { snapshotClientFor, waitForSnapshot, digitalOceanSnapshotClient, type FetchLike } from '../providers/snapshots';
import { resolvePublicIp, buildUserCandidates, resolveIdentity, pickSshUser } from './ssh-target';
import { sshExec, sshSpawnWithInput, type SshRemoteOptions } from './ssh-remote';
import { runLifecycleSteps } from '../commands/update';
import { assertNotAttached } from './attach';
import { openHostSession, buildProjectDirEnv, type HostSession } from './host-registry';
import { MigrationRunLog, formatMs, errorMessage } from './migration-log';
import {
  dockerProbeScript,
  parseDockerProbe,
  assessDockerDefaults,
  verifyDomains,
  dockerAppState,
  dockerStopScript,
  dockerStartScript,
  dockerStatusScript,
  parseDockerStatus,
  compareDockerStatus,
  restartedBetween,
  errorRateNotes,
  BASELINE_LOG_MINUTES,
  dockerVolumesScript,
  parseDockerVolumes,
  parseDockerVolumeUsers,
  resolveDockerVolume,
  type ResolvedDockerVolume,
  type DockerAppState,
  type DockerAssessment,
  type DockerStatus,
} from './migration-docker';

const execFileAsync = promisify(execFile);

export type ServerCommand = 'migrate' | 'archive' | 'restore' | 'destroy';

export interface ServerOpsOptions {
  environment: EnvironmentType;
  provider: Provider;
  user?: string | undefined;
  identity?: string | undefined;
  /** Environment name typed back on the command line, for non-interactive runs. */
  confirm?: string | undefined;
  /** Remove a leftover server-wide update lock before taking it. */
  breakLock?: boolean | undefined;
  /** Minutes to wait for a snapshot before stopping the run (`--snapshot-timeout`). */
  snapshotTimeout?: number | undefined;
}

/** How a run stops and starts the app; kept in the run record so a resume uses the same. */
export interface AppControl {
  /** lifecycle.migrate steps, or the Docker defaults. */
  appSteps?: 'config' | 'docker' | undefined;
  docker?: DockerAppState | undefined;
}

export const INSTANCE_ADDRESSES: Record<string, string> = {
  vultr: 'vultr_instance.instance',
  hetzner: 'hcloud_server.instance',
  digitalocean: 'digitalocean_droplet.instance',
  scaleway: 'scaleway_instance_server.instance',
};


/** How long the default verify waits for containers, healthchecks and domains to come back. */
const DOCKER_VERIFY_TIMEOUT_MS = 5 * 60_000;
/** How long the default verify watches for restarts once everything is up. */
const DOCKER_SETTLE_MS = 20_000;

export interface ServerContext<O extends ServerOpsOptions = ServerOpsOptions> {
  options: O;
  command: ServerCommand;
  project: string;
  workspaceRoot: string;
  workingDir: string;
  config: unknown;
  migrate: LifecycleMigrate;
  host: string;
  identity: string | undefined;
  sshOpts: SshRemoteOptions;
  envVars: Record<string, string>;
  secretSources: string[];
  workdir: string | undefined;
  appUser?: string;
  log: MigrationRunLog;
  /** The server-wide lock `update` also takes; held from the first server change to the end. */
  hostSession?: HostSession;
}


/**
 * Run terraform with its output echoed and copied into the run log. Unless TF_LOG is already set,
 * Terraform's debug log (provider API requests and responses) goes to its own file in the run
 * directory, and known secret values are replaced in it afterwards.
 */
export async function terraform(ctx: ServerContext, args: string[]): Promise<void> {
  const { log } = ctx;
  const command = args[0]!;
  const tfLogPath = log.nextTerraformLogPath(command);
  const env = process.env['TF_LOG'] ? process.env : { ...process.env, TF_LOG: 'DEBUG', TF_LOG_PATH: tfLogPath };
  const targets = args.filter((a) => a.startsWith('-target=')).map((a) => a.slice('-target='.length));
  const sink = log.sink(`terraform ${command}`);
  try {
    await log.span(`terraform ${command}${targets.length ? ` (${targets.join(', ')})` : ''}`, () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn('terraform', args, { cwd: ctx.workingDir, stdio: ['inherit', 'pipe', 'pipe'], env });
        trackChild(child);
        child.stdout.on('data', (c: Buffer) => sink('stdout', c));
        child.stderr.on('data', (c: Buffer) => sink('stderr', c));
        child.on('error', (err) => reject(new Error(`Failed to start terraform: ${err.message}`)));
        child.on('close', (code) => {
          sink.flush();
          if (code === 0) resolve();
          else reject(new Error(`terraform ${command} exited with code ${code}; debug log: ${tfLogPath}`));
        });
      })
    );
  } finally {
    log.scrubFile(tfLogPath);
  }
}

/** `terraform show -json`, timed; `saveAs` keeps a copy in the run directory. */
export async function terraformJson(ctx: ServerContext, args: string[], saveAs?: string): Promise<any> {
  return ctx.log.span(`terraform ${args.join(' ')}`, async () => {
    const { stdout } = await execFileAsync('terraform', args, {
      cwd: ctx.workingDir,
      env: process.env,
      maxBuffer: 50 * 1024 * 1024,
    });
    if (saveAs) await fs.writeFile(`${ctx.log.dir}/${saveAs}`, ctx.log.scrub(stdout), { mode: 0o600 });
    return JSON.parse(stdout);
  });
}

export function ledgerOwner(ctx: ServerContext) {
  return { project: ctx.project, environment: ctx.options.environment, provider: ctx.options.provider };
}


/** Run a root script, timed, with its text and output in the run log. */
export async function runRootScript(ctx: ServerContext, name: string, script: string): Promise<void> {
  ctx.log.attach(`script: ${name}`, script);
  const sink = ctx.log.sink(`root ${name}`);
  try {
    await ctx.log.span(`ssh root: ${name}`, () =>
      sshSpawnWithInput(ctx.host, 'root', 'bash -s', Readable.from([script]), { ...ctx.sshOpts, onOutput: sink })
    );
  } catch (err) {
    throw new Error(`${name} script failed on the server: ${errorMessage(err)}${sshHint(err)}`);
  } finally {
    sink.flush();
  }
}

/** ssh exits 255 when the connection or authentication failed, not the remote command. */
export function sshHint(err: unknown): string {
  return /exit code 255\b/.test(errorMessage(err)) ? ' (ssh exit 255: the connection or login failed, not the script)' : '';
}

/**
 * Save the server's size, disks, mounts and fstab to the run log. Best effort: a failure is
 * logged and ignored, since this runs after other failures too.
 */
export async function captureServerState(
  ctx: ServerContext,
  label: string,
  d?: { mountDirectory?: string; movePaths?: string[] }
): Promise<void> {
  const sink = ctx.log.sink(`state ${label}`, { echo: false });
  ctx.log.attach(`server state: ${label}`, '');
  try {
    await ctx.log.span(`server state: ${label}`, () =>
      sshSpawnWithInput(
        ctx.host,
        'root',
        'bash -s',
        Readable.from([serverStateScript({ mountDirectory: d?.mountDirectory || undefined, movePaths: d?.movePaths })]),
        { ...ctx.sshOpts, connectTimeout: 10, onOutput: sink }
      )
    );
    console.log(chalk.gray(`  Server state (${label}) saved to the run log`));
  } catch (err) {
    ctx.log.event('state.failed', { label, error: errorMessage(err) });
    console.log(chalk.gray(`  Could not read server state (${label}): ${errorMessage(err)}`));
  } finally {
    sink.flush();
  }
}

/** fetch that records each provider API call's method, URL, status, time and response body. */
export function loggingFetch(ctx: ServerContext): FetchLike {
  return async (url, init) => {
    const started = Date.now();
    const method = init?.method ?? 'GET';
    try {
      const res = await fetch(url, init);
      const body = await res.clone().text();
      ctx.log.event('http', { method, url, status: res.status, ms: Date.now() - started, body: body.slice(0, 4000) });
      return res;
    } catch (err) {
      ctx.log.event('http.error', { method, url, ms: Date.now() - started, error: errorMessage(err) });
      throw err;
    }
  };
}

export async function appUser(ctx: ServerContext): Promise<string> {
  if (!ctx.appUser) {
    const candidates = buildUserCandidates(ctx.options.user, ctx.envVars);
    ctx.appUser = await ctx.log.span('pick SSH user', () => pickSshUser(ctx.host, candidates, ctx.sshOpts));
    ctx.log.event('ssh.user', { candidates, user: ctx.appUser });
  }
  return ctx.appUser;
}

/**
 * Take the server-wide lock `boundary-cli update` takes, so no update (of this or an attached
 * project) runs while migrate stops the app or moves data. A reboot clears /run/lock, so this
 * is called again after one; it first releases a lock this run still holds.
 */
export async function takeServerLock(ctx: ServerContext, breakLock = false): Promise<void> {
  await ctx.hostSession?.release();
  const user = await appUser(ctx);
  ctx.hostSession = await ctx.log.span('server lock', () =>
    openHostSession({
      host: ctx.host,
      user,
      sshOpts: ctx.sshOpts,
      project: ctx.project,
      environment: ctx.options.environment,
      required: false,
      breakLock,
      command: ctx.command,
      warn: (message) => {
        ctx.log.event('lock.warning', { message });
        console.log(chalk.yellow(`  Warning: ${message}`));
      },
    })
  );
  const others = ctx.hostSession.others.map((o) => o.project);
  ctx.log.event('lock.taken', { user, others });
  if (others.length > 0) console.log(chalk.gray(`  Other projects on this server: ${others.join(', ')}`));
}

export async function runAppSteps(ctx: ServerContext, steps: UpdateStep[], label: string): Promise<void> {
  if (steps.length === 0) {
    console.log(chalk.gray(`  No lifecycle.migrate.${label} steps`));
    return;
  }
  if (!ctx.workdir) {
    throw new Error('Set lifecycle.migrate.workdir (or lifecycle.update.workdir) so stop/start/verify steps have a directory.');
  }
  const user = await appUser(ctx);
  const sink = ctx.log.sink(label);
  let endStep: ((err?: unknown) => unknown) | undefined;
  try {
    await runLifecycleSteps({
    steps,
    environment: ctx.options.environment,
    provider: ctx.options.provider,
    project: ctx.project,
    workspaceRoot: ctx.workspaceRoot,
    workdir: ctx.workdir,
    host: ctx.host,
    user,
    userOption: ctx.options.user,
    identity: ctx.identity,
    identityOption: ctx.options.identity,
    sshOpts: { ...ctx.sshOpts, onOutput: sink },
    envVars: ctx.envVars,
    secretSources: ctx.secretSources,
    ...(ctx.hostSession
      ? {
          projectDirs: buildProjectDirEnv([...ctx.hostSession.others, { project: ctx.project, workdir: ctx.workdir }]),
          syncSession: { host: ctx.host, user, others: ctx.hostSession.others },
        }
      : {}),
    label,
    onStep: (i, step) => {
      sink.flush();
      endStep?.();
      endStep = ctx.log.begin(`${label} ${i + 1}/${steps.length}: ${describeUpdateStep(step)}`);
    },
  });
    sink.flush();
    endStep?.();
  } catch (err) {
    sink.flush();
    endStep?.(err);
    throw err;
  }
}

export async function stopApp(ctx: ServerContext, d: AppControl, save: () => Promise<void>): Promise<void> {
  if (d.appSteps === 'docker') {
    await stopDocker(ctx, d, save);
  } else {
    await runAppSteps(ctx, ctx.migrate.stop, 'stop');
  }
  ctx.log.appDown();
}

export async function startApp(ctx: ServerContext, d: AppControl, save: () => Promise<void>): Promise<void> {
  if (d.appSteps === 'docker') {
    const app = d.docker;
    if (!app?.stoppedAt) {
      console.log(chalk.gray('  The default stop did not run, so there is nothing to start.'));
      return;
    }
    await runRootScript(ctx, 'docker start', dockerStartScript(app));
    ctx.log.appUp();
    await verifyDocker(ctx, app);
    await runAppSteps(ctx, ctx.migrate.verify, 'verify');
    delete app.stoppedAt;
    await save();
    return;
  }
  await runAppSteps(ctx, ctx.migrate.start, 'start');
  ctx.log.appUp();
  await runAppSteps(ctx, ctx.migrate.verify, 'verify');
}

export async function probeDocker(ctx: ServerContext, domains: string[]): Promise<{ assessment: DockerAssessment; curl: boolean }> {
  const script = dockerProbeScript();
  ctx.log.attach('script: docker probe', script);
  const out = await ctx.log.span('docker probe', () => sshExec(ctx.host, 'root', script, ctx.sshOpts));
  const probe = parseDockerProbe(out);
  const assessment = assessDockerDefaults(probe, domains, { hasVerifySteps: ctx.migrate.verify.length > 0 });
  ctx.log.event('docker.probe', { probe, blockers: assessment.blockers, warnings: assessment.warnings });
  return { assessment, curl: probe.curl };
}

/** Look up `docker-volume:` entries on the server; plain paths are left as they are. */
export async function resolveDockerVolumeRefs(ctx: ServerContext, paths: string[]): Promise<ResolvedDockerVolume[]> {
  const refs = paths.filter(isDockerVolumeRef);
  if (refs.length === 0) return [];
  let out: string;
  try {
    out = await ctx.log.span('docker volumes', () => sshExec(ctx.host, 'root', dockerVolumesScript(), ctx.sshOpts));
  } catch (err) {
    throw new Error(`${ctx.command} looks up ${refs.join(', ')} on the server as root: ${errorMessage(err)}${sshHint(err)}`);
  }
  const volumes = parseDockerVolumes(out);
  const users = parseDockerVolumeUsers(out);
  const resolved = refs.map((ref) => resolveDockerVolume(ref, dockerVolumeName(ref), volumes, users));
  ctx.log.event('docker.volumes', { volumes, resolved });
  return resolved;
}

export function dockerBlockedError(blockers: string[]): Error {
  return new Error(
    'lifecycle.migrate has no stop and start steps, and the Docker defaults can\'t be used on this server:\n  ' +
      blockers.join('\n  ') +
      '\nFix these, or set lifecycle.migrate stop and start (see docs/MIGRATE_COMMAND.md).'
  );
}

export async function readDockerStatus(ctx: ServerContext, app: DockerAppState, logsSince?: string): Promise<DockerStatus> {
  const script = dockerStatusScript({
    ids: app.containers.map((c) => c.id),
    domains: app.domains,
    curl: app.curl,
    ...(logsSince ? { logsSince } : {}),
  });
  const out = await sshExec(ctx.host, 'root', script, ctx.sshOpts);
  const status = parseDockerStatus(out, new Date().toISOString(), logsSince);
  ctx.log.event('docker.status', { ...status, containers: status.containers.map(({ name, status: st, health, restartCount, exitCode, oomKilled }) => ({ name, status: st, health, restartCount, exitCode, oomKilled })) });
  return status;
}

/**
 * Default stop: probe again (a one-off job may have started since the plan), record what's
 * running and how it answers, then stop it. A rerun after a partial stop keeps the first record.
 */
export async function stopDocker(ctx: ServerContext, d: AppControl, save: () => Promise<void>): Promise<void> {
  if (!d.docker?.stoppedAt) {
    const domains = d.docker?.domains ?? verifyDomains(ctx.config);
    const { assessment, curl } = await probeDocker(ctx, domains);
    if (assessment.blockers.length > 0) throw dockerBlockedError(assessment.blockers);
    for (const w of assessment.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
    const app = dockerAppState(assessment.containers, domains, curl);
    app.baseline = await ctx.log.span('docker baseline', () => readDockerStatus(ctx, app, `${BASELINE_LOG_MINUTES}m`));
    const answered = Object.entries(app.baseline.http).map(([dom, code]) => `${dom} ${code}`);
    console.log(chalk.gray(`  Recorded ${app.containers.length} running containers${answered.length > 0 ? `; HTTPS: ${answered.join(', ')}` : ''}`));
    app.stoppedAt = new Date().toISOString();
    d.docker = app;
    await save();
  }
  await runRootScript(ctx, 'docker stop', dockerStopScript(d.docker));
}

/**
 * Default verify: wait until every recorded container runs (and is healthy, if it has a
 * healthcheck) and each domain that answered below 500 before does so again; then watch for
 * restarts for a while. Error-looking log lines are reported, not failed on.
 */
export async function verifyDocker(ctx: ServerContext, app: DockerAppState): Promise<void> {
  const baseline = app.baseline;
  if (!baseline) {
    console.log(chalk.yellow('  No baseline was recorded before the stop; skipping the default verify.'));
    return;
  }
  await ctx.log.span('docker verify', async () => {
    const started = Date.now();
    let last = '';
    let status: DockerStatus;
    for (;;) {
      status = await readDockerStatus(ctx, app);
      const cmp = compareDockerStatus(baseline, status);
      if (cmp.failures.length > 0) await failDockerVerify(ctx, app, status, cmp.failures);
      if (cmp.pending.length === 0) break;
      if (Date.now() - started > DOCKER_VERIFY_TIMEOUT_MS) {
        await failDockerVerify(ctx, app, status, cmp.pending.map((p) => `${p} after ${formatMs(Date.now() - started)}`));
      }
      const msg = cmp.pending.join('; ');
      if (msg !== last) console.log(chalk.gray(`  Waiting: ${msg}`));
      last = msg;
      await new Promise((r) => setTimeout(r, 5_000));
    }
    console.log(chalk.gray(`  Everything is up after ${formatMs(Date.now() - started)}; watching for restarts for ${formatMs(DOCKER_SETTLE_MS)}`));
    await new Promise((r) => setTimeout(r, DOCKER_SETTLE_MS));
    const sinceSec = Math.ceil((Date.now() - started) / 1000) + 5;
    const settled = await readDockerStatus(ctx, app, `${sinceSec}s`);
    const cmp = compareDockerStatus(baseline, settled);
    const failures = [...restartedBetween(status, settled), ...cmp.failures, ...cmp.pending];
    if (failures.length > 0) await failDockerVerify(ctx, app, settled, failures);
    const names = new Map(app.containers.map((c) => [c.id, c.name]));
    const notes = [
      ...cmp.notes,
      ...errorRateNotes(
        { counts: baseline.errorLines ?? {}, minutes: BASELINE_LOG_MINUTES },
        { counts: settled.errorLines ?? {}, minutes: sinceSec / 60 },
        names
      ),
    ];
    ctx.log.event('docker.verify.notes', { notes });
    for (const n of notes) console.log(chalk.yellow(`  Note: ${n}`));
    const healthy = settled.containers.filter((c) => c.hasHealthcheck).length;
    const domains = Object.keys(baseline.http).length;
    console.log(
      chalk.green(
        `  Verified: ${settled.containers.length} containers running` +
          (healthy > 0 ? `, ${healthy} healthy` : '') +
          (domains > 0 ? `, ${domains} domain${domains === 1 ? '' : 's'} checked over HTTPS` : '')
      )
    );
  });
}

/** Save recent logs of the containers the problems name to the run log, print the end, and fail. */
export async function failDockerVerify(ctx: ServerContext, app: DockerAppState, status: DockerStatus, problems: string[]): Promise<never> {
  const byId = new Map(status.containers.map((c) => [c.id, c]));
  const named = (c: { name: string }) => problems.some((p) => p.startsWith(`${c.name} `));
  const down = app.containers.filter((c) => {
    const s = byId.get(c.id);
    return named(c) && (!s || s.status !== 'running' || (s.hasHealthcheck && s.health !== 'healthy') || s.oomKilled);
  });
  for (const c of down.slice(0, 5)) {
    try {
      const logs = await sshExec(ctx.host, 'root', `docker logs --tail 40 ${c.id} 2>&1 || true`, ctx.sshOpts);
      ctx.log.attach(`docker logs: ${c.name}`, logs);
      console.log(chalk.gray(`  Last lines from ${c.name}:`));
      for (const line of logs.trimEnd().split('\n').slice(-10)) console.log(chalk.gray(`    ${line}`));
    } catch (err) {
      ctx.log.event('docker.logs.failed', { name: c.name, error: errorMessage(err) });
    }
  }
  throw new Error(`The default verify failed:\n  ${problems.join('\n  ')}`);
}


export async function confirmEnvironment(options: ServerOpsOptions, action: string): Promise<void> {
  if (options.confirm !== undefined) {
    if (options.confirm !== options.environment) {
      throw new Error(`--confirm ${options.confirm} does not match environment ${options.environment}`);
    }
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`Pass --confirm ${options.environment} to ${action} without a terminal.`);
  }
  const { typed } = await inquirer.prompt([
    { type: 'input', name: 'typed', message: `Type the environment name (${options.environment}) to ${action}:` },
  ]);
  if (typeof typed !== 'string' || typed.trim() !== options.environment) {
    throw new Error('Cancelled; nothing was changed.');
  }
}

export async function buildServerContext<O extends ServerOpsOptions>(
  options: O,
  log: MigrationRunLog,
  command: ServerCommand,
  opts: { hostOptional?: boolean } = {}
): Promise<ServerContext<O>> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const project = inferProjectName();
  const workingDir = getDeploymentWorkingDir(options.environment, options.provider);
  const { config } = await findInfrastructureConfig({ projectRoot: workspaceRoot, environment: options.environment });
  assertNotAttached(config, command);
  const migrate = extractLifecycleMigrateFromConfig(config);
  const { envVars } = await loadUserDataEnvVars(project, options.environment, options.provider, workspaceRoot);
  const userDataSpec = extractUserDataSpecFromConfig(config);
  const workdirSetting = migrate.workdir ?? extractLifecycleUpdateFromConfig(config)?.workdir;
  const workdir = workdirSetting
    ? resolveUpdateWorkdir({ workdir: workdirSetting, envVars, userDataOptions: userDataSpec?.options })
    : undefined;
  const identity = resolveIdentity(options.identity);
  if (identity && !(await fs.pathExists(identity))) {
    throw new Error(`SSH identity file not found: ${identity}`);
  }
  // Snapshots and archives outlive the server, so some modes run without one.
  const host = await resolvePublicIp(workingDir).catch((err) => {
    if (opts.hostOptional) return '';
    throw err;
  });
  log.event('context', {
    workingDir,
    host,
    workdir,
    identity: identity ?? null,
    migrate: { ...migrate, stop: migrate.stop.length, start: migrate.start.length, verify: migrate.verify.length },
  });
  return {
    options,
    command,
    project,
    workspaceRoot,
    workingDir,
    config,
    migrate,
    host,
    identity,
    sshOpts: { identity, batchMode: true, connectTimeout: 15 },
    envVars,
    secretSources: (extractUserDataFilesFromConfig(config) ?? []).map((f) => f.source),
    workdir,
    log,
  };
}


/**
 * Snapshot the instance through the provider API and wait until it's available. `existing` is an
 * id a previous run started; `save` records the id as soon as it's known, so a resume waits for
 * the same snapshot instead of starting another. Returns the final id (DigitalOcean's is only
 * known once its action completes).
 */
export async function takeSnapshot(
  ctx: ServerContext,
  instanceId: string,
  name: string,
  existing: string | undefined,
  save: (id: string) => Promise<void>
): Promise<string> {
  const client = snapshotClientFor(ctx.options.provider, loggingFetch(ctx));
  let id = existing;
  if (!id) {
    id = await ctx.log.span('snapshot create', () => client.create(instanceId, name));
    await save(id);
    console.log(chalk.gray(`  Snapshot ${id} started`));
  }
  const snapshotId = id;
  await ctx.log.span('snapshot wait', () =>
    waitForSnapshot(client, snapshotId, {
      ...(ctx.options.snapshotTimeout !== undefined ? { timeoutMs: ctx.options.snapshotTimeout * 60_000 } : {}),
      onWait: (ms) => console.log(chalk.gray(`  Waiting for snapshot ${snapshotId} (${formatMs(ms)})`)),
    })
  );
  let finalId = snapshotId;
  if (ctx.options.provider === 'digitalocean') {
    const token = process.env['TF_VAR_digitalocean_token'] ?? process.env['DIGITALOCEAN_TOKEN'] ?? '';
    finalId = await digitalOceanSnapshotClient(token, loggingFetch(ctx)).resolveId(snapshotId);
    await save(finalId);
  }
  await recordSnapshot(ledgerOwner(ctx), { remoteId: finalId, region: null, sizeGb: null }, 'created');
  console.log(chalk.green(`  Snapshot ${finalId} is available`));
  return finalId;
}
