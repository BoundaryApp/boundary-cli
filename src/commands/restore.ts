import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import { inferProjectName, getBoundaryLogsDir, getBoundaryDbPath } from '../utils/paths';
import { resolveShippedSha, shaInputsFromConfig, type ResolvedSha } from '../utils/deploy-sha';
import { startDeployRecord, type DeployRecorder } from '../utils/deploy-recorder';
import { extractLifecycleArchiveFromConfig } from '../utils/lifecycle-update';
import {
  listMigrations,
  createMigration,
  saveMigration,
  archivedFrom,
  hostArchivedFrom,
  listEnvironmentMigrations,
  ACTIVE_MIGRATION_STATUSES,
  type MigrationRecord,
  type RunDetails,
} from '../db/migration-records';
import { probeSsh, sshExec, sshSpawnWithInput } from '../utils/ssh-remote';
import { resolvePublicIp } from '../utils/ssh-target';
import { sourceDeployCredentials } from '../utils/deploy-credentials';
import { DeployManager } from './deploy';
import { logger } from '../utils/logger';
import { MigrationRunLog, secretValues, formatMs, errorMessage } from '../utils/migration-log';
import {
  sshHint,
  takeServerLock,
  stopApp,
  startApp,
  confirmEnvironment,
  buildServerContext,
  type ServerContext,
  type ServerOpsOptions,
  type AppControl,
} from '../utils/server-ops';
import {
  checkRestore,
  cloudInitProblem,
  restoreStopProblem,
  parseSha256Sums,
  restoreEntryScript,
  imageScript,
  parseImageReport,
  imageReportProblems,
  type ArchiveEntry,
  type ArchiveManifest,
  type Compression,
  interruptedMessage,
  lockOnResume,
} from '../utils/archive-format';
import { verifyStream, type LocalArchiveStore } from '../utils/archive-store';
import { resolveStore, configHash, userDataHash } from './archive';
import { generateId } from '../utils/id';
import { RunEvents, throttle } from '../utils/run-events';
import { installRunSignals, handleInterrupt, forwardFor, isInterrupting } from '../utils/run-signals';
import { handOverToInterrupt } from '../utils/interrupt-state';
import { runPhaseList, outcomeFromError, endRun, endRunWithoutLog, COMPLETED, EXIT, RunRefusal, type RunOutcome } from '../utils/phase-runner';
import { restorePlanDocument, refusedRestorePlan } from '../utils/archive-plan-json';
import { emitJson } from '../utils/json-output';

export interface RestoreOptions extends ServerOpsOptions {
  archive?: string | undefined;
  /** `<project>/<environment>` whose archive to restore; needs `archive`. */
  from?: string | undefined;
  resume?: boolean | undefined;
  /** Check the archive and print the plan without changing anything. */
  dryRun?: boolean | undefined;
  /** Print run events (or, with dryRun, the plan) as JSON on stdout. */
  json?: boolean | undefined;
}

export type RestorePhase = 'deploy' | 'wait' | 'stop' | 'extract' | 'start' | 'record';

export interface RestoreDetails extends AppControl, RunDetails {
  phases: RestorePhase[];
  restoreId: string;
  archiveId: string;
  storePath: string;
  compression: Compression;
  entries: ArchiveEntry[];
  /** Indexes of entries already extracted on the new server. */
  restoredIndexes: number[];
  /** The archive's image digests; `wait` pulls these images before anything is stopped or extracted. */
  imageDigests?: Record<string, string>;
  host?: string;
  inProgressPhase?: RestorePhase;
  /** Where the archive is in the store, when it isn't this environment's own. */
  sourceProject?: string;
  sourceEnvironment?: string;
  /** The commit resolved when the deploy phase was still to run: what the new server cloned. */
  deployCommit?: Omit<ResolvedSha, 'warnings'>;
}

/** Data first, so extras such as an .env land last, as they would on a fresh install. */
function extractionOrder(entries: ArchiveEntry[]): ArchiveEntry[] {
  return [...entries.filter((e) => e.role === 'data'), ...entries.filter((e) => e.role === 'extra')];
}

/**
 * Which archive to restore. `--from` names another project or environment and needs
 * `--archive`. Otherwise the environment's own archive: the one it is archived as on this
 * provider, or a host archive of the environment made under any provider.
 */
