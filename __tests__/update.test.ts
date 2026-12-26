import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

const pushFileOverSsh = vi.fn(async () => undefined);
const sshExec = vi.fn(async () => '');
const sshSpawn = vi.fn(async () => undefined);
const quoteRemotePath = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const resolvePublicIp = vi.fn(async () => '203.0.113.10');
const buildUserCandidates = vi.fn(() => ['deploy', 'root', 'ubuntu']);
const resolveIdentity = vi.fn(() => undefined);
const pickSshUser = vi.fn(async () => 'deploy');

const runSyncFiles = vi.fn(async () => undefined);

const recordEntry = vi.fn(async () => undefined);
const releaseLock = vi.fn(async () => undefined);
let otherProjects: Array<Record<string, unknown>> = [];
const openHostSession = vi.fn(async () => ({
  others: otherProjects,
  registryWritable: true,
  record: recordEntry,
  release: releaseLock,
}));

const findInfrastructureConfig = vi.fn();
const loadUserDataEnvVars = vi.fn(async () => ({
  envVars: { sudo_username: 'deploy' },
  loadedFiles: [],
}));
const extractUserDataSpecFromConfig = vi.fn(() => ({
  modules: ['github-clone'],
  options: { 'github-clone': { path: 'app' } },
}));

let workspaceRoot: string;
let deploymentDir: string;

const DEPLOY_SHA = 'b'.repeat(40);
const loadGithubToken = vi.fn(() => ({ token: 'gh-token', source: '.env.github (GH_TOKEN)' }));
const resolveDeploySha = vi.fn(async () => DEPLOY_SHA);
const checkGithubRepoAccess = vi.fn(async () => undefined);
const createGithubDeployment = vi.fn(async () => 42);
const postGithubDeploymentStatus = vi.fn(async () => undefined);

const runShipImage = vi.fn(async () => undefined);
const describeShipImagePlan = vi.fn(async () => ['plan line']);

const recorder = { id: 'rec-1' as string | null, finish: vi.fn(), discard: vi.fn() };
const startDeployRecord = vi.fn(() => recorder);
vi.mock('../src/utils/deploy-recorder', () => ({
  startDeployRecord: (...args: unknown[]) => startDeployRecord(...args),
}));

/** Real resolution by default; a test may replace the result. */
const resolveShippedSha = vi.fn();
vi.mock('../src/utils/deploy-sha', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/deploy-sha')>('../src/utils/deploy-sha');
  resolveShippedSha.mockImplementation((...args: Parameters<typeof actual.resolveShippedSha>) =>
    actual.resolveShippedSha(...args)
  );
  return { ...actual, resolveShippedSha: (...args: unknown[]) => resolveShippedSha(...args) };
});

vi.mock('../src/utils/ssh-remote', () => ({
  pushFileOverSsh,
  sshExec,
  sshSpawn,
  quoteRemotePath,
  buildSshWrapperScript: (host: string, user: string) =>
    `#!/bin/sh\necho fake-ssh ${user}@${host} "$@"\n`,
}));

vi.mock('../src/utils/github-deployment', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/github-deployment')>(
    '../src/utils/github-deployment'
  );
  return {
    ...actual,
    loadGithubToken: (...args: unknown[]) => loadGithubToken(...args),
    resolveDeploySha: (...args: unknown[]) => resolveDeploySha(...args),
    checkGithubRepoAccess: (...args: unknown[]) => checkGithubRepoAccess(...args),
    createGithubDeployment: (...args: unknown[]) => createGithubDeployment(...args),
    postGithubDeploymentStatus: (...args: unknown[]) => postGithubDeploymentStatus(...args),
  };
});

vi.mock('../src/utils/ship-image', () => ({
  runShipImage,
  describeShipImagePlan,
}));

vi.mock('../src/utils/ssh-target', () => ({
  resolvePublicIp,
  buildUserCandidates,
  resolveIdentity,
  pickSshUser,
}));

