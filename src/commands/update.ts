import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import type { EnvironmentType, Provider } from '../types/index';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import {
  getInfrastructureWorkspaceRoot,
  inferProjectName,
  getDeploymentWorkingDir,
  getBoundaryDbPath,
} from '../utils/paths';
import { pendingResize } from '../utils/instance-types';
import { findInfrastructureConfig } from '../utils/config-loader';
import { loadUserDataEnvVars } from '../utils/user-data-substitution';
import { extractUserDataSpecFromConfig } from '../utils/user-data-assembler';
import { extractUserDataFilesFromConfig } from '../utils/user-data-files';
import {
  extractLifecycleUpdateFromConfig,
  resolveUpdateWorkdir,
  resolveUpdateScriptPath,
  buildRemoteTempScriptPath,
  describeUpdateStep,
  buildLocalStepEnv,
  buildRemoteStepEnv,
  formatRemoteEnvExport,
  lastOutputLine,
  type UpdateStep,
} from '../utils/lifecycle-update';
import { runShipImage, describeShipImagePlan } from '../utils/ship-image';
import {
  inferGithubRepo,
  loadGithubToken,
  checkGithubRepoAccess,
  createGithubDeployment,
  postGithubDeploymentStatus,
  GithubDeploymentError,
  type GithubDeploymentConfig,
  type GithubDeploymentState,
} from '../utils/github-deployment';
import { localSpawn } from '../utils/local-exec';
import { resolveShippedSha, shaInputsFromConfig } from '../utils/deploy-sha';
import { startDeployRecord, type DeployRecorder } from '../utils/deploy-recorder';
import { buildUserCandidates, resolveIdentity, pickSshUser } from '../utils/ssh-target';
import {
  extractAttachToFromConfig,
  findHostWorkspace,
  resolveTargetHost,
  withHostSudoUsername,
} from '../utils/attach';
import {
  openHostSession,
  findHostConflicts,
  buildProjectDirEnv,
  type HostSession,
  type HostProjectEntry,
} from '../utils/host-registry';
import {
  pushFileOverSsh,
  sshExec,
  sshSpawn,
  quoteRemotePath,
  buildSshWrapperScript,
  type SshRemoteOptions,
} from '../utils/ssh-remote';
import { runSyncFiles, collectVarArg } from './sync-files';
import { parseVarArgs } from '../utils/config-template';
import { logger } from '../utils/logger';
import { assertNoActiveMigration } from '../db/migration-records';

/**
 * Build env-var prefix so git HTTPS calls in a remote script use a PAT
 * without persisting credentials in `origin` (mirrors github-clone scrubbing).
 * Returns empty string when token/host are missing.
 */
export function buildRemoteGitHttpsAuthEnv(params: {
  token: string;
  httpsHost: string;
}): string {
  const token = params.token.trim();
  const host = params.httpsHost.trim();
  if (!token || !host) {
    return '';
  }
  const key = `url.https://x-access-token:${token}@${host}/.insteadOf`;
  const value = `https://${host}/`;
  return [
    'GIT_CONFIG_COUNT=1',
    `GIT_CONFIG_KEY_0=${quoteRemotePath(key)}`,
    `GIT_CONFIG_VALUE_0=${quoteRemotePath(value)}`,
    'GIT_TERMINAL_PROMPT=0',
  ].join(' ');
}

/** Parse host from an HTTPS git remote URL (credentials optional). */
export function parseHttpsGitHost(originUrl: string): string | undefined {
  const trimmed = originUrl.trim();
  const match = /^https?:\/\/(?:[^/@]+@)?([^/]+)/i.exec(trimmed);
  return match?.[1] || undefined;
}