export function restoreSource(
  opts: { from?: string | undefined; archive?: string | undefined },
  key: { project: string; environment: string; provider: string },
  records: MigrationRecord[],
  envRecords: MigrationRecord[]
): { project: string; environment: string; archiveId: string; crossEnvironment: boolean } {
  if (opts.from) {
    const m = /^([^/\s]+)\/([^/\s]+)$/.exec(opts.from);
    if (!m) throw new RunRefusal(`--from takes project/environment, for example tidepool/api; got ${opts.from}.`);
    if (!opts.archive) throw new RunRefusal('--from needs --archive <id> to name the archive; `boundary-cli archive <environment> --list` in that workspace lists them.');
    return { project: m[1]!, environment: m[2]!, archiveId: opts.archive, crossEnvironment: m[1] !== key.project || m[2] !== key.environment };
  }
  const archived = archivedFrom(records) ?? hostArchivedFrom(envRecords);
  if (!archived) {
    throw new RunRefusal(
      `${key.environment} on ${key.provider} isn't archived, so there is nothing to restore it from. ` +
        'To restore another environment\'s archive, pass --from <project>/<environment> --archive <id>.'
    );
  }
  return { project: key.project, environment: key.environment, archiveId: opts.archive ?? archived.archiveId, crossEnvironment: false };
}

/** Images `wait` pulls: those with a registry digest, never ones built on the archived server. */
export function pullList(manifest: ArchiveManifest): Record<string, string> {
  const local = new Set(manifest.localImages);
  return Object.fromEntries(Object.entries(manifest.imageDigests ?? {}).filter(([img]) => !local.has(img)));
}

interface RestorePreflight {
  manifest: ArchiveManifest | null;
  warnings: string[];
  refusals: string[];
  streamCheck: Array<{ stream: string; ok: boolean; problems: string[] }>;
  source?: ReturnType<typeof restoreSource>;
}

/**
 * Read the archive's manifest, check it against the current config, and check every stream.
 * Collects every reason to refuse rather than stopping at the first.
 */
async function preflight(
  ctx: ServerContext<RestoreOptions>,
  store: LocalArchiveStore,
  records: MigrationRecord[],
  envRecords: MigrationRecord[]
): Promise<RestorePreflight> {
  const { options, project } = ctx;
  const result: RestorePreflight = { manifest: null, warnings: [], refusals: [], streamCheck: [] };
  const hasStop = ctx.migrate.stop.length > 0;
  if (hasStop !== ctx.migrate.start.length > 0) {
    result.refusals.push('lifecycle.migrate needs both stop and start steps, or neither to use the Docker defaults.');
  }
  let source: ReturnType<typeof restoreSource>;
  try {
    source = restoreSource(options, { project, environment: options.environment, provider: options.provider }, records, envRecords);
  } catch (err) {
    result.refusals.push(errorMessage(err));
    return result;
  }
  result.source = source;
  if (!archivedFrom(records) && ctx.host) {
    result.refusals.push(`${options.environment} on ${options.provider} already has a server (${ctx.host}); restore deploys a new one. Destroy it first or restore into another environment.`);
  }
  const id = source.archiveId;
  const manifest = await store.readManifest(source.project, source.environment, id).catch(() => null);
  if (!manifest) {
    result.refusals.push(`No archive ${id} for ${source.project} ${source.environment} in ${store.root}`);
    return result;
  }
  result.manifest = manifest;
  const archive = extractLifecycleArchiveFromConfig(ctx.config);
  const check = checkRestore(manifest, {
    provider: options.provider,
    configSha256: configHash(ctx.config),
    userDataSha256: await userDataHash(ctx.workingDir),
    dataPaths: ctx.migrate.data_paths,
    extraPaths: archive.extra_paths,
    appSteps: ctx.migrate.stop.length > 0 ? 'config' : 'docker',
  });
  result.refusals.push(...check.errors);
  result.warnings.push(...check.warnings);

  const sums = parseSha256Sums(await store.readFile(source.project, source.environment, id, 'SHA256SUMS').catch(() => ''));
  for (const e of manifest.entries) {
    const problems: string[] = [];
    if (sums.get(e.stream) !== e.sha256) problems.push(`${e.stream}: SHA256SUMS and the manifest disagree`);
    problems.push(
      ...(await ctx.log.span(`verify ${e.stream}`, () => verifyStream(store, source.project, source.environment, id, e, manifest.compression)))
    );
    result.streamCheck.push({ stream: e.stream, ok: problems.length === 0, problems });
  }
  const bad = result.streamCheck.flatMap((c) => c.problems);
  if (bad.length > 0) result.refusals.push(`Archive ${id} doesn't check out:\n  ${bad.join('\n  ')}`);
  else console.log(chalk.green(`  Archive ${id}: all ${manifest.entries.length} streams check out`));
  return result;
}