vi.mock('../src/utils/host-registry', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/host-registry')>(
    '../src/utils/host-registry'
  );
  return { ...actual, openHostSession: (...args: unknown[]) => openHostSession(...args) };
});

vi.mock('../src/commands/sync-files', () => ({
  runSyncFiles,
}));

vi.mock('../src/utils/config-loader', () => ({
  findInfrastructureConfig: (...args: unknown[]) => findInfrastructureConfig(...args),
}));

vi.mock('../src/utils/user-data-substitution', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/user-data-substitution')>(
    '../src/utils/user-data-substitution'
  );
  return {
    ...actual,
    loadUserDataEnvVars: (...args: unknown[]) => loadUserDataEnvVars(...args),
  };
});

vi.mock('../src/utils/user-data-assembler', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/user-data-assembler')>(
    '../src/utils/user-data-assembler'
  );
  return {
    ...actual,
    extractUserDataSpecFromConfig: (...args: unknown[]) =>
      extractUserDataSpecFromConfig(...args),
  };
});

vi.mock('../src/utils/paths', () => ({
  getInfrastructureWorkspaceRoot: () => workspaceRoot,
  getDeploymentWorkingDir: () => deploymentDir,
  inferProjectName: () => 'test-project',
  validateProjectName: (value: string) => value,
  getBoundaryDbPath: () => path.join(workspaceRoot, '.boundary', 'boundary.db'),
}));

vi.mock('../src/utils/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), level: 'info' },
}));

