import { localExec } from './local-exec';
import { resolveDeploySha, inferGithubRepo } from './github-deployment';
import { extractUserDataSpecFromConfig } from './user-data-assembler';
import type { ShaSource } from '../db/deploy-records';

export type GitRunner = (args: string[], cwd: string, env?: Record<string, string>) => Promise<string>;

const GIT_TIMEOUT_MS = 15_000;

/** Runs git in `cwd`, killed after 15 s so a credential prompt or slow remote can't hang a run. */
export const defaultGitRunner: GitRunner = (args, cwd, env) =>
  localExec('git', args, { cwd, env, timeoutMs: GIT_TIMEOUT_MS });

export interface ShaInputs {
  githubDeploymentRef?: string;
  githubDeploymentRepo?: string;
  /** undefined: no git-built ship-image step. null: one without build.ref (HEAD). */
  shipImageRef?: string | null;
  cloneUrl?: string;
  cloneBranch?: string;
}

export interface ResolvedSha {
  sha: string | null;
  ref: string | null;
  shaSource: ShaSource | null;
  onRemote: boolean | null;
  repo: string | null;
  warnings: string[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Where each SHA source comes from in a (merged) infra config. */
export function shaInputsFromConfig(config: unknown, command: 'deploy' | 'update' | 'restore'): ShaInputs {
  const inputs: ShaInputs = {};
  const root = record(config);
  const infra = record(root?.['infrastructure']) ?? root;

  if (command === 'update') {
    const update = record(record(infra?.['lifecycle'])?.['update']);
    const gd = record(update?.['github_deployment']);
    const gdRef = nonEmpty(gd?.['ref']);
    if (gdRef) inputs.githubDeploymentRef = gdRef;
    const gdRepo = nonEmpty(gd?.['repo']);
    if (gdRepo) inputs.githubDeploymentRepo = gdRepo;
    const steps = Array.isArray(update?.['steps']) ? (update['steps'] as unknown[]) : [];
    for (const raw of steps) {
      const step = record(raw);
      const build = record(step?.['build']);
      if (step?.['builtin'] === 'ship-image' && build?.['from'] === 'git') {
        inputs.shipImageRef = nonEmpty(build['ref']) ?? null;
        break;
      }
    }
  }

  let clone: Record<string, unknown> | undefined;
  try {
    clone = record(extractUserDataSpecFromConfig(config)?.options?.['github-clone']);
  } catch {
    clone = undefined; // an invalid user_data block fails the command elsewhere, not here
  }
  const url = nonEmpty(clone?.['url']);
  if (url) inputs.cloneUrl = url;
  const branch = nonEmpty(clone?.['branch']);
  if (branch) inputs.cloneBranch = branch;
  return inputs;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Which commit a run ships, first that resolves: github_deployment.ref, the first git-built
 * ship-image step's ref, the github-clone branch head. Only a github_deployment failure throws.
 */
export async function resolveShippedSha(
  inputs: ShaInputs,
  workspaceRoot: string,
  injectedGit?: GitRunner
): Promise<ResolvedSha> {
  const git = injectedGit ?? defaultGitRunner;
  const warnings: string[] = [];
  const repo = inputs.githubDeploymentRepo ?? inferGithubRepo(inputs.cloneUrl) ?? null;
  let picked: { sha: string; ref: string; shaSource: ShaSource } | null = null;

  if (inputs.githubDeploymentRef) {
    // Without an injected runner, resolveDeploySha keeps its own git (and its own behaviour).
    const sha = injectedGit
      ? await resolveDeploySha(inputs.githubDeploymentRef, workspaceRoot, (args, cwd) => injectedGit(args, cwd))
      : await resolveDeploySha(inputs.githubDeploymentRef, workspaceRoot);
    picked = { sha, ref: inputs.githubDeploymentRef, shaSource: 'github_deployment' };
  }

  if (inputs.shipImageRef !== undefined) {
    const ref = inputs.shipImageRef ?? 'HEAD';
    try {
      const sha = (await git(['rev-parse', '--verify', `${ref}^{commit}`], workspaceRoot)).trim();
      if (!sha) throw new Error('git rev-parse printed nothing');
      if (!picked) {
        picked = { sha, ref, shaSource: 'ship_image' };
      } else if (picked.sha !== sha) {
        warnings.push(
          `github_deployment.ref ${picked.ref} is ${picked.sha} but ship-image builds ${ref} at ${sha}; recording ${picked.sha}`
        );
      }
    } catch (err) {
      if (!picked) warnings.push(`could not resolve ship-image ref ${ref}: ${message(err)}`);
    }
  }

  if (!picked && inputs.cloneUrl && inputs.cloneBranch) {
    try {
      const out = await git(['ls-remote', inputs.cloneUrl, `refs/heads/${inputs.cloneBranch}`], workspaceRoot, {
        GIT_TERMINAL_PROMPT: '0',
        // GIT_TERMINAL_PROMPT doesn't reach ssh, which would ask for a passphrase on the tty.
        GIT_SSH_COMMAND: `${process.env['GIT_SSH_COMMAND'] ?? 'ssh'} -o BatchMode=yes`,
      });
      const sha = out.split('\n')[0]?.trim().split(/\s+/)[0] ?? '';
      if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`branch ${inputs.cloneBranch} not found`);
      return {
        sha: sha.toLowerCase(),
        ref: inputs.cloneBranch,
        shaSource: 'github_clone_branch',
        onRemote: true,
        repo,
        warnings,
      };
    } catch (err) {
      warnings.push(`could not resolve github-clone branch ${inputs.cloneBranch}: ${message(err)}`);
    }
  }

  if (!picked) {
    return { sha: null, ref: null, shaSource: null, onRemote: null, repo, warnings };
  }

  let onRemote: boolean | null;
  try {
    onRemote = (await git(['branch', '-r', '--contains', picked.sha], workspaceRoot)).trim() !== '';
  } catch {
    onRemote = null;
  }
  return { ...picked, onRemote, repo, warnings };
}