/** Wait for SSH as root, then for cloud-init to finish, on the new server. */
async function waitForServer(ctx: ServerContext<RestoreOptions>, timeoutMs = 15 * 60_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await probeSsh(ctx.host, 'root', { ...ctx.sshOpts, connectTimeout: 10 });
      break;
    } catch (err) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`The new server didn't answer SSH as root within ${formatMs(timeoutMs)}: ${errorMessage(err)}`);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  const status = await ctx.log.span('cloud-init wait', () =>
    sshExec(
      ctx.host,
      'root',
      'if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait 2>&1 || true; else echo no-cloud-init; fi',
      ctx.sshOpts
    )
  );
  ctx.log.event('cloud-init', { status: status.trim() });
  const problem = cloudInitProblem(status);
  if (problem) throw new Error(problem);
  console.log(chalk.green(`  Server is up and cloud-init finished (${formatMs(Date.now() - started)})`));
}

/**
 * Pull the images the archived server was running, so an image that can no longer be pulled
 * stops the restore before the app is stopped and the data extracted.
 */
async function pullImages(ctx: ServerContext<RestoreOptions>, recorded: Record<string, string>, events: RunEvents): Promise<void> {
  const images = Object.keys(recorded);
  if (images.length === 0) return;
  const script = imageScript(images, 'pull');
  ctx.log.attach('script: pull images', script);
  const out = await ctx.log.span('pull images', () => sshExec(ctx.host, 'root', script, ctx.sshOpts));
  const report = parseImageReport(out);
  ctx.log.event('images', { results: report.results });
  const { errors, warnings } = imageReportProblems(report, recorded, 'pull');
  for (const w of warnings) {
    console.log(chalk.yellow(`  Warning: ${w}`));
    events.emit({ type: 'warning', message: w });
  }
  if (errors.length > 0) {
    throw new Error(
      `${errors.join('\n')}\nMake each image available under the same name, for example by pushing it to a registry the server can reach, or by pulling a copy from another registry and \`docker tag\`-ing it on the server. Then run --resume.`
    );
  }
  const pulled = report.results.filter((r) => r.status === 'ok').length;
  if (report.docker) console.log(chalk.green(`  Pulled ${pulled} of ${images.length} images`));
}

/**
 * Once the new server is up: warn when its architecture differs from the archived server's, or
 * when owners in the streams have no user or group of that number on it.
 */
async function checkNewServer(
  ctx: ServerContext<RestoreOptions>,
  store: LocalArchiveStore,
  d: RestoreDetails,
  srcProject: string,
  srcEnv: string,
  events: RunEvents
): Promise<void> {
  const manifest = await store.readManifest(srcProject, srcEnv, d.archiveId);
  if (!manifest.host && Object.keys(manifest.owners.users).length === 0) return;
  const out = await sshExec(ctx.host, 'root', "uname -m; echo @@; cut -d: -f3 /etc/passwd; echo @@; cut -d: -f3 /etc/group", ctx.sshOpts);
  const [arch = '', uids = '', gids = ''] = out.split('@@');
  const ids = (t: string) => new Set(t.split('\n').map((x) => x.trim()).filter(Boolean));
  const { warnings } = checkRestore(manifest, {
    provider: ctx.options.provider,
    configSha256: '',
    userDataSha256: null,
    dataPaths: manifest.entries.map((e) => e.source),
    extraPaths: [],
    arch: arch.trim() || null,
    serverOwners: { uids: ids(uids), gids: ids(gids) },
    appSteps: 'config',
  });
  for (const w of warnings.filter((x) => /archived server was|come back with that/.test(x))) {
    console.log(chalk.yellow(`  Warning: ${w}`));
    events.emit({ type: 'warning', message: w });
  }
}