async function runScriptStep(params: {
  step: Extract<UpdateStep, { script: string }>;
  workspaceRoot: string;
  environment: string;
  workdir: string;
  host: string;
  user: string;
  sshOpts: SshRemoteOptions;
  /** Exported before the script runs (BOUNDARY_* plus the step's env). */
  env: Record<string, string>;
  /** PAT from .env.user_data — used only for ephemeral remote git HTTPS auth. */
  githubAccessToken?: string | undefined;
}): Promise<void> {
  const { sourcePath, size } = await resolveUpdateScriptPath(
    params.workspaceRoot,
    params.step.script
  );
  const remotePath = buildRemoteTempScriptPath(params.environment);
  console.log(
    chalk.blue(
      `  Uploading script ${params.step.script} (${size} bytes) → ${remotePath}`
    )
  );

  let remoteHttpsHost: string | undefined;
  let originHasCreds = false;
  let originScheme = '';

  if (params.githubAccessToken?.trim()) {
    try {
      const probeCmd = [
        `cd ${quoteRemotePath(params.workdir)}`,
        `ORIGIN_URL=$(git remote get-url origin 2>/dev/null || echo '')`,
        `ORIGIN_SCHEME=$(echo "$ORIGIN_URL" | sed -E 's#^([^:/]+).*#\\1#')`,
        `ORIGIN_HAS_CREDS=$(echo "$ORIGIN_URL" | grep -q '@' && echo yes || echo no)`,
        `ORIGIN_HOSTPATH=$(echo "$ORIGIN_URL" | sed -E 's#^https?://##' | sed -E 's#^[^@]+@##' | sed -E 's#^git@##' | sed -E 's#:#/#')`,
        `ORIGIN_HOST=$(echo "$ORIGIN_HOSTPATH" | cut -d/ -f1)`,
        `printf 'origin_scheme=%s;origin_has_creds=%s;origin_host=%s\\n' "$ORIGIN_SCHEME" "$ORIGIN_HAS_CREDS" "$ORIGIN_HOST"`,
      ].join(' && ');
      const probeOut = lastOutputLine(
        await sshExec(params.host, params.user, probeCmd, params.sshOpts)
      );
      const fields = Object.fromEntries(
        probeOut
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const idx = part.indexOf('=');
            if (idx === -1) return [part, ''];
            return [part.slice(0, idx), part.slice(idx + 1)];
          })
      ) as Record<string, string>;
      originScheme = fields['origin_scheme'] || '';
      originHasCreds = fields['origin_has_creds'] === 'yes';
      if (originScheme === 'https' || originScheme === 'http') {
        remoteHttpsHost = fields['origin_host'] || undefined;
      }
      if (!remoteHttpsHost) {
        remoteHttpsHost = parseHttpsGitHost(
          lastOutputLine(
            await sshExec(
              params.host,
              params.user,
              `cd ${quoteRemotePath(params.workdir)} && git remote get-url origin`,
              params.sshOpts
            )
          )
        );
        if (remoteHttpsHost) {
          originScheme = 'https';
        }
      }
    } catch {
      // ignore — script may not need git
    }
  }

  const gitAuthEnv =
    params.githubAccessToken?.trim() && remoteHttpsHost && !originHasCreds
      ? buildRemoteGitHttpsAuthEnv({
          token: params.githubAccessToken.trim(),
          httpsHost: remoteHttpsHost,
        })
      : '';

  if (gitAuthEnv) {
    console.log(
      chalk.gray(
        `  Injecting ephemeral git HTTPS auth for ${remoteHttpsHost} (token not stored in origin)`
      )
    );
  }

  try {
    await pushFileOverSsh({
      localPath: sourcePath,
      host: params.host,
      user: params.user,
      remotePath,
      mode: '0700',
      opts: params.sshOpts,
    });

    const authPrefix = gitAuthEnv ? `${gitAuthEnv} ` : '';
    const envExport = formatRemoteEnvExport(params.env, quoteRemotePath);
    const remoteCmd = `${envExport ? `${envExport} && ` : ''}cd ${quoteRemotePath(params.workdir)} && ${authPrefix}bash ${quoteRemotePath(remotePath)}`;
    console.log(chalk.blue(`  Running script in ${params.workdir}`));
    await sshSpawn(params.host, params.user, remoteCmd, params.sshOpts);
  } finally {
    try {
      await sshExec(
        params.host,
        params.user,
        `rm -f ${quoteRemotePath(remotePath)}`,
        params.sshOpts
      );
      console.log(chalk.gray(`  Cleaned up ${remotePath}`));
    } catch (cleanupErr) {
      console.log(
        chalk.yellow(
          `  Warning: failed to remove remote temp script ${remotePath}: ${
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          }`
        )
      );
    }
  }
}

