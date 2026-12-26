import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import type { EnvironmentType, Provider } from '../types/index';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import { getInfrastructureWorkspaceRoot, inferProjectName } from '../utils/paths';
import { findInfrastructureConfig } from '../utils/config-loader';
import { parseVarArgs } from '../utils/config-template';
import { loadUserDataEnvVars } from '../utils/user-data-substitution';
import {
  extractUserDataSpecFromConfig,
  resolveGithubCloneAppDir,
} from '../utils/user-data-assembler';
import {
  extractUserDataFilesFromConfig,
  resolveUserDataFilesForSync,
  type ResolvedSyncFile,
} from '../utils/user-data-files';
import { buildUserCandidates, resolveIdentity, pickSshUser } from '../utils/ssh-target';
import { pushFileOverSsh, type SshRemoteOptions } from '../utils/ssh-remote';
import {
  extractAttachToFromConfig,
  findHostWorkspace,
  resolveTargetHost,
  withHostSudoUsername,
} from '../utils/attach';
import {
  findSyncConflicts,
  openHostSession,
  type HostProjectEntry,
} from '../utils/host-registry';
import { logger } from '../utils/logger';
import { readGateState, stageBootFiles } from '../utils/boot-files';

export async function runSyncFiles(options: {
  environment: EnvironmentType;
  provider: Provider;
  user?: string | undefined;
  identity?: string | undefined;
  dryRun?: boolean | undefined;
  /** Per-run `vars` values from `--var name=value`. */
  vars?: Record<string, string> | undefined;
  /** `--host`: skip looking the server up in Terraform output. */
  host?: string | undefined;
  /** `--break-lock`: remove a leftover update lock first. */
  breakLock?: boolean | undefined;
  /**
   * Set when `boundary-cli update` runs this as a step: it already holds the server lock and has
   * read the registry, so the connection is reused and no lock is taken.
   */
  session?: { host: string; user: string; others: HostProjectEntry[] } | undefined;
}): Promise<void> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const project = inferProjectName();

  console.log(chalk.blue.bold('Sync local files to VPS'));
  console.log(chalk.gray(`  Project: ${project}`));
  console.log(chalk.gray(`  Environment: ${options.environment}`));
  console.log(chalk.gray(`  Provider: ${options.provider}`));
  console.log(chalk.gray(`  Workspace: ${workspaceRoot}`));

  const { config } = await findInfrastructureConfig({
    projectRoot: workspaceRoot,
    environment: options.environment,
    varOverrides: options.vars,
  });

  const files = extractUserDataFilesFromConfig(config);
  if (!files || files.length === 0) {
    throw new Error(
      'No initialization.files found in infra config. Add files[] under infrastructure.initialization.'
    );
  }

  const attach = extractAttachToFromConfig(config);
  const hostWorkspace = attach ? findHostWorkspace(attach, workspaceRoot) : undefined;
  let { envVars } = await loadUserDataEnvVars(
    project,
    options.environment,
    options.provider,
    workspaceRoot
  );
  if (attach) {
    console.log(chalk.gray(`  Attached to: ${attach.project}`));
    envVars = await withHostSudoUsername({
      envVars,
      hostWorkspace,
      hostProject: attach.project,
      environment: options.environment,
      provider: options.provider,
    });
  }

  const userDataSpec = extractUserDataSpecFromConfig(config);
  const githubClonePath = userDataSpec
    ? resolveGithubCloneAppDir(userDataSpec.options)
    : undefined;

  const resolved: ResolvedSyncFile[] = await resolveUserDataFilesForSync({
    files,
    workspaceRoot,
    envVars,
    githubClonePath,
  });

  if (resolved.length === 0) {
    throw new Error('initialization.files is empty after parsing.');
  }

  console.log(chalk.blue(`\n  Resolved ${resolved.length} file(s):`));
  for (const f of resolved) {
    console.log(chalk.gray(`    ${f.sourcePath}`));
    console.log(chalk.gray(`      → ${f.destination} (${f.size} bytes, mode ${f.mode})`));
  }

  if (options.dryRun) {
    console.log(chalk.yellow('\nDry run — no files transferred'));
    return;
  }

  const destinations = resolved.map((f) => f.destination);

  if (options.session) {
    assertNoSyncConflicts(destinations, options.session.others);
    const { host, user } = options.session;
    await pushOrStage(resolved, host, user, sshOptsFor(resolveIdentity(options.identity)));
    console.log(chalk.green(`\n✅ Synced ${resolved.length} file(s) to ${options.session.host}`));
    return;
  }

  const target = await resolveTargetHost({
    environment: options.environment,
    provider: options.provider,
    attach,
    hostWorkspace,
    hostOverride: options.host,
  });
  const publicIp = target.host;
  console.log(chalk.blue(`\n  Target IP: ${publicIp}`) + chalk.gray(` (${target.source})`));

  const identity = resolveIdentity(options.identity);
  if (identity) {
    if (!(await fs.pathExists(identity))) {
      throw new Error(`SSH identity file not found: ${identity}`);
    }
    console.log(chalk.gray(`  Identity: ${identity}`));
  }

  const sshOpts = sshOptsFor(identity);

  const candidates = buildUserCandidates(options.user, envVars);
  console.log(chalk.blue(`  Probing SSH users: ${candidates.join(', ')}`));
  const sshUser = await pickSshUser(publicIp, candidates, sshOpts);
  console.log(chalk.green(`  Connected as ${sshUser}`));

  const session = await openHostSession({
    host: publicIp,
    user: sshUser,
    sshOpts,
    project,
    environment: options.environment,
    required: Boolean(attach),
    breakLock: options.breakLock,
    warn: (message) => console.log(chalk.yellow(`  Warning: ${message}`)),
  });
  try {
    assertNoSyncConflicts(destinations, session.others);
    await pushOrStage(resolved, publicIp, sshUser, sshOpts);
  } finally {
    await session.release();
  }

  console.log(chalk.green(`\n✅ Synced ${resolved.length} file(s) to ${publicIp}`));
  logger.info('sync-files completed', {
    project,
    environment: options.environment,
    provider: options.provider,
    host: publicIp,
    fileCount: resolved.length,
  });
}