async function runPhase(
  ctx: ServerContext<RestoreOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  phase: RestorePhase,
  events: RunEvents
): Promise<void> {
  const d = record.details as unknown as RestoreDetails;
  const save = () => saveMigration(record);
  const env = ctx.options.environment;
  const srcProject = d.sourceProject ?? ctx.project;
  const srcEnv = d.sourceEnvironment ?? env;
  switch (phase) {
    case 'deploy':
      await new DeployManager().deploy({
        project: ctx.project,
        provider: ctx.options.provider,
        environment: env,
        workingDir: ctx.workingDir,
        force: true,
        // The restore writes its own record.
        recordDeploy: false,
      });
      ctx.host = await resolvePublicIp(ctx.workingDir);
      delete ctx.appUser;
      d.host = ctx.host;
      await save();
      console.log(chalk.gray(`  New server: ${ctx.host}`));
      return;
    case 'wait':
      await waitForServer(ctx);
      await checkNewServer(ctx, store, d, srcProject, srcEnv, events);
      return pullImages(ctx, d.imageDigests ?? {}, events);
    case 'stop':
      // With the Docker defaults, stop records the containers user_data started on the new server.
      await takeServerLock(ctx, ctx.options.breakLock);
      await stopApp(ctx, d, save);
      {
        const problem = restoreStopProblem({ appSteps: d.appSteps, containers: d.docker?.containers.length ?? 0 });
        if (problem) throw new Error(problem);
      }
      return;
    case 'extract':
      for (const e of extractionOrder(d.entries)) {
        if (d.restoredIndexes.includes(e.index)) {
          console.log(chalk.gray(`  ${e.source}: restored earlier`));
          continue;
        }
        const script = restoreEntryScript({ entry: e, restoreId: d.restoreId, compression: d.compression });
        const totalBytes = (await fs.stat(path.join(store.dir(srcProject, srcEnv, d.archiveId), e.stream))).size;
        const progress = throttle((bytes: number) => events.emit({ type: 'progress', phase: 'extract', path: e.source, bytes, totalBytes }), 2000);
        ctx.log.attach(`script: restore ${e.source}`, script);
        await ctx.log
          .span(`extract ${e.source}`, () =>
            sshSpawnWithInput(ctx.host, 'root', script, store.openStream(srcProject, srcEnv, d.archiveId, e.stream, progress), ctx.sshOpts)
          )
          .catch((err) => {
            throw new Error(`Restoring ${e.source} failed: ${errorMessage(err)}${sshHint(err)}`);
          });
        progress.flush();
        d.restoredIndexes.push(e.index);
        await save();
        console.log(chalk.gray(`  ${e.source}: restored`));
      }
      return;
    case 'start':
      return startApp(ctx, d, save);
    case 'record':
      return;
  }
}

async function runPhases(
  ctx: ServerContext<RestoreOptions>,
  store: LocalArchiveStore,
  record: MigrationRecord,
  events: RunEvents,
  mode: 'run' | 'resume'
): Promise<RunOutcome> {
  const d = record.details as unknown as RestoreDetails;
  if (!ctx.host && d.host) ctx.host = d.host;
  const outcome = await runPhaseList({
    record,
    phases: d.phases,
    events,
    mode,
    logDir: ctx.log.dir,
    ids: { archiveId: d.archiveId, restoreId: d.restoreId },
    run: (phase) => runPhase(ctx, store, record, phase, events),
    span: (phase, fn) => ctx.log.span(phase, fn),
    save: () => saveMigration(record),
    resumeCommand: `boundary-cli restore ${ctx.options.environment} ${ctx.options.provider} --resume`,
  });
  if (outcome.status !== 'completed') return outcome;
  console.log(chalk.green.bold(`\n✅ Restored ${ctx.options.environment} from ${d.archiveId} on ${ctx.host}`));
  const aside = d.entries.filter((e) => !e.dockerVolume).map((e) => `${e.serverPath}.pre-restore-${d.restoreId}`);
  if (aside.length > 0 || d.entries.some((e) => e.dockerVolume)) {
    console.log(chalk.gray('  What the new server had at these paths before the restore was moved aside, where it existed:'));
    for (const a of aside) console.log(chalk.gray(`    ${a}`));
    for (const e of d.entries.filter((x) => x.dockerVolume)) {
      console.log(chalk.gray(`    <volume ${e.dockerVolume!.name} mountpoint>.pre-restore-${d.restoreId}`));
    }
  }
  console.log(chalk.gray(`  The archive stays in ${path.join(d.storePath, d.sourceProject ?? ctx.project, d.sourceEnvironment ?? ctx.options.environment, d.archiveId)}.`));
  return outcome;
}