describe('runUpdate', () => {
  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-update-ws-'));
    deploymentDir = path.join(workspaceRoot, '.boundary', 'production', 'vultr');
    await fs.ensureDir(deploymentDir);
    await fs.ensureDir(path.join(workspaceRoot, 'scripts'));
    await fs.writeFile(
      path.join(workspaceRoot, 'scripts', 'update.sh'),
      '#!/bin/bash\necho updated\n'
    );

    vi.clearAllMocks();
    otherProjects = [];
    pushFileOverSsh.mockResolvedValue(undefined);
    sshExec.mockResolvedValue('');
    sshSpawn.mockResolvedValue(undefined);
    runSyncFiles.mockResolvedValue(undefined);
    resolvePublicIp.mockResolvedValue('203.0.113.10');
    pickSshUser.mockResolvedValue('deploy');
    buildUserCandidates.mockReturnValue(['deploy', 'root', 'ubuntu']);
    resolveIdentity.mockReturnValue(undefined);
    loadUserDataEnvVars.mockResolvedValue({
      envVars: { sudo_username: 'deploy' },
      loadedFiles: [],
    });
    extractUserDataSpecFromConfig.mockReturnValue({
      modules: ['github-clone'],
      options: { 'github-clone': { path: 'app' } },
    });
    loadGithubToken.mockReturnValue({ token: 'gh-token', source: '.env.github (GH_TOKEN)' });
    resolveDeploySha.mockResolvedValue(DEPLOY_SHA);
    checkGithubRepoAccess.mockResolvedValue(undefined);
    createGithubDeployment.mockResolvedValue(42);
    postGithubDeploymentStatus.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('dry-run does not call scp/sshSpawn and does not mutate remote', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [
                { script: './scripts/update.sh' },
                { run: 'docker compose ps' },
              ],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({
      environment: 'production',
      provider: 'vultr',
      dryRun: true,
    });

    expect(pushFileOverSsh).not.toHaveBeenCalled();
    expect(sshSpawn).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
    expect(pickSshUser).not.toHaveBeenCalled();
  });

  it('uploads script, runs it, and always deletes temp file on success', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [{ script: './scripts/update.sh' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({
      environment: 'production',
      provider: 'vultr',
    });

    expect(pushFileOverSsh).toHaveBeenCalledTimes(1);
    const uploadArg = pushFileOverSsh.mock.calls[0]![0] as {
      remotePath: string;
      mode: string;
    };
    expect(uploadArg.remotePath).toMatch(/^\/tmp\/boundary-update-production-/);
    expect(uploadArg.mode).toBe('0700');

    expect(sshSpawn).toHaveBeenCalledTimes(1);
    const spawnCmd = sshSpawn.mock.calls[0]![2] as string;
    expect(spawnCmd).toContain("cd '/home/deploy/app'");
    expect(spawnCmd).toContain(`bash '${uploadArg.remotePath}'`);

    expect(sshExec).toHaveBeenCalledWith(
      '203.0.113.10',
      'deploy',
      `rm -f '${uploadArg.remotePath}'`,
      expect.anything()
    );
  });

  it('deletes remote temp script even when remote run fails', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: '/home/deploy/app',
              steps: [{ script: './scripts/update.sh' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    sshSpawn.mockRejectedValueOnce(new Error('SSH command failed: exit code 1'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(
      runUpdate({
        environment: 'production',
        provider: 'vultr',
      })
    ).rejects.toThrow(/exit code 1/);

    expect(pushFileOverSsh).toHaveBeenCalledTimes(1);
    const remotePath = (pushFileOverSsh.mock.calls[0]![0] as { remotePath: string })
      .remotePath;
    expect(sshExec).toHaveBeenCalledWith(
      '203.0.113.10',
      'deploy',
      `rm -f '${remotePath}'`,
      expect.anything()
    );
  });

  it('calls runSyncFiles for builtin sync-files step', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [{ builtin: 'sync-files' }, { run: 'true' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({
      environment: 'production',
      provider: 'vultr',
    });

    expect(runSyncFiles).toHaveBeenCalledWith({
      environment: 'production',
      provider: 'vultr',
      user: undefined,
      identity: undefined,
      dryRun: false,
      vars: undefined,
      session: { host: '203.0.113.10', user: 'deploy', others: [] },
    });
    expect(sshSpawn).toHaveBeenCalledTimes(1);
  });

  it('propagates error when builtin sync-files fails (e.g. no files)', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [{ builtin: 'sync-files' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    runSyncFiles.mockRejectedValueOnce(
      new Error(
        'No initialization.files found in infra config. Add files[] under infrastructure.initialization.'
      )
    );

    const { runUpdate } = await import('../src/commands/update');
    await expect(
      runUpdate({
        environment: 'production',
        provider: 'vultr',
      })
    ).rejects.toThrow(/No initialization\.files/);
  });

  it('exports BOUNDARY_* and step env before remote script and run steps', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [
                { script: './scripts/update.sh', env: { BRANCH: 'staging', MSG: "it's live" } },
                { run: 'git checkout "$BRANCH" && docker compose up -d', env: { BRANCH: 'staging' } },
                { run: 'docker compose ps' },
              ],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr' });

    const [scriptCmd, runCmd, plainCmd] = sshSpawn.mock.calls.map((c) => c[2] as string);
    expect(scriptCmd).toMatch(
      /^export BRANCH='staging' MSG='it'\\''s live' BOUNDARY_ENV='staging' BOUNDARY_PROVIDER='vultr' BOUNDARY_PROJECT='[^']+' BOUNDARY_WORKDIR='\/home\/deploy\/app' BOUNDARY_PROJECT_DIR_TEST_PROJECT='\/home\/deploy\/app' && cd '\/home\/deploy\/app' && bash '\/tmp\/boundary-update-staging-/
    );
    expect(runCmd).toMatch(/^export BRANCH='staging' BOUNDARY_ENV='staging' .* && cd '\/home\/deploy\/app' && git checkout "\$BRANCH" && docker compose up -d$/);
    expect(plainCmd).toMatch(/^export BOUNDARY_ENV='staging' .* && cd '\/home\/deploy\/app' && docker compose ps$/);
  });

  it('passes step env to local steps without letting it override BOUNDARY_*', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [{ local: 'echo "$TAG $BOUNDARY_ENV" > local-env.out', env: { TAG: 'v1.2' } }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'production', provider: 'vultr' });

    expect(await fs.readFile(path.join(workspaceRoot, 'local-env.out'), 'utf8')).toBe('v1.2 production\n');
  });

  it('runs local steps in the workspace with BOUNDARY_* env, in step order', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [
                {
                  local:
                    'pwd > local.out && env | grep ^BOUNDARY_ | sort >> local.out && "$BOUNDARY_SSH" docker ps >> local.out',
                },
                { run: 'docker compose up -d' },
              ],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'production', provider: 'vultr' });

    const out = await fs.readFile(path.join(workspaceRoot, 'local.out'), 'utf8');
    expect(out.split('\n')[0]).toBe(await fs.realpath(workspaceRoot));
    expect(out).toContain('BOUNDARY_HOST=203.0.113.10');
    expect(out).toContain('BOUNDARY_USER=deploy');
    expect(out).toContain('BOUNDARY_SSH_TARGET=deploy@203.0.113.10');
    expect(out).toContain('BOUNDARY_WORKDIR=/home/deploy/app');
    expect(out).toContain('BOUNDARY_ENV=production');
    expect(out).toContain('fake-ssh deploy@203.0.113.10 docker ps');
    expect(out).not.toContain('BOUNDARY_SSH_IDENTITY');

    const wrapperPath = /BOUNDARY_SSH=(.*)/.exec(out)![1]!;
    expect(await fs.pathExists(wrapperPath)).toBe(false);
    expect(sshSpawn).toHaveBeenCalledTimes(1);
  });

  it('stops on a failing local step and still removes the ssh wrapper', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: '/home/deploy/app',
              steps: [
                { local: 'echo "$BOUNDARY_SSH" > wrapper.path; exit 4' },
                { run: 'should-not-run' },
              ],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'production', provider: 'vultr' })).rejects.toThrow(
      /exit code 4/
    );
    const wrapperPath = (await fs.readFile(path.join(workspaceRoot, 'wrapper.path'), 'utf8')).trim();
    expect(await fs.pathExists(wrapperPath)).toBe(false);
    expect(sshSpawn).not.toHaveBeenCalled();
  });

  it('dispatches ship-image with the resolved target, and dry-run only describes it', async () => {
    const step = { builtin: 'ship-image', image: 'app:latest', build: true };
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [step, { local: 'touch should-not-exist' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });
    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'production', provider: 'vultr', dryRun: true });
    expect(describeShipImagePlan).toHaveBeenCalledWith(step, workspaceRoot, []);
    expect(runShipImage).not.toHaveBeenCalled();
    expect(await fs.pathExists(path.join(workspaceRoot, 'should-not-exist'))).toBe(false);

    await runUpdate({ environment: 'production', provider: 'vultr' });
    expect(runShipImage).toHaveBeenCalledWith({
      step,
      workspaceRoot,
      host: '203.0.113.10',
      user: 'deploy',
      identity: undefined,
      sshOpts: expect.objectContaining({ batchMode: true }),
      secretSources: [],
    });
  });

  it('errors when lifecycle.update is missing', async () => {
    findInfrastructureConfig.mockResolvedValue({
      config: { infrastructure: {} },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await expect(
      runUpdate({
        environment: 'production',
        provider: 'vultr',
      })
    ).rejects.toThrow(/lifecycle\.update/);
  });

  it('injects ephemeral git HTTPS auth when token + scrubbed origin are present', async () => {
    loadUserDataEnvVars.mockResolvedValue({
      envVars: { sudo_username: 'deploy', github_access_token: 'ghs_test_token' },
      loadedFiles: [],
    });
    sshExec.mockImplementation(async (_host: string, _user: string, cmd: string) => {
      if (cmd.includes('git remote get-url') || cmd.includes('ORIGIN_URL=')) {
        return 'origin_scheme=https;origin_has_creds=no;origin_host=github.com;origin_hostpath=github.com/acme/app.git;cred_helper=;has_token_env=no;tty=no\n';
      }
      return '';
    });
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: {
            update: {
              workdir: { relative_to: 'github-clone' },
              steps: [{ script: './scripts/update.sh' }],
            },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({
      environment: 'production',
      provider: 'vultr',
    });

    const spawnCmd = sshSpawn.mock.calls[0]![2] as string;
    expect(spawnCmd).toContain('GIT_CONFIG_COUNT=1');
    expect(spawnCmd).toContain('x-access-token:ghs_test_token@github.com');
    expect(spawnCmd).toContain("GIT_CONFIG_VALUE_0='https://github.com/'");
    expect(spawnCmd).toContain('GIT_TERMINAL_PROMPT=0');
  });
});

describe('git HTTPS auth helpers', () => {
  it('parseHttpsGitHost extracts host and ignores embedded creds', async () => {
    const { parseHttpsGitHost } = await import('../src/commands/update');
    expect(parseHttpsGitHost('https://github.com/acme/app.git')).toBe('github.com');
    expect(parseHttpsGitHost('https://x-access-token:secret@github.com/acme/app.git')).toBe(
      'github.com'
    );
    expect(parseHttpsGitHost('git@github.com:acme/app.git')).toBeUndefined();
  });

  it('buildRemoteGitHttpsAuthEnv quotes insteadOf config', async () => {
    const { buildRemoteGitHttpsAuthEnv } = await import('../src/commands/update');
    const env = buildRemoteGitHttpsAuthEnv({
      token: 'ghs_abc',
      httpsHost: 'github.com',
    });
    expect(env).toContain('GIT_CONFIG_COUNT=1');
    expect(env).toContain("GIT_CONFIG_KEY_0='url.https://x-access-token:ghs_abc@github.com/.insteadOf'");
    expect(env).toContain("GIT_CONFIG_VALUE_0='https://github.com/'");
    expect(buildRemoteGitHttpsAuthEnv({ token: '', httpsHost: 'github.com' })).toBe('');
  });
});

describe('runUpdate github_deployment', () => {
  const ghConfig = {
    ref: 'origin/staging',
    environment_url: 'https://api.staging.example.com',
  };

  function mockRecipe(steps: unknown[], github_deployment: unknown = ghConfig) {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          lifecycle: { update: { workdir: '/home/deploy/app', steps, github_deployment } },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });
  }

  function statuses(): string[] {
    return postGithubDeploymentStatus.mock.calls.map((c) => (c[0] as { state: string }).state);
  }

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-update-gh-'));
    deploymentDir = path.join(workspaceRoot, '.boundary', 'staging', 'vultr');
    await fs.ensureDir(deploymentDir);
    await fs.ensureDir(path.join(workspaceRoot, 'scripts'));
    await fs.writeFile(path.join(workspaceRoot, 'scripts', 'update.sh'), 'echo hi\n');

    vi.clearAllMocks();
    sshExec.mockResolvedValue('');
    sshSpawn.mockResolvedValue(undefined);
    pushFileOverSsh.mockResolvedValue(undefined);
    resolvePublicIp.mockResolvedValue('203.0.113.10');
    pickSshUser.mockResolvedValue('deploy');
    buildUserCandidates.mockReturnValue(['deploy']);
    resolveIdentity.mockReturnValue(undefined);
    loadUserDataEnvVars.mockResolvedValue({ envVars: { sudo_username: 'deploy' }, loadedFiles: [] });
    extractUserDataSpecFromConfig.mockReturnValue({
      modules: ['github-clone'],
      options: { 'github-clone': { path: 'app', url: 'https://github.com/Owner/app.git' } },
    });
    loadGithubToken.mockReturnValue({ token: 'gh-token', source: '.env.github (GH_TOKEN)' });
    resolveDeploySha.mockResolvedValue(DEPLOY_SHA);
    createGithubDeployment.mockResolvedValue(42);
    postGithubDeploymentStatus.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('records in_progress then success for the resolved SHA, and exports BOUNDARY_DEPLOY_SHA', async () => {
    mockRecipe([{ run: 'echo "$BOUNDARY_DEPLOY_SHA"' }, { local: 'echo "$BOUNDARY_DEPLOY_SHA" > sha.out' }]);

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr' });

    expect(resolveDeploySha).toHaveBeenCalledWith('origin/staging', workspaceRoot);
    expect(createGithubDeployment).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'Owner/app',
        token: 'gh-token',
        sha: DEPLOY_SHA,
        environment: 'staging',
      })
    );
    expect(statuses()).toEqual(['in_progress', 'success']);
    expect(postGithubDeploymentStatus.mock.calls[1]![0]).toMatchObject({
      deploymentId: 42,
      environmentUrl: 'https://api.staging.example.com',
    });
    expect(String(sshSpawn.mock.calls[0]![2])).toContain(`BOUNDARY_DEPLOY_SHA='${DEPLOY_SHA}'`);
    expect((await fs.readFile(path.join(workspaceRoot, 'sha.out'), 'utf8')).trim()).toBe(DEPLOY_SHA);
  });

  it('records failure with the failed step when a step fails partway through', async () => {
    mockRecipe([{ run: 'ok' }, { script: './scripts/update.sh' }, { run: 'never' }]);
    sshSpawn.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('exit 1'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow('exit 1');

    expect(statuses()).toEqual(['in_progress', 'failure']);
    expect(postGithubDeploymentStatus.mock.calls[1]![0]).toMatchObject({
      description: 'Failed at step 2/3 (script ./scripts/update.sh)',
    });
    expect(sshSpawn).toHaveBeenCalledTimes(2);
  });

  it('records failure when the SSH connection fails', async () => {
    mockRecipe([{ run: 'ok' }]);
    pickSshUser.mockRejectedValueOnce(new Error('no user'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow('no user');
    expect(statuses()).toEqual(['in_progress', 'failure']);
    expect(postGithubDeploymentStatus.mock.calls[1]![0]).toMatchObject({
      description: 'Failed at SSH connection',
    });
  });

  it('stops before touching the server when the deployment cannot be created', async () => {
    mockRecipe([{ run: 'ok' }]);
    createGithubDeployment.mockRejectedValueOnce(new Error('commit is not on GitHub'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow(
      /not on GitHub/
    );
    expect(pickSshUser).not.toHaveBeenCalled();
    expect(sshSpawn).not.toHaveBeenCalled();
    expect(postGithubDeploymentStatus).not.toHaveBeenCalled();
  });

  it('still succeeds when the final status cannot be posted', async () => {
    mockRecipe([{ run: 'ok' }]);
    postGithubDeploymentStatus
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('GitHub down'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).resolves.toBeUndefined();
    expect(statuses()).toEqual(['in_progress', 'success']);
  });

  it('errors without a token or a repo, before anything else', async () => {
    mockRecipe([{ run: 'ok' }]);
    loadGithubToken.mockReturnValueOnce(undefined);
    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow(
      /needs a GitHub token: set GH_TOKEN in \.env\.github/
    );

    extractUserDataSpecFromConfig.mockReturnValue({ modules: [], options: {} });
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow(
      /github_deployment.repo is required/
    );
    expect(createGithubDeployment).not.toHaveBeenCalled();
  });

  it('dry-run resolves the SHA and checks access without creating anything', async () => {
    mockRecipe([{ run: 'ok' }], { ...ghConfig, repo: 'Other/repo' });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr', dryRun: true });

    expect(checkGithubRepoAccess).toHaveBeenCalledWith({ token: 'gh-token', repo: 'Other/repo' });
    expect(createGithubDeployment).not.toHaveBeenCalled();
    expect(postGithubDeploymentStatus).not.toHaveBeenCalled();
  });

  it('records error on Ctrl-C and exits 130', async () => {
    mockRecipe([{ run: 'long' }]);
    const listenersBefore = process.listenerCount('SIGINT');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let release!: () => void;
    sshSpawn.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
          process.emit('SIGINT');
        })
    );

    try {
      const { runUpdate } = await import('../src/commands/update');
      const run = runUpdate({ environment: 'staging', provider: 'vultr' });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(130));
      expect(statuses()).toEqual(['in_progress', 'error']);
      release();
      await run;
      // The final status was already posted; success is not posted over it.
      expect(statuses()).toEqual(['in_progress', 'error']);
      expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
    } finally {
      exit.mockRestore();
    }
  });
});


