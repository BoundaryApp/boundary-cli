import path from 'path';
import { z } from 'zod';
import { loadEnvFile } from './env';
import { localExec } from './local-exec';

/**
 * `infrastructure.lifecycle.update.github_deployment`: record each `boundary-cli update` as a
 * GitHub Deployment for the commit being deployed, with in_progress / success / failure statuses.
 */
export const GithubDeploymentConfigSchema = z
  .object({
    /** "owner/name". Default: inferred from the github-clone module's url. */
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, 'repo must be "owner/name"')
      .optional(),
    /** Commit to record: a SHA, a branch or tag, or a remote-tracking ref such as origin/main. */
    ref: z.string().min(1),
    /** GitHub environment name. Default: the boundary environment. */
    environment: z.string().min(1).optional(),
    environment_url: z.string().url().optional(),
    description: z.string().min(1).optional(),
    /** Commit status contexts GitHub must see as passing first. Default: none. */
    required_contexts: z.array(z.string().min(1)).optional(),
    production_environment: z.boolean().optional(),
    transient_environment: z.boolean().optional(),
  })
  .strict();

export type GithubDeploymentConfig = z.infer<typeof GithubDeploymentConfigSchema>;

export type GithubDeploymentState = 'in_progress' | 'success' | 'failure' | 'error';

export class GithubDeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubDeploymentError';
  }
}

const GITHUB_API = 'https://api.github.com';
/** GitHub rejects deployment and status descriptions longer than this. */
const MAX_DESCRIPTION = 140;

/** "owner/name" from a GitHub https or ssh clone URL. */
export function inferGithubRepo(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/**
 * GitHub token for deployments: `.env.github` then `.env.github.<environment>` in the
 * workspace (GH_TOKEN, GITHUB_TOKEN or github_token), then GH_TOKEN / GITHUB_TOKEN in the shell.
 */
export function loadGithubToken(
  workspaceRoot: string,
  environment: string,
  processEnv: NodeJS.ProcessEnv = process.env
): { token: string; source: string } | undefined {
  // The per-environment file wins, as with .env.cloudflare and .env.mailgun.
  for (const file of [`.env.github.${environment}`, '.env.github']) {
    const fileEnv = loadEnvFile(path.join(workspaceRoot, file));
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'github_token']) {
      const value = fileEnv[key]?.trim();
      if (value) {
        return { token: value, source: `${file} (${key})` };
      }
    }
  }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {
    const value = processEnv[key]?.trim();
    if (value) {
      return { token: value, source: `$${key}` };
    }
  }
  return undefined;
}

type GitRunner = (args: string[], cwd: string) => Promise<string>;

const defaultGit: GitRunner = (args, cwd) => localExec('git', args, { cwd });

/**
 * Resolve `ref` to a full commit SHA in the local repo at `cwd`. A full SHA is used as-is.
 * A remote-tracking ref (origin/main) is fetched first, so the SHA is what the remote has now.
 */
export async function resolveDeploySha(
  ref: string,
  cwd: string,
  git: GitRunner = defaultGit
): Promise<string> {
  const trimmed = ref.trim();
  if (/^[0-9a-f]{40}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const remotes = (await git(['remote'], cwd)).split('\n').map((r) => r.trim());
    const remote = trimmed.slice(0, slash);
    if (remotes.includes(remote)) {
      const branch = trimmed.slice(slash + 1);
      await git(['fetch', '--quiet', remote, branch], cwd);
    }
  }

  try {
    return (await git(['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], cwd)).trim();
  } catch {
    throw new GithubDeploymentError(`github_deployment.ref "${trimmed}" is not a commit in ${cwd}`);
  }
}

function truncate(text: string): string {
  return text.length <= MAX_DESCRIPTION ? text : `${text.slice(0, MAX_DESCRIPTION - 1)}…`;
}

export interface GithubClientOptions {
  token: string;
  repo: string;
  fetchImpl?: typeof fetch | undefined;
}

async function githubRequest(
  opts: GithubClientOptions,
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown
): Promise<any> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const response = await fetchImpl(`${GITHUB_API}/repos/${opts.repo}${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${opts.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'boundary-cli',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const message = data?.message ? `: ${data.message}` : '';
    throw new GithubDeploymentError(
      `GitHub ${method} /repos/${opts.repo}${apiPath} returned ${response.status}${message}`
    );
  }
  return data;
}

/** Read-only check that the token can see the repo (for --dry-run). */
export async function checkGithubRepoAccess(opts: GithubClientOptions): Promise<void> {
  await githubRequest(opts, 'GET', '');
}

/** Create a deployment for an exact commit. Returns the deployment id. */
export async function createGithubDeployment(
  opts: GithubClientOptions & {
    sha: string;
    environment: string;
    description?: string | undefined;
    requiredContexts?: string[] | undefined;
    productionEnvironment?: boolean | undefined;
    transientEnvironment?: boolean | undefined;
    payload?: Record<string, unknown> | undefined;
  }
): Promise<number> {
  try {
    const data = await githubRequest(opts, 'POST', '/deployments', {
      ref: opts.sha,
      environment: opts.environment,
      auto_merge: false,
      required_contexts: opts.requiredContexts ?? [],
      ...(opts.description ? { description: truncate(opts.description) } : {}),
      ...(opts.productionEnvironment === undefined
        ? {}
        : { production_environment: opts.productionEnvironment }),
      ...(opts.transientEnvironment === undefined
        ? {}
        : { transient_environment: opts.transientEnvironment }),
      ...(opts.payload ? { payload: opts.payload } : {}),
    });
    if (typeof data?.id !== 'number') {
      throw new GithubDeploymentError(data?.message ?? 'GitHub did not return a deployment id');
    }
    return data.id;
  } catch (err) {
    if (err instanceof GithubDeploymentError && /\b422\b.*No ref found/i.test(err.message)) {
      throw new GithubDeploymentError(
        `commit ${opts.sha} is not on GitHub (${opts.repo}). Push it before deploying.`
      );
    }
    throw err;
  }
}

export async function postGithubDeploymentStatus(
  opts: GithubClientOptions & {
    deploymentId: number;
    state: GithubDeploymentState;
    description?: string | undefined;
    environmentUrl?: string | undefined;
    /** Waits between attempts; one retry per entry. */
    retryDelaysMs?: number[] | undefined;
  }
): Promise<void> {
  const body = {
    state: opts.state,
    ...(opts.description ? { description: truncate(opts.description) } : {}),
    ...(opts.environmentUrl ? { environment_url: opts.environmentUrl } : {}),
  };
  const delays = opts.retryDelaysMs ?? [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      await githubRequest(opts, 'POST', `/deployments/${opts.deploymentId}/statuses`, body);
      return;
    } catch (err) {
      if (attempt >= delays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}
