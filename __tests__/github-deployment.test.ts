import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  inferGithubRepo,
  loadGithubToken,
  resolveDeploySha,
  createGithubDeployment,
  postGithubDeploymentStatus,
  GithubDeploymentConfigSchema,
} from '../src/utils/github-deployment';

const SHA = 'a'.repeat(40);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('inferGithubRepo', () => {
  it('reads owner/name from https and ssh clone URLs', () => {
    expect(inferGithubRepo('https://github.com/example-org/storefront-api.git')).toBe(
      'example-org/storefront-api'
    );
    expect(inferGithubRepo('https://github.com/example-org/storefront-api')).toBe(
      'example-org/storefront-api'
    );
    expect(inferGithubRepo('git@github.com:owner/repo.name.git')).toBe('owner/repo.name');
    expect(inferGithubRepo('https://gitlab.com/owner/repo.git')).toBeUndefined();
    expect(inferGithubRepo(undefined)).toBeUndefined();
  });
});

describe('GithubDeploymentConfigSchema', () => {
  it('requires ref and rejects unknown keys and bad repos', () => {
    expect(GithubDeploymentConfigSchema.safeParse({ ref: 'origin/main' }).success).toBe(true);
    expect(GithubDeploymentConfigSchema.safeParse({}).success).toBe(false);
    expect(GithubDeploymentConfigSchema.safeParse({ ref: 'x', auto_merge: true }).success).toBe(
      false
    );
    expect(GithubDeploymentConfigSchema.safeParse({ ref: 'x', repo: 'no-slash' }).success).toBe(
      false
    );
  });
});

describe('loadGithubToken', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ghtoken-'));
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  it('prefers .env.github.<env>, then .env.github, then the shell', async () => {
    expect(loadGithubToken(root, 'staging', { GITHUB_TOKEN: 'shell' })).toEqual({
      token: 'shell',
      source: '$GITHUB_TOKEN',
    });

    await fs.writeFile(path.join(root, '.env.github'), 'github_token=base\n');
    expect(loadGithubToken(root, 'staging', { GH_TOKEN: 'shell' })).toEqual({
      token: 'base',
      source: '.env.github (github_token)',
    });

    await fs.writeFile(path.join(root, '.env.github.staging'), 'GH_TOKEN="staging"\n');
    expect(loadGithubToken(root, 'staging', {})?.token).toBe('staging');
    expect(loadGithubToken(root, 'production', {})?.token).toBe('base');
  });

  it('returns undefined when no token is set', () => {
    expect(loadGithubToken(root, 'staging', {})).toBeUndefined();
  });
});

describe('resolveDeploySha', () => {
  it('uses a full SHA as-is without running git', async () => {
    const git = vi.fn();
    expect(await resolveDeploySha(SHA.toUpperCase(), '/ws', git)).toBe(SHA);
    expect(git).not.toHaveBeenCalled();
  });

  it('fetches a remote-tracking ref before resolving it', async () => {
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === 'remote') return 'origin\nupstream\n';
      if (args[0] === 'rev-parse') return `${SHA}\n`;
      return '';
    });
    expect(await resolveDeploySha('origin/feat/x', '/ws', git)).toBe(SHA);
    expect(git.mock.calls.map((c) => c[0])).toEqual([
      ['remote'],
      ['fetch', '--quiet', 'origin', 'feat/x'],
      ['rev-parse', '--verify', '--quiet', 'origin/feat/x^{commit}'],
    ]);
  });

  it('does not fetch a local branch that contains a slash', async () => {
    const git = vi.fn(async (args: string[]) => (args[0] === 'remote' ? 'origin\n' : `${SHA}\n`));
    await resolveDeploySha('feat/x', '/ws', git);
    expect(git.mock.calls.some((c) => c[0][0] === 'fetch')).toBe(false);
  });

  it('errors when the ref is not a commit', async () => {
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse') throw new Error('exit 1');
      return '';
    });
    await expect(resolveDeploySha('nope', '/ws', git)).rejects.toThrow(
      /github_deployment.ref "nope" is not a commit/
    );
  });
});

describe('createGithubDeployment', () => {
  it('creates a deployment for the SHA without auto-merge or required contexts', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, { id: 42 }));
    const id = await createGithubDeployment({
      token: 't0k',
      repo: 'owner/repo',
      sha: SHA,
      environment: 'staging',
      description: 'x'.repeat(200),
      fetchImpl,
    });
    expect(id).toBe(42);
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/owner/repo/deployments');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer t0k');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      ref: SHA,
      environment: 'staging',
      auto_merge: false,
      required_contexts: [],
    });
    expect(body.description).toHaveLength(140);
    expect(body).not.toHaveProperty('production_environment');
  });

  it('explains a commit that was never pushed', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(422, { message: 'No ref found for: aaaa' }));
    await expect(
      createGithubDeployment({ token: 't', repo: 'o/r', sha: SHA, environment: 'e', fetchImpl })
    ).rejects.toThrow(/is not on GitHub \(o\/r\)\. Push it/);
  });

  it('reports other API errors with status and message', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(403, { message: 'Resource not accessible' }));
    await expect(
      createGithubDeployment({ token: 't', repo: 'o/r', sha: SHA, environment: 'e', fetchImpl })
    ).rejects.toThrow(/returned 403: Resource not accessible/);
  });
});

describe('postGithubDeploymentStatus', () => {
  it('posts the state and retries before giving up', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(502, {}))
      .mockResolvedValueOnce(jsonResponse(201, { id: 1 }));
    await postGithubDeploymentStatus({
      token: 't',
      repo: 'o/r',
      deploymentId: 42,
      state: 'failure',
      description: 'Failed at step 2/3',
      environmentUrl: 'https://api.example.com',
      retryDelaysMs: [0],
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1]! as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/o/r/deployments/42/statuses');
    expect(JSON.parse(String(init.body))).toEqual({
      state: 'failure',
      description: 'Failed at step 2/3',
      environment_url: 'https://api.example.com',
    });

    const failing = vi.fn(async () => jsonResponse(500, {}));
    await expect(
      postGithubDeploymentStatus({
        token: 't',
        repo: 'o/r',
        deploymentId: 42,
        state: 'success',
        retryDelaysMs: [0, 0],
        fetchImpl: failing,
      })
    ).rejects.toThrow(/returned 500/);
    expect(failing).toHaveBeenCalledTimes(3);
  });
});