describe('runUpdate on a shared host', () => {
  function mockConfig(extra: Record<string, unknown>, update: Record<string, unknown> = {}) {
    findInfrastructureConfig.mockResolvedValue({
      config: {
        ...extra,
        infrastructure: {
          lifecycle: {
            update: { workdir: 'indexer', steps: [{ run: 'docker compose up -d' }], ...update },
          },
        },
      },
      path: path.join(workspaceRoot, 'infra.json'),
    });
  }

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-update-shared-'));
    deploymentDir = path.join(workspaceRoot, '.boundary', 'staging', 'vultr');
    await fs.ensureDir(deploymentDir);
    vi.clearAllMocks();
    otherProjects = [];
    sshSpawn.mockResolvedValue(undefined);
    resolvePublicIp.mockResolvedValue('203.0.113.10');
    pickSshUser.mockResolvedValue('deploy');
    buildUserCandidates.mockReturnValue(['deploy']);
    loadUserDataEnvVars.mockResolvedValue({ envVars: { sudo_username: 'deploy' }, loadedFiles: [] });
    extractUserDataSpecFromConfig.mockReturnValue(undefined as never);
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('records running then succeeded and exports other projects\' dirs', async () => {
    otherProjects = [
      { project: 'storefront', workdir: '/home/deploy/app', ports: [8080], environment: 'staging' },
    ];
    mockConfig({ attach_to: { project: 'storefront' } }, { ports: [8081] });

    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr', host: '198.51.100.7' });

    expect(resolvePublicIp).not.toHaveBeenCalled();
    expect(openHostSession).toHaveBeenCalledWith(
      expect.objectContaining({ host: '198.51.100.7', project: 'test-project', required: true })
    );
    const recorded = recordEntry.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(recorded.map((e) => e['status'])).toEqual(['running', 'succeeded']);
    expect(recorded[0]).toMatchObject({
      project: 'test-project',
      attached_to: 'storefront',
      workdir: '/home/deploy/indexer',
      ports: [8081],
      ssh_user: 'deploy',
    });
    const cmd = sshSpawn.mock.calls[0]![2] as string;
    expect(cmd).toContain("BOUNDARY_PROJECT_DIR_STOREFRONT='/home/deploy/app'");
    expect(cmd).toContain("BOUNDARY_PROJECT_DIR_TEST_PROJECT='/home/deploy/indexer'");
    expect(releaseLock).toHaveBeenCalled();
  });

  it('refuses to run steps that conflict with another project', async () => {
    otherProjects = [
      { project: 'storefront', workdir: '/home/deploy/indexer', ports: [8081], environment: 'staging' },
    ];
    mockConfig({}, { ports: [8081] });

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow(
      /overlaps storefront's workdir[\s\S]*port 8081 already used by storefront/
    );
    expect(sshSpawn).not.toHaveBeenCalled();
    expect(recordEntry).not.toHaveBeenCalled();
    expect(releaseLock).toHaveBeenCalled();
    expect(openHostSession).toHaveBeenCalledWith(expect.objectContaining({ required: false }));
  });

  it('records failed when a step fails', async () => {
    mockConfig({});
    sshSpawn.mockRejectedValueOnce(new Error('boom'));

    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow('boom');
    expect(recordEntry.mock.calls.map((c) => (c[0] as { status: string }).status)).toEqual([
      'running',
      'failed',
    ]);
    expect(releaseLock).toHaveBeenCalled();
  });

  it('passes --break-lock through', async () => {
    mockConfig({});
    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr', breakLock: true });
    expect(openHostSession).toHaveBeenCalledWith(expect.objectContaining({ breakLock: true }));
  });
});