async function runRemoteOneLiner(params: {
  command: string;
  workdir: string;
  host: string;
  user: string;
  sshOpts: SshRemoteOptions;
  env: Record<string, string>;
}): Promise<void> {
  const envExport = formatRemoteEnvExport(params.env, quoteRemotePath);
  const remoteCmd = `${envExport ? `${envExport} && ` : ''}cd ${quoteRemotePath(params.workdir)} && ${params.command}`;
  console.log(chalk.blue(`  Running: ${params.command}`));
  await sshSpawn(params.host, params.user, remoteCmd, params.sshOpts);
}

/**
 * Run a `local` step on this machine in the workspace root, with the resolved
 * SSH target exposed as BOUNDARY_* env vars.
 */
async function runLocalStep(params: {
  command: string;
  workspaceRoot: string;
  host: string;
  user: string;
  identity?: string | undefined;
  sshOpts: SshRemoteOptions;
  workdir: string;
  environment: string;
  provider: string;
  project: string;
  stepEnv?: Record<string, string> | undefined;
  deploySha?: string | undefined;
  projectDirs?: Record<string, string> | undefined;
}): Promise<void> {
  const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ssh-'));
  const wrapperPath = path.join(wrapperDir, 'ssh');
  try {
    await fs.writeFile(
      wrapperPath,
      buildSshWrapperScript(params.host, params.user, params.sshOpts),
      { mode: 0o700 }
    );
    const env = {
      ...params.stepEnv,
      ...buildLocalStepEnv({
      host: params.host,
      user: params.user,
      identity: params.identity,
      sshWrapperPath: wrapperPath,
      workdir: params.workdir,
      environment: params.environment,
      provider: params.provider,
      project: params.project,
      workspaceRoot: params.workspaceRoot,
      deploySha: params.deploySha,
      projectDirs: params.projectDirs,
      }),
    };
    console.log(chalk.blue(`  Running locally in ${params.workspaceRoot}: ${params.command}`));
    await localSpawn('bash', ['-c', params.command], { cwd: params.workspaceRoot, env });
  } finally {
    await fs.remove(wrapperDir);
  }
}

interface GithubDeploymentTarget {
  config: GithubDeploymentConfig;
  repo: string;
  token: string;
  environment: string;
  sha: string;
}

/** Repo and token for github_deployment; throws before anything else runs when either is missing. */
function githubDeploymentSetup(params: {
  config: GithubDeploymentConfig;
  githubCloneUrl?: string | undefined;
  workspaceRoot: string;
  environment: string;
}): { repo: string; token: string; source: string } {
  const repo = params.config.repo ?? inferGithubRepo(params.githubCloneUrl);
  if (!repo) {
    throw new GithubDeploymentError(
      'github_deployment.repo is required when github-clone has no GitHub url'
    );
  }
  const found = loadGithubToken(params.workspaceRoot, params.environment);
  if (!found) {
    throw new GithubDeploymentError(
      'github_deployment needs a GitHub token: set GH_TOKEN in .env.github ' +
        '(a fine-grained token with Deployments: read and write on ' +
        repo +
        ')'
    );
  }
  return { repo, token: found.token, source: found.source };
}