function sshOptsFor(identity: string | undefined): SshRemoteOptions {
  return { identity, batchMode: true, connectTimeout: 15 };
}

function assertNoSyncConflicts(destinations: string[], others: HostProjectEntry[]): void {
  const conflicts = findSyncConflicts(destinations, others);
  if (conflicts.length > 0) {
    throw new Error(`Refusing to sync into another project's workdir:\n  ${conflicts.join('\n  ')}`);
  }
}

/**
 * A server whose first boot is waiting at the files gate (a deploy that stopped before pushing)
 * gets the files staged for the gate to install, which lets the boot continue. Any other server
 * gets them written in place.
 */
async function pushOrStage(
  files: ResolvedSyncFile[],
  host: string,
  user: string,
  sshOpts: SshRemoteOptions
): Promise<void> {
  let waiting = false;
  try {
    waiting = (await readGateState(host, user, sshOpts)) === 'waiting';
  } catch {
    // Not a gated boot, or the check failed; the push reports real SSH problems.
  }
  if (!waiting) {
    await pushFiles(files, host, user, sshOpts);
    return;
  }
  console.log(chalk.blue("  The server's first boot is waiting for these files; staging them for it"));
  await stageBootFiles({
    files,
    host,
    user,
    opts: sshOpts,
    log: (message) => console.log(chalk.blue(`  ${message}`)),
  });
}

async function pushFiles(
  files: ResolvedSyncFile[],
  host: string,
  user: string,
  sshOpts: SshRemoteOptions
): Promise<void> {
  for (const f of files) {
    console.log(chalk.blue(`  Uploading → ${f.destination} (${f.size} bytes)`));
    await pushFileOverSsh({
      localPath: f.sourcePath,
      host,
      user,
      remotePath: f.destination,
      mode: f.mode,
      owner: f.owner,
      opts: sshOpts,
    });
  }
}

/** Commander accumulator for repeatable `--var name=value`. */
export function collectVarArg(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function syncFilesCommand(program: Command) {
  const providerList = formatProviderHelpList();

  program
    .command('sync-files')
    .description(
      'Push initialization.files from the local workspace to a running VPS over SSH/SCP'
    )
    .argument('<environment>', 'Target environment (dev, staging, production)')
    .argument('[provider]', `Cloud provider (${providerList})`, 'vultr')
    .option('-u, --user <name>', 'SSH username (default: sudo_username, then root, ubuntu)')
    .option(
      '-i, --identity <path>',
      'SSH private key path (or set BOUNDARY_SSH_IDENTITY)'
    )
    .option('--dry-run', 'Resolve and print mappings without uploading')
    .option('--host <address>', 'Server address; skips the Terraform output lookup')
    .option('--break-lock', "Remove a leftover update lock on the server before taking it")
    .option(
      '--var <name=value>',
      'Override a vars value for this run (repeatable; the name must be defined in vars)',
      collectVarArg
    )
    .action(async (environment: string, providerArg: string, opts) => {
      try {
        const provider = resolveRunnableProvider(providerArg);
        await runSyncFiles({
          vars: parseVarArgs(opts.var),
          environment: environment as EnvironmentType,
          provider,
          user: opts.user,
          identity: opts.identity,
          dryRun: Boolean(opts.dryRun),
          host: opts.host,
          breakLock: Boolean(opts.breakLock),
        });
      } catch (error) {
        console.error(
          chalk.red('❌ sync-files failed:'),
          error instanceof Error ? error.message : String(error)
        );
        logger.error('sync-files failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      }
    });
}