/**
 * Starts this run's restore record in boundary.db. The commit is the github-clone branch head,
 * resolved while the deploy phase is still to run and kept in the restore record, so a resume
 * past `deploy` records the commit the new server cloned rather than today's head. Never throws:
 * a git problem records no commit, and a write problem only warns.
 */
async function startRestoreRecord(ctx: ServerContext<RestoreOptions>, record: MigrationRecord): Promise<DeployRecorder> {
  const d = record.details as unknown as RestoreDetails;
  let resolved: ResolvedSha;
  if (record.completedPhases.includes('deploy')) {
    // A record from before deploy records has no kept commit; no SHA beats a guessed one.
    resolved = d.deployCommit
      ? { ...d.deployCommit, warnings: [] }
      : { sha: null, ref: null, shaSource: null, onRemote: null, repo: null, warnings: [] };
  } else {
    try {
      resolved = await resolveShippedSha(shaInputsFromConfig(ctx.config, 'restore'), ctx.workspaceRoot);
    } catch (err) {
      resolved = { sha: null, ref: null, shaSource: null, onRemote: null, repo: null, warnings: [] };
      resolved.warnings.push(`could not resolve the deployed commit: ${errorMessage(err)}`);
    }
    const { warnings: _warnings, ...commit } = resolved;
    d.deployCommit = commit;
    await saveMigration(record);
  }
  for (const w of resolved.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
  return startDeployRecord({
    dbPath: getBoundaryDbPath(),
    project: ctx.project,
    environment: ctx.options.environment,
    provider: ctx.options.provider,
    command: 'restore',
    resolved,
  });
}

export async function runRestore(options: RestoreOptions): Promise<RunOutcome> {
  if (options.resume && options.dryRun) throw new Error('Use only one of --resume and --dry-run.');
  const mode = options.resume ? 'resume' : options.dryRun ? 'dry-run' : 'run';
  const project = inferProjectName();
  const key = { project, environment: options.environment, provider: options.provider };
  console.log(chalk.blue.bold(`boundary-cli restore: ${project} ${options.environment} on ${options.provider}`));
  sourceDeployCredentials(project, options.environment, options.provider);

  const log = MigrationRunLog.create(getBoundaryLogsDir(), `${options.environment}-${options.provider}-restore-${mode}`, secretValues(process.env));
  console.log(chalk.gray(`  Run log: ${log.dir}`));
  const { confirm: _confirm, ...loggedOptions } = options;
  log.event('start', { project, mode, options: loggedOptions });
  // A dry run's stdout holds only its plan document.
  const events = new RunEvents(log, 'restore', { stdout: !options.dryRun });
  let current: ServerContext<RestoreOptions> | undefined;
  let entered = false;
  let planPrinted = false;
  let outcome: RunOutcome = COMPLETED;
  let running: MigrationRecord | undefined;
  // The run a --resume found, which is still there to resume if this one is refused.
  let resumeTarget: MigrationRecord | undefined;
  // Every invocation that enters the run gets its own deploy record.
  let deployRecord: DeployRecorder | undefined;
  const removeSignals = installRunSignals({
    onInterrupt: async (signal) => {
      log.event('interrupted', { signal });
      deployRecord?.finish('interrupted');
      console.error(chalk.yellow(`\n${interruptedMessage('restore', options.environment, options.provider, mode).join('\n')}`));
      const interrupted = await handleInterrupt({
        signal,
        record: running,
        save: saveMigration,
        release: () => current?.hostSession?.release() ?? Promise.resolve(),
        events,
        logDir: log.dir,
        forward: forwardFor(signal),
        timeoutMs: 60_000,
      });
      if (options.dryRun && options.json && !planPrinted) {
        emitJson(refusedRestorePlan(key, `Interrupted by ${signal} before the plan was complete`), { pretty: true });
      }
      log.event('finish', { result: 'interrupted', appDownMs: log.downtimeMs() });
      process.exit(interrupted.exitCode);
    },
  });
  try {
    const records = await listMigrations(key);
    const ctx = await buildServerContext(options, log, 'restore', { hostOptional: true });
    log.addSecrets(secretValues(ctx.envVars));
    current = ctx;
    const store = resolveStore(ctx.workspaceRoot, ctx.config);
    const active = records.find((r) => ACTIVE_MIGRATION_STATUSES.has(r.status));

    if (options.resume) {
      if (!active || active.kind !== 'restore') throw new Error('No running or failed restore to resume.');
      resumeTarget = active;
      // Taken before the run is marked running, so a lock that can't be taken refuses the resume.
      if (lockOnResume('restore', active.completedPhases)) {
        const host = (active.details as { host?: string }).host;
        if (!ctx.host && host) ctx.host = host;
        await takeServerLock(ctx, options.breakLock);
      }
      active.status = 'running';
      entered = true;
      running = active;
      await saveMigration(active);
      deployRecord = await startRestoreRecord(ctx, active);
      outcome = await runPhases(ctx, store, active, events, 'resume');
      return outcome;
    }
    if (active) {
      const cmd = active.kind === 'archive' || active.kind === 'restore' ? active.kind : 'migrate';
      throw new Error(`A ${active.kind} run (${active.id}) is ${active.status}. Finish it with \`boundary-cli ${cmd} ${options.environment} ${options.provider} --resume\` first.`);
    }

    const checked = await preflight(ctx, store, records, await listEnvironmentMigrations(project, options.environment));
    const phases: RestorePhase[] = ['deploy', 'wait', 'stop', 'extract', 'start', 'record'];
    if (options.dryRun && options.json) {
      emitJson(
        restorePlanDocument({ ...key, manifest: checked.manifest, phases, streamCheck: checked.streamCheck, warnings: checked.warnings, refusals: checked.refusals }),
        { pretty: true }
      );
      planPrinted = true;
    }
    if (checked.refusals.length > 0 || !checked.manifest) {
      for (const w of checked.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
      for (const r of checked.refusals) console.log(chalk.red(`  Refused: ${r}`));
      throw new RunRefusal(checked.refusals.join('\n'));
    }
    const { manifest, warnings } = { manifest: checked.manifest, warnings: checked.warnings };
    const hasStop = ctx.migrate.stop.length > 0;
    const details: RestoreDetails = {
      phases,
      restoreId: generateId().slice(0, 8),
      archiveId: manifest.id,
      storePath: store.root,
      compression: manifest.compression,
      entries: manifest.entries,
      restoredIndexes: [],
      imageDigests: pullList(manifest),
      appSteps: hasStop ? 'config' : 'docker',
      ...(checked.source?.crossEnvironment ? { sourceProject: checked.source.project, sourceEnvironment: checked.source.environment } : {}),
    };
    console.log(chalk.blue.bold(`\nRestore ${options.environment} from ${manifest.id}`));
    if (checked.source?.crossEnvironment) console.log(`  From ${checked.source.project}/${checked.source.environment}`);
    if (manifest.origin === 'host') console.log(`  Archived from ${manifest.host?.address ?? 'a server'} that Boundary didn't deploy`);
    if (manifest.localImages.length > 0) console.log(`  Not pulled (built on the archived server): ${manifest.localImages.join(', ')}`);
    console.log(`  Archived ${manifest.createdAt} from ${manifest.provider ?? 'an unknown provider'}${manifest.size ? ` (${manifest.size}` : ''}${manifest.region ? `, ${manifest.region})` : manifest.size ? ')' : ''}`);
    for (const e of extractionOrder(manifest.entries)) console.log(`    ${e.source}`);
    const images = Object.keys(details.imageDigests ?? {});
    if (images.length > 0) console.log(`  Images pulled during wait: ${images.join(', ')}`);
    console.log(`  Phases: ${details.phases.join(', ')}`);
    console.log(chalk.yellow('  deploy creates the DNS records with the server, so the domain can serve the new, empty app until the data is back.'));
    for (const w of warnings) {
      console.log(chalk.yellow(`  Warning: ${w}`));
      events.emit({ type: 'warning', message: w });
    }
    if (options.dryRun) {
      console.log(chalk.yellow('\nDry run: nothing was changed.'));
      return outcome;
    }
    await confirmEnvironment(options, 'deploy a new server and restore this archive onto it');

    const record = await createMigration({
      ...key,
      kind: 'restore',
      configSha256: configHash(ctx.config),
      details: details as unknown as Record<string, unknown>,
    });
    log.event('restore.created', { id: record.id, archiveId: manifest.id });
    entered = true;
    running = record;
    deployRecord = await startRestoreRecord(ctx, record);
    outcome = await runPhases(ctx, store, record, events, 'run');
    return outcome;
  } catch (err) {
    // The interrupt handler ends the run and the process.
    if (isInterrupting()) await handOverToInterrupt();
    log.event('error', { message: errorMessage(err) });
    outcome = outcomeFromError(err, entered, Boolean(resumeTarget ?? running));
    if (options.dryRun && options.json) {
      // A dry run prints one plan document; refused before planning, it lists only the refusal.
      if (!planPrinted) emitJson(refusedRestorePlan(key, outcome.message), { pretty: true });
    } else {
      endRun(events, outcome, log.dir);
    }
    return outcome;
  } finally {
    removeSignals();
    // A no-op when the interrupt handler already finished it as interrupted.
    deployRecord?.finish(outcome.status === 'completed' ? 'success' : 'failure');
    await current?.hostSession?.release();
    if (outcome.exitCode !== 0) {
      console.error(chalk.red(`❌ restore ${outcome.status === 'refused' ? 'refused' : 'failed'}:`), outcome.message);
      console.error(`  Run log: ${log.dir}`);
      logger.error(`restore ${outcome.status}`, { error: outcome.message });
    }
    log.event('finish', { result: outcome.status, appDownMs: log.downtimeMs() });
  }
}

export function restoreCommand(program: Command) {
  program
    .command('restore')
    .description('Deploy an archived environment again and put its archived data back')
    .argument('<environment>', 'Environment to restore')
    .argument('[provider]', `Cloud provider (${formatProviderHelpList()})`, 'vultr')
    .option('--archive <id>', 'Archive to restore (default: the one the environment was archived as)')
    .option('--from <project/environment>', 'Restore an archive made under another project or environment (with --archive)')
    .option('--dry-run', 'Check the archive and print the plan without changing anything')
    .option('--resume', 'Continue a failed or interrupted restore')
    .option('-u, --user <name>', 'SSH user for stop/start/verify steps (default: sudo_username, then root, ubuntu)')
    .option('-i, --identity <path>', 'SSH private key path (or set BOUNDARY_SSH_IDENTITY)')
    .option('--confirm <environment>', 'Type the environment name here instead of at a prompt')
    .option('--break-lock', 'Remove a leftover server-wide update lock before taking it')
    .option('--json', 'Print run events as JSON lines on stdout; human output goes to stderr')
    .action(async (environment: string, providerArg: string, opts) => {
      try {
        const outcome = await runRestore({
          environment,
          provider: resolveRunnableProvider(providerArg),
          archive: opts.archive,
          from: opts.from,
          resume: Boolean(opts.resume),
          dryRun: Boolean(opts.dryRun),
          user: opts.user,
          identity: opts.identity,
          confirm: opts.confirm,
          breakLock: Boolean(opts.breakLock),
          json: Boolean(opts.json),
        });
        if (outcome.exitCode !== 0) process.exit(outcome.exitCode);
      } catch (error) {
        console.error(chalk.red('❌ restore refused:'), errorMessage(error));
        if (opts.dryRun && opts.json) {
          emitJson(refusedRestorePlan({ project: null, environment, provider: providerArg }, errorMessage(error)), { pretty: true });
          process.exit(EXIT.refused);
        }
        process.exit(endRunWithoutLog('restore', error).exitCode);
      }
    });
}