function githubDeploymentTarget(
  config: GithubDeploymentConfig,
  setup: { repo: string; token: string; source: string },
  environment: string,
  sha: string
): GithubDeploymentTarget {
  const ghEnvironment = config.environment ?? environment;
  console.log(chalk.blue(`\n  GitHub deployment: ${setup.repo} @ ${sha} → ${ghEnvironment}`));
  console.log(chalk.gray(`    ref ${config.ref}; token from ${setup.source}`));
  return { config, repo: setup.repo, token: setup.token, environment: ghEnvironment, sha };
}

/** Posts at most one final status, however many times it is asked to. */
function createDeploymentFinisher(target: GithubDeploymentTarget, deploymentId: number) {
  let final: Promise<void> | undefined;
  return (state: GithubDeploymentState, description: string): Promise<void> => {
    final ??= postGithubDeploymentStatus({
      token: target.token,
      repo: target.repo,
      deploymentId,
      state,
      description,
      environmentUrl: target.config.environment_url,
    }).then(
      () => console.log(chalk.gray(`  GitHub deployment ${deploymentId}: ${state}`)),
      (err) =>
        console.log(
          chalk.yellow(
            `  Warning: could not record "${state}" on GitHub deployment ${deploymentId} (${target.repo}): ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        )
    );
    return final;
  };
}

/** Short label for a failed step's GitHub status; leaves out command text. */
function describeStepForStatus(step: UpdateStep): string {
  if ('builtin' in step) {
    return step.builtin;
  }
  if ('script' in step) {
    return `script ${step.script}`;
  }
  return 'local' in step ? 'local step' : 'run step';
}

/**
 * Run lifecycle steps in order against one host, failing fast. Shared by `update` and `migrate`
 * (its stop / start / verify steps), so both give steps the same env, logging and SSH handling.
 */
export async function runLifecycleSteps(params: {
  steps: UpdateStep[];
  environment: EnvironmentType;
  provider: Provider;
  project: string;
  workspaceRoot: string;
  workdir: string;
  host: string;
  user: string;
  /** `--user` as given, for `builtin: sync-files`, which probes users itself. */
  userOption?: string | undefined;
  identity?: string | undefined;
  /** `--identity` as given, for `builtin: sync-files`. */
  identityOption?: string | undefined;
  sshOpts: SshRemoteOptions;
  envVars: Record<string, string>;
  secretSources: string[];
  vars?: Record<string, string> | undefined;
  deploySha?: string | undefined;
  /** `BOUNDARY_PROJECT_DIR_<NAME>` for each project registered on the server. */
  projectDirs?: Record<string, string> | undefined;
  /** Server lock session from `update`, so `builtin: sync-files` checks other projects' workdirs. */
  syncSession?: { host: string; user: string; others: HostProjectEntry[] } | undefined;
  /** Label printed before each step's counter, e.g. "stop". */
  label?: string | undefined;
  onStep?: (index: number, step: UpdateStep) => void;
}): Promise<void> {
  const { steps } = params;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    params.onStep?.(i, step);
    const prefix = params.label ? `${params.label} ` : '';
    console.log(chalk.blue.bold(`\n[${prefix}${i + 1}/${steps.length}] ${describeUpdateStep(step)}`));

    if ('builtin' in step && step.builtin === 'sync-files') {
      await runSyncFiles({
        environment: params.environment,
        provider: params.provider,
        user: params.userOption,
        identity: params.identityOption,
        dryRun: false,
        vars: params.vars,
        session: params.syncSession,
      });
      continue;
    }

    if ('builtin' in step && step.builtin === 'ship-image') {
      await runShipImage({
        step,
        workspaceRoot: params.workspaceRoot,
        host: params.host,
        user: params.user,
        identity: params.identity,
        sshOpts: params.sshOpts,
        secretSources: params.secretSources,
      });
      continue;
    }

    if ('local' in step) {
      await runLocalStep({
        command: step.local,
        workspaceRoot: params.workspaceRoot,
        host: params.host,
        user: params.user,
        identity: params.identity,
        sshOpts: params.sshOpts,
        workdir: params.workdir,
        environment: params.environment,
        provider: params.provider,
        project: params.project,
        stepEnv: step.env,
        deploySha: params.deploySha,
        projectDirs: params.projectDirs,
      });
      continue;
    }

    const remoteEnv = buildRemoteStepEnv({
      environment: params.environment,
      provider: params.provider,
      project: params.project,
      workdir: params.workdir,
      stepEnv: 'env' in step ? step.env : undefined,
      deploySha: params.deploySha,
      projectDirs: params.projectDirs,
    });

    if ('script' in step) {
      const githubAccessToken = params.envVars['github_access_token']
        ? String(params.envVars['github_access_token'])
        : undefined;
      await runScriptStep({
        step,
        workspaceRoot: params.workspaceRoot,
        environment: params.environment,
        workdir: params.workdir,
        host: params.host,
        user: params.user,
        sshOpts: params.sshOpts,
        env: remoteEnv,
        githubAccessToken,
      });
      continue;
    }

    if ('run' in step) {
      await runRemoteOneLiner({
        command: step.run,
        workdir: params.workdir,
        host: params.host,
        user: params.user,
        sshOpts: params.sshOpts,
        env: remoteEnv,
      });
    }
  }
}

/**
 * update never runs Terraform, so a size changed in infra.json would otherwise be ignored
 * without a word. Compares the config with local Terraform state only.
 */
async function warnPendingResize(environment: EnvironmentType, provider: Provider, config: unknown): Promise<void> {
  const pending = await pendingResize(provider, config, getDeploymentWorkingDir(environment, provider));
  if (!pending) return;
  console.log(chalk.yellow(`\n  ⚠️  infra.json asks for ${pending.wanted}, but the server is ${pending.current}.`));
  console.log(chalk.yellow('     boundary-cli update deploys the app only; it doesn\'t resize the server.'));
  console.log(
    chalk.yellow(`     To resize: boundary-cli migrate ${environment} ${provider} --dry-run, then without --dry-run.`)
  );
}

export async function runUpdate(options: {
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
}): Promise<void> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const project = inferProjectName();

  console.log(chalk.blue.bold('Update running VPS (app lifecycle)'));
  console.log(chalk.gray(`  Project: ${project}`));
  console.log(chalk.gray(`  Environment: ${options.environment}`));
  console.log(chalk.gray(`  Provider: ${options.provider}`));
  console.log(chalk.gray(`  Workspace: ${workspaceRoot}`));

  const { config } = await findInfrastructureConfig({
    projectRoot: workspaceRoot,
    environment: options.environment,
    varOverrides: options.vars,
  });
  for (const [name, value] of Object.entries(options.vars ?? {})) {
    console.log(chalk.gray(`  vars.${name} = ${value} (--var)`));
  }

  const recipe = extractLifecycleUpdateFromConfig(config);
  if (!recipe) {
    throw new Error(
      'No infrastructure.lifecycle.update found in infra config. Add a lifecycle.update recipe (see docs/UPDATE_COMMAND.md).'
    );
  }

  const attach = extractAttachToFromConfig(config);
  const hostWorkspace = attach ? findHostWorkspace(attach, workspaceRoot) : undefined;
  if (attach) {
    console.log(chalk.gray(`  Attached to: ${attach.project}${hostWorkspace ? ` (${hostWorkspace})` : ''}`));
  } else {
    await warnPendingResize(options.environment, options.provider, config);
  }

  let { envVars } = await loadUserDataEnvVars(
    project,
    options.environment,
    options.provider,
    workspaceRoot
  );
  if (attach) {
    envVars = await withHostSudoUsername({
      envVars,
      hostWorkspace,
      hostProject: attach.project,
      environment: options.environment,
      provider: options.provider,
    });
  }

  const userDataSpec = extractUserDataSpecFromConfig(config);
  /** initialization.files sources: secret by definition, never allowed in a build context. */
  const secretSources = (extractUserDataFilesFromConfig(config) ?? []).map((f) => f.source);
  const workdir = resolveUpdateWorkdir({
    workdir: recipe.workdir,
    envVars,
    userDataOptions: userDataSpec?.options,
  });

  console.log(chalk.blue(`\n  Remote workdir: ${workdir}`));
  if (recipe.ports?.length) {
    console.log(chalk.gray(`  Ports: ${recipe.ports.join(', ')}`));
  }
  console.log(chalk.blue(`  Steps (${recipe.steps.length}):`));
  for (const step of recipe.steps) {
    console.log(chalk.gray(`    - ${describeUpdateStep(step)}`));
  }

  // Repo and token errors come before resolving the commit, as they always have.
  const githubSetup = recipe.github_deployment
    ? githubDeploymentSetup({
        config: recipe.github_deployment,
        githubCloneUrl: userDataSpec?.options?.['github-clone']?.url,
        environment: options.environment,
        workspaceRoot,
      })
    : undefined;
  // Throws only when github_deployment.ref doesn't resolve, which stops the update as before.
  const resolved = await resolveShippedSha(shaInputsFromConfig(config, 'update'), workspaceRoot);
  for (const warning of resolved.warnings) {
    console.log(chalk.yellow(`  Warning: ${warning}`));
  }
  if (resolved.sha && resolved.shaSource !== 'github_deployment') {
    console.log(chalk.gray(`  Commit: ${resolved.sha} (${resolved.ref}, from ${resolved.shaSource})`));
  }

  const githubTarget =
    recipe.github_deployment && githubSetup && resolved.sha
      ? githubDeploymentTarget(recipe.github_deployment, githubSetup, options.environment, resolved.sha)
      : undefined;

  if (options.dryRun) {
    if (githubTarget) {
      await checkGithubRepoAccess({ token: githubTarget.token, repo: githubTarget.repo });
      console.log(
        chalk.yellow(
          `\nWould record GitHub deployment of ${githubTarget.sha} to ${githubTarget.environment} (in_progress, then success or failure)`
        )
      );
    }
    let publicIp: string | undefined;
    try {
      publicIp = (
        await resolveTargetHost({
          environment: options.environment,
          provider: options.provider,
          attach,
          hostWorkspace,
          hostOverride: options.host,
        })
      ).host;
    } catch {
      publicIp = undefined;
    }
    console.log(
      chalk.gray(
        `\n  Target IP: ${publicIp ?? '(unknown — deploy first or check terraform output)'}`
      )
    );
    const candidates = buildUserCandidates(options.user, envVars);
    console.log(chalk.gray(`  SSH user candidates: ${candidates.join(', ')}`));
    const identity = resolveIdentity(options.identity);
    if (identity) {
      console.log(chalk.gray(`  Identity: ${identity}`));
    }

    for (const step of recipe.steps) {
      if ('builtin' in step && step.builtin === 'sync-files') {
        console.log(chalk.yellow('\n--- builtin: sync-files (dry-run) ---'));
        await runSyncFiles({
          environment: options.environment,
          provider: options.provider,
          user: options.user,
          identity: options.identity,
          dryRun: true,
          vars: options.vars,
          host: options.host,
        });
      } else if ('script' in step) {
        const { sourcePath, size } = await resolveUpdateScriptPath(
          workspaceRoot,
          step.script
        );
        const remotePath = buildRemoteTempScriptPath(options.environment);
        console.log(
          chalk.yellow(
            `\nWould upload ${sourcePath} (${size} bytes) → ${remotePath}, run in ${workdir}, then rm`
          )
        );
      } else if ('builtin' in step && step.builtin === 'ship-image') {
        console.log(chalk.yellow(`\n--- builtin: ship-image ${step.image} (dry-run) ---`));
        for (const line of await describeShipImagePlan(step, workspaceRoot, secretSources)) {
          console.log(chalk.yellow(line));
        }
      } else if ('local' in step) {
        console.log(
          chalk.yellow(
            `\nWould run locally in ${workspaceRoot} (with BOUNDARY_HOST/USER/SSH env): ${step.local}`
          )
        );
      } else if ('run' in step) {
        console.log(
          chalk.yellow(`\nWould run in ${workdir}: ${step.run}`)
        );
      }
      if ('env' in step && step.env && Object.keys(step.env).length > 0) {
        console.log(chalk.yellow(`  with env: ${Object.keys(step.env).join(', ')}`));
      }
    }

    console.log(chalk.yellow('\nDry run — no remote changes, no deploy record'));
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

  const sshOpts: SshRemoteOptions = {
    identity,
    batchMode: true,
    connectTimeout: 15,
  };

  let finishDeployment: ReturnType<typeof createDeploymentFinisher> | undefined;
  if (githubTarget) {
    // Fails the update before anything touches the server if GitHub refuses.
    const deploymentId = await createGithubDeployment({
      token: githubTarget.token,
      repo: githubTarget.repo,
      sha: githubTarget.sha,
      environment: githubTarget.environment,
      description:
        githubTarget.config.description ?? `boundary-cli update ${options.environment} ${options.provider}`,
      requiredContexts: githubTarget.config.required_contexts,
      productionEnvironment: githubTarget.config.production_environment,
      transientEnvironment: githubTarget.config.transient_environment,
      payload: { boundary: { project, environment: options.environment, provider: options.provider } },
    });
    console.log(chalk.gray(`  GitHub deployment ${deploymentId} created`));
    finishDeployment = createDeploymentFinisher(githubTarget, deploymentId);
    try {
      await postGithubDeploymentStatus({
        token: githubTarget.token,
        repo: githubTarget.repo,
        deploymentId,
        state: 'in_progress',
        environmentUrl: githubTarget.config.environment_url,
        retryDelaysMs: [],
      });
    } catch (err) {
      console.log(
        chalk.yellow(
          `  Warning: could not mark GitHub deployment ${deploymentId} in_progress: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      );
    }
  }

  let session: HostSession | undefined;
  let entry: HostProjectEntry | undefined;
  let deployRecord: DeployRecorder | undefined;

  // Ctrl-C records "error" on GitHub and releases the server lock before exiting.
  const onSigint = () => {
    console.log(
      chalk.yellow(
        finishDeployment
          ? '\n  Interrupted — recording on GitHub before exiting'
          : '\n  Interrupted — releasing the server lock before exiting'
      )
    );
    deployRecord?.finish('interrupted');
    void (async () => {
      await finishDeployment?.('error', 'Interrupted');
      await recordStatus('failed');
      await session?.release();
    })().finally(() => process.exit(130));
  };
  process.on('SIGINT', onSigint);

  const recordStatus = async (status: HostProjectEntry['status']) => {
    if (!session || !entry) {
      return;
    }
    entry = { ...entry, status, updated_at: new Date().toISOString() };
    try {
      await session.record(entry);
    } catch (err) {
      console.log(
        chalk.yellow(
          `  Warning: could not record this update on the server: ${err instanceof Error ? err.message : String(err)}`
        )
      );
    }
  };

  let stage = 'SSH connection';
  try {
    const candidates = buildUserCandidates(options.user, envVars);
    console.log(chalk.blue(`  Probing SSH users: ${candidates.join(', ')}`));
    const sshUser = await pickSshUser(publicIp, candidates, sshOpts);
    console.log(chalk.green(`  Connected as ${sshUser}`));

    stage = 'server lock';
    session = await openHostSession({
      host: publicIp,
      user: sshUser,
      sshOpts,
      project,
      environment: options.environment,
      required: Boolean(attach),
      breakLock: options.breakLock,
      warn: (message) => console.log(chalk.yellow(`  Warning: ${message}`)),
    });
    const ports = recipe.ports ?? [];
    const conflicts = findHostConflicts({ workdir, ports, others: session.others });
    if (conflicts.length > 0) {
      throw new Error(`Conflicts with other projects on ${publicIp}:\n  ${conflicts.join('\n  ')}`);
    }
    if (session.others.length > 0) {
      console.log(
        chalk.gray(`  Other projects on this server: ${session.others.map((o) => o.project).join(', ')}`)
      );
    }
    const projectDirs = buildProjectDirEnv([...session.others, { project, workdir }]);
    entry = {
      project,
      ...(attach ? { attached_to: attach.project } : {}),
      environment: options.environment,
      workdir,
      ssh_user: sshUser,
      ports,
      status: 'running',
      updated_at: new Date().toISOString(),
      ...(resolved.sha ? { deploy_sha: resolved.sha } : {}),
    };
    await session.record(entry);

    deployRecord = startDeployRecord({
      dbPath: getBoundaryDbPath(),
      project,
      environment: options.environment,
      provider: options.provider,
      command: 'update',
      resolved,
    });
    await runLifecycleSteps({
      steps: recipe.steps,
      environment: options.environment,
      provider: options.provider,
      project,
      workspaceRoot,
      workdir,
      host: publicIp,
      user: sshUser,
      userOption: options.user,
      identity,
      identityOption: options.identity,
      sshOpts,
      envVars,
      secretSources,
      vars: options.vars,
      deploySha: resolved.sha ?? undefined,
      projectDirs,
      syncSession: { host: publicIp, user: sshUser, others: session.others },
      onStep: (i, step) => {
        stage = `step ${i + 1}/${recipe.steps.length} (${describeStepForStatus(step)})`;
      },
    });
    deployRecord?.finish('success');
    await recordStatus('succeeded');
  } catch (err) {
    deployRecord?.finish('failure');
    await finishDeployment?.('failure', `Failed at ${stage}`);
    await recordStatus('failed');
    throw err;
  } finally {
    await session?.release();
    process.off('SIGINT', onSigint);
  }

  console.log(chalk.green(`\n✅ Update completed on ${publicIp}`));
  await finishDeployment?.('success', `Deployed ${githubTarget!.sha.slice(0, 7)} with boundary-cli update`);
  logger.info('update completed', {
    project,
    environment: options.environment,
    provider: options.provider,
    host: publicIp,
    stepCount: recipe.steps.length,
  });
}

export function updateCommand(program: Command) {
  const providerList = formatProviderHelpList();

  program
    .command('update')
    .description(
      'Run infrastructure.lifecycle.update on a running VPS (sync-files, ship-image, scripts, local and remote commands)'
    )
    .argument('<environment>', 'Target environment (dev, staging, production)')
    .argument('[provider]', `Cloud provider (${providerList})`, 'vultr')
    .option('-u, --user <name>', 'SSH username (default: sudo_username, then root, ubuntu)')
    .option(
      '-i, --identity <path>',
      'SSH private key path (or set BOUNDARY_SSH_IDENTITY)'
    )
    .option('--dry-run', 'Print resolved steps without running remote commands')
    .option('--host <address>', 'Server address; skips the Terraform output lookup')
    .option('--break-lock', 'Remove a leftover update lock on the server before taking it')
    .option(
      '--var <name=value>',
      'Override a vars value for this run (repeatable; the name must be defined in vars)',
      collectVarArg
    )
    .action(async (environment: string, providerArg: string, opts) => {
      try {
        const provider = resolveRunnableProvider(providerArg);
        if (!opts.dryRun) {
          await assertNoActiveMigration({ project: inferProjectName(), environment, provider }, 'update');
        }
        await runUpdate({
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
          chalk.red('❌ update failed:'),
          error instanceof Error ? error.message : String(error)
        );
        logger.error('update failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      }
    });
}
