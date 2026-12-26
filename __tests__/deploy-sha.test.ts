import { describe, it, expect, vi } from 'vitest';
import { resolveShippedSha, shaInputsFromConfig, type GitRunner } from '../src/utils/deploy-sha';

const GD = 'a'.repeat(40);
const SHIP = 'b'.repeat(40);
const CLONE = 'c'.repeat(40);
const ROOT = '/work/api';
const CLONE_URL = 'https://github.com/acme/api.git';

/** A git runner answering by subcommand; `overrides` replace an answer, a function may throw. */
function fakeGit(overrides: Record<string, string | Error> = {}) {
  const answers: Record<string, string | Error> = {
    remote: 'origin\n',
    fetch: '',
    'rev-parse:origin/staging^{commit}': `${GD}\n`,
    'rev-parse:HEAD^{commit}': `${SHIP}\n`,
    'rev-parse:release^{commit}': `${SHIP}\n`,
    'ls-remote': `${CLONE}\trefs/heads/main\n`,
    branch: '  origin/main\n',
    ...overrides,
  };
  return vi.fn<GitRunner>(async (args) => {
    const key = args[0] === 'rev-parse' ? `rev-parse:${args[args.length - 1]}` : args[0]!;
    const answer = answers[key] ?? answers[args[0]!];
    if (answer === undefined) throw new Error(`unexpected git ${args.join(' ')}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

describe('resolveShippedSha', () => {
  it('prefers github_deployment', async () => {
    const git = fakeGit({ 'rev-parse:HEAD^{commit}': `${GD}\n` });
    const r = await resolveShippedSha(
      { githubDeploymentRef: 'origin/staging', shipImageRef: null, cloneUrl: CLONE_URL, cloneBranch: 'main' },
      ROOT,
      git
    );
    expect(r).toMatchObject({ sha: GD, ref: 'origin/staging', shaSource: 'github_deployment', repo: 'acme/api' });
    expect(r.warnings).toEqual([]);
    expect(git.mock.calls.some(([args]) => args[0] === 'ls-remote')).toBe(false);
  });

  it('ship-image without build.ref uses HEAD', async () => {
    const git = fakeGit();
    const r = await resolveShippedSha({ shipImageRef: null }, ROOT, git);
    expect(git).toHaveBeenCalledWith(['rev-parse', '--verify', 'HEAD^{commit}'], ROOT);
    expect(r).toMatchObject({ sha: SHIP, ref: 'HEAD', shaSource: 'ship_image' });
  });

  it('ship-image with build.ref resolves that ref', async () => {
    const r = await resolveShippedSha({ shipImageRef: 'release' }, ROOT, fakeGit());
    expect(r).toMatchObject({ sha: SHIP, ref: 'release', shaSource: 'ship_image' });
  });

  it('warns when github_deployment and ship-image disagree', async () => {
    const r = await resolveShippedSha({ githubDeploymentRef: 'origin/staging', shipImageRef: null }, ROOT, fakeGit());
    expect(r.sha).toBe(GD);
    expect(r.shaSource).toBe('github_deployment');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(GD);
    expect(r.warnings[0]).toContain(SHIP);
  });

  it('falls back to the clone branch', async () => {
    const git = fakeGit();
    const r = await resolveShippedSha({ cloneUrl: CLONE_URL, cloneBranch: 'main' }, ROOT, git);
    expect(git).toHaveBeenCalledWith(['ls-remote', CLONE_URL, 'refs/heads/main'], ROOT, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: expect.stringMatching(/-o BatchMode=yes$/),
    });
    expect(r).toMatchObject({ sha: CLONE, ref: 'main', shaSource: 'github_clone_branch', onRemote: true, repo: 'acme/api' });
  });

  it('falls through a failing ship-image ref to the clone branch', async () => {
    const r = await resolveShippedSha(
      { shipImageRef: null, cloneUrl: CLONE_URL, cloneBranch: 'main' },
      ROOT,
      fakeGit({ 'rev-parse:HEAD^{commit}': new Error('not a git repo') })
    );
    expect(r.shaSource).toBe('github_clone_branch');
    expect(r.warnings).toHaveLength(1);
  });

  it('ls-remote failing gives a null sha', async () => {
    const r = await resolveShippedSha(
      { cloneUrl: CLONE_URL, cloneBranch: 'main' },
      ROOT,
      fakeGit({ 'ls-remote': new Error('Authentication failed') })
    );
    expect(r).toMatchObject({ sha: null, ref: null, shaSource: null, onRemote: null });
    expect(r.warnings).toHaveLength(1);
  });

  it('ls-remote with no matching branch gives a null sha', async () => {
    const r = await resolveShippedSha({ cloneUrl: CLONE_URL, cloneBranch: 'gone' }, ROOT, fakeGit({ 'ls-remote': '' }));
    expect(r.sha).toBeNull();
    expect(r.warnings).toHaveLength(1);
  });

  it('nothing configured gives a null sha without warnings', async () => {
    const git = fakeGit();
    const r = await resolveShippedSha({}, ROOT, git);
    expect(r).toEqual({ sha: null, ref: null, shaSource: null, onRemote: null, repo: null, warnings: [] });
    expect(git).not.toHaveBeenCalled();
  });

  it('onRemote true when a remote branch contains the commit', async () => {
    const git = fakeGit();
    const r = await resolveShippedSha({ shipImageRef: null }, ROOT, git);
    expect(git).toHaveBeenCalledWith(['branch', '-r', '--contains', SHIP], ROOT);
    expect(r.onRemote).toBe(true);
  });

  it('onRemote false for an unpushed commit', async () => {
    const r = await resolveShippedSha({ shipImageRef: null }, ROOT, fakeGit({ branch: '' }));
    expect(r.onRemote).toBe(false);
  });

  it('onRemote null when git cannot tell', async () => {
    const r = await resolveShippedSha({ shipImageRef: null }, ROOT, fakeGit({ branch: new Error('no such commit') }));
    expect(r.onRemote).toBeNull();
  });

  it('github_deployment failure propagates', async () => {
    await expect(
      resolveShippedSha(
        { githubDeploymentRef: 'origin/staging', shipImageRef: null },
        ROOT,
        fakeGit({ 'rev-parse:origin/staging^{commit}': new Error('bad ref') })
      )
    ).rejects.toThrow(/origin\/staging/);
  });

  it('repo prefers github_deployment.repo', async () => {
    const r = await resolveShippedSha({ githubDeploymentRepo: 'acme/other', cloneUrl: CLONE_URL }, ROOT, fakeGit());
    expect(r.repo).toBe('acme/other');
  });
});

describe('shaInputsFromConfig', () => {
  const config = {
    infrastructure: {
      initialization: {
        user_data: {
          modules: ['github-clone'],
          options: { 'github-clone': { url: CLONE_URL, branch: 'main' } },
        },
      },
      lifecycle: {
        update: {
          github_deployment: { ref: 'origin/staging', repo: 'acme/api' },
          steps: [
            { builtin: 'sync-files' },
            { builtin: 'ship-image', image: 'ctx:latest', build: { from: 'worktree' } },
            { builtin: 'ship-image', image: 'api:latest', build: { from: 'git', ref: 'release' } },
            { builtin: 'ship-image', image: 'other:latest', build: { from: 'git' } },
          ],
        },
      },
    },
  };

  it('for deploy ignores lifecycle.update', () => {
    expect(shaInputsFromConfig(config, 'deploy')).toEqual({ cloneUrl: CLONE_URL, cloneBranch: 'main' });
    expect(shaInputsFromConfig(config, 'restore')).toEqual({ cloneUrl: CLONE_URL, cloneBranch: 'main' });
  });

  it('for update picks the first git-built ship-image step', () => {
    expect(shaInputsFromConfig(config, 'update')).toEqual({
      githubDeploymentRef: 'origin/staging',
      githubDeploymentRepo: 'acme/api',
      shipImageRef: 'release',
      cloneUrl: CLONE_URL,
      cloneBranch: 'main',
    });
  });

  it('a git-built step without ref gives null, no git-built step gives undefined', () => {
    const steps = config.infrastructure.lifecycle.update.steps;
    const withHead = structuredClone(config);
    withHead.infrastructure.lifecycle.update.steps = [steps[1]!, steps[3]!];
    expect(shaInputsFromConfig(withHead, 'update').shipImageRef).toBeNull();
    const none = structuredClone(config);
    none.infrastructure.lifecycle.update.steps = [steps[1]!];
    expect(shaInputsFromConfig(none, 'update').shipImageRef).toBeUndefined();
  });

  it('tolerates a config without user_data or lifecycle', () => {
    expect(shaInputsFromConfig({ infrastructure: {} }, 'update')).toEqual({});
  });
});
