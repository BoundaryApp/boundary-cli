import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { tmpdir } from 'os';

const recorder = { id: 'rec-1' as string | null, finish: vi.fn(), discard: vi.fn() };
const startDeployRecord = vi.fn(() => recorder);
vi.mock('../src/utils/deploy-recorder', () => ({
  startDeployRecord: (...args: unknown[]) => startDeployRecord(...args),
}));

const CLONE_SHA = 'c'.repeat(40);
const resolveShippedSha = vi.fn();
vi.mock('../src/utils/deploy-sha', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/deploy-sha')>('../src/utils/deploy-sha');
  return { ...actual, resolveShippedSha: (...args: unknown[]) => resolveShippedSha(...args) };
});

const findInfrastructureConfig = vi.fn();
vi.mock('../src/utils/config-loader', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/config-loader')>('../src/utils/config-loader');
  return { ...actual, findInfrastructureConfig: (...args: unknown[]) => findInfrastructureConfig(...args) };
});

vi.mock('../src/utils/attach', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/attach')>('../src/utils/attach');
  return { ...actual, assertWorkspaceNotAttached: async () => undefined };
});

import { DeployManager, DeploymentCancelledError, type DeployOptions } from '../src/commands/deploy';
import { ProjectsManager } from '../src/commands/projects';
import { setWorkspaceRoot } from '../src/utils/paths';

const STUBBED = [
  'validateDeployment',
  'checkPrerequisites',
  'sourceCredentials',
  'preflightCheck',
  'validateTemplateVariables',
  'convertConfig',
  'enforceDomainOwnership',
  'checkDnsRecords',
  'createDeploymentRecord',
  'executeDeployment',
  'deliverBootFiles',
  'syncEmailAllowlist',
  'runPostflightChecks',
  'updateDeploymentStatus',
  'cleanupFailedDeployment',
] as const;

describe('DeployManager.deploy deploy record', () => {
  let workspaceRoot: string;
  let manager: DeployManager;
  let stubs: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(tmpdir(), 'boundary-deploy-record-'));
    setWorkspaceRoot(workspaceRoot);
    vi.clearAllMocks();
    startDeployRecord.mockImplementation(() => recorder);
    resolveShippedSha.mockResolvedValue({
      sha: CLONE_SHA,
      ref: 'main',
      shaSource: 'github_clone_branch',
      onRemote: true,
      repo: 'acme/api',
      warnings: [],
    });
    findInfrastructureConfig.mockResolvedValue({
      config: {
        infrastructure: {
          initialization: {
            user_data: {
              modules: ['github-clone'],
              options: { 'github-clone': { url: 'https://github.com/acme/api.git', branch: 'main' } },
            },
          },
        },
      },
    });
    vi.spyOn(ProjectsManager.prototype, 'discoverProjects').mockResolvedValue([]);
    manager = new DeployManager();
    stubs = {};
    for (const name of STUBBED) {
      stubs[name] = vi.spyOn(manager as never, name as never).mockResolvedValue(
        (name === 'checkDnsRecords' ? false : name === 'createDeploymentRecord' ? 'dep-1' : undefined) as never
      ) as unknown as ReturnType<typeof vi.fn>;
    }
    // executeDeployment sets this after reading the plan; a new server by default.
    stubs['executeDeployment']!.mockImplementation(async () => {
      (manager as unknown as { planCreatesServer: boolean | null }).planCreatesServer = true;
    });
    vi.spyOn(manager as never, 'showDeploymentOptions' as never).mockReturnValue(undefined as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(workspaceRoot);
  });

  const options = (over: Partial<DeployOptions> = {}): DeployOptions => ({
    project: 'api',
    provider: 'vultr',
    environment: 'staging',
    workingDir: path.join(workspaceRoot, '.boundary', 'staging', 'vultr'),
    ...over,
  });

  it('records the clone branch head and finishes as success', async () => {
    await manager.deploy(options());
    expect(resolveShippedSha).toHaveBeenCalledWith(
      { cloneUrl: 'https://github.com/acme/api.git', cloneBranch: 'main' },
      workspaceRoot
    );
    expect(startDeployRecord).toHaveBeenCalledTimes(1);
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({
      project: 'api',
      environment: 'staging',
      provider: 'vultr',
      command: 'deploy',
      dbPath: path.join(workspaceRoot, '.boundary', 'boundary.db'),
      resolved: expect.objectContaining({ sha: CLONE_SHA }),
    });
    expect(recorder.finish.mock.calls).toEqual([['success']]);
  });

  it('discards the record when the plan keeps the existing server', async () => {
    stubs['executeDeployment']!.mockImplementationOnce(async () => {
      (manager as unknown as { planCreatesServer: boolean | null }).planCreatesServer = false;
    });
    await manager.deploy(options());
    expect(recorder.discard).toHaveBeenCalledTimes(1);
    expect(recorder.finish).not.toHaveBeenCalled();
  });

  it('discards the record when the deploy fails before a plan creates a server', async () => {
    stubs['executeDeployment']!.mockRejectedValueOnce(new Error('terraform init failed'));
    await expect(manager.deploy(options())).rejects.toThrow('terraform init failed');
    expect(recorder.discard).toHaveBeenCalledTimes(1);
    expect(recorder.finish).not.toHaveBeenCalled();
  });

  it('writes no record for --dry-run or --generate-only', async () => {
    await manager.deploy(options({ dryRun: true }));
    await manager.deploy(options({ generateOnly: true }));
    expect(startDeployRecord).not.toHaveBeenCalled();
  });

  it('writes no record when recordDeploy is false', async () => {
    await manager.deploy(options({ recordDeploy: false }));
    expect(startDeployRecord).not.toHaveBeenCalled();
  });

  it('discards the record when the user cancels after the plan', async () => {
    stubs['executeDeployment']!.mockRejectedValueOnce(new DeploymentCancelledError());
    await manager.deploy(options());
    expect(recorder.discard).toHaveBeenCalledTimes(1);
    expect(recorder.finish).not.toHaveBeenCalled();
  });

  it('finishes as failure when the deploy fails after planning a new server, and rethrows', async () => {
    stubs['executeDeployment']!.mockImplementationOnce(async () => {
      (manager as unknown as { planCreatesServer: boolean | null }).planCreatesServer = true;
      throw new Error('apply failed');
    });
    await expect(manager.deploy(options())).rejects.toThrow('apply failed');
    expect(recorder.finish.mock.calls).toEqual([['failure']]);
  });

  it('a config that cannot be read records no commit and the deploy goes on', async () => {
    findInfrastructureConfig.mockRejectedValueOnce(new Error('bad json'));
    await manager.deploy(options());
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({ resolved: expect.objectContaining({ sha: null }) });
    expect(recorder.finish.mock.calls).toEqual([['success']]);
  });
});