describe('runUpdate deploy record', () => {
  const SHIP_SHA = 'c'.repeat(40);

  function mockRecipe(update: Record<string, unknown>) {
    findInfrastructureConfig.mockResolvedValue({
      config: { infrastructure: { lifecycle: { update: { workdir: '/home/deploy/app', ...update } } } },
      path: path.join(workspaceRoot, 'infra.json'),
    });
  }

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-update-rec-'));
    deploymentDir = path.join(workspaceRoot, '.boundary', 'staging', 'vultr');
    await fs.ensureDir(deploymentDir);

    vi.clearAllMocks();
    recorder.id = 'rec-1';
    startDeployRecord.mockImplementation(() => recorder);
    sshExec.mockResolvedValue('');
    sshSpawn.mockResolvedValue(undefined);
    resolvePublicIp.mockResolvedValue('203.0.113.10');
    pickSshUser.mockResolvedValue('deploy');
    buildUserCandidates.mockReturnValue(['deploy']);
    resolveIdentity.mockReturnValue(undefined);
    loadUserDataEnvVars.mockResolvedValue({ envVars: { sudo_username: 'deploy' }, loadedFiles: [] });
    extractUserDataSpecFromConfig.mockReturnValue({ modules: ['github-clone'], options: { 'github-clone': { path: 'app' } } });
    resolveShippedSha.mockResolvedValue({
      sha: SHIP_SHA,
      ref: 'HEAD',
      shaSource: 'ship_image',
      onRemote: false,
      repo: null,
      warnings: [],
    });
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('starts a record before the steps and finishes it as success', async () => {
    mockRecipe({ steps: [{ run: 'ok' }] });
    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr' });

    expect(startDeployRecord).toHaveBeenCalledTimes(1);
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({
      dbPath: path.join(workspaceRoot, '.boundary', 'boundary.db'),
      project: 'test-project',
      environment: 'staging',
      provider: 'vultr',
      command: 'update',
      resolved: expect.objectContaining({ sha: SHIP_SHA, shaSource: 'ship_image' }),
    });
    expect(recorder.finish.mock.calls).toEqual([['success']]);
  });

  it('finishes as failure when a step throws, and the error still propagates', async () => {
    mockRecipe({ steps: [{ run: 'boom' }] });
    sshSpawn.mockRejectedValueOnce(new Error('exit 1'));
    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).rejects.toThrow('exit 1');
    expect(recorder.finish.mock.calls).toEqual([['failure']]);
  });

  it('writes no record in a dry run', async () => {
    mockRecipe({ steps: [{ run: 'ok' }] });
    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr', dryRun: true });
    expect(startDeployRecord).not.toHaveBeenCalled();
  });

  it('exports BOUNDARY_DEPLOY_SHA without github_deployment', async () => {
    mockRecipe({ steps: [{ local: 'echo "$BOUNDARY_DEPLOY_SHA" > sha.out' }] });
    const { runUpdate } = await import('../src/commands/update');
    await runUpdate({ environment: 'staging', provider: 'vultr' });
    expect((await fs.readFile(path.join(workspaceRoot, 'sha.out'), 'utf8')).trim()).toBe(SHIP_SHA);
    expect(recordEntry.mock.calls[0]![0]).toMatchObject({ deploy_sha: SHIP_SHA });
  });

  it('still succeeds when the record could not be written', async () => {
    mockRecipe({ steps: [{ run: 'ok' }] });
    startDeployRecord.mockImplementation(() => ({ id: null, finish: vi.fn(), discard: vi.fn() }));
    const { runUpdate } = await import('../src/commands/update');
    await expect(runUpdate({ environment: 'staging', provider: 'vultr' })).resolves.toBeUndefined();
  });

  it('marks the record interrupted on Ctrl-C', async () => {
    mockRecipe({ steps: [{ run: 'long' }] });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let release!: () => void;
    sshSpawn.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
          process.emit('SIGINT');
        })
    );
    try {
      const { runUpdate } = await import('../src/commands/update');
      const run = runUpdate({ environment: 'staging', provider: 'vultr' });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(130));
      expect(recorder.finish.mock.calls[0]).toEqual(['interrupted']);
      release();
      await run;
    } finally {
      exit.mockRestore();
    }
  });
});
