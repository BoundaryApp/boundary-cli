import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DeployManager } from '../src/commands/deploy';

vi.mock('../src/utils/ssh-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssh-target')>()),
  resolvePublicIp: vi.fn().mockResolvedValue('203.0.113.10'),
}));

vi.mock('../src/utils/user-data-substitution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/user-data-substitution')>()),
  loadUserDataEnvVars: vi.fn().mockResolvedValue({
    envVars: { sudo_username: 'deployer', sudo_password: 'not-used' },
    envFilePath: '/workspace/.env.user_data',
  }),
}));

describe('deploy postflight SSH user', () => {
  let manager: DeployManager;
  let waitForSsh: ReturnType<typeof vi.fn>;
  let monitorCloudInit: ReturnType<typeof vi.fn>;
  const options = {
    project: 'demo',
    environment: 'production',
    provider: 'vultr',
    workingDir: '/tmp/demo-deploy',
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    manager = new DeployManager();
    waitForSsh = vi.fn().mockResolvedValue(undefined);
    monitorCloudInit = vi.fn().mockResolvedValue(undefined);
    Object.assign(manager as any, { waitForSsh, monitorCloudInit });
  });

  it('connects as sudo_username first, with key auth only', async () => {
    await (manager as any).runPostflightChecks(options, null);

    expect(waitForSsh).toHaveBeenCalledTimes(1);
    expect(waitForSsh).toHaveBeenCalledWith('203.0.113.10', 'deployer');
    expect(monitorCloudInit).toHaveBeenCalledWith('203.0.113.10', 'deployer');
  });

  it('falls back to root, then ubuntu', async () => {
    waitForSsh.mockRejectedValueOnce(new Error('denied')).mockRejectedValueOnce(new Error('denied'));

    await (manager as any).runPostflightChecks(options, null);

    expect(waitForSsh.mock.calls.map((c) => c[1])).toEqual(['deployer', 'root', 'ubuntu']);
    expect(monitorCloudInit).toHaveBeenCalledWith('203.0.113.10', 'ubuntu');
  });

  it('fails naming every user it tried', async () => {
    waitForSsh.mockRejectedValue(new Error('denied'));

    await expect((manager as any).runPostflightChecks(options, null)).rejects.toThrow(
      'SSH connection failed for all usernames: deployer, root, ubuntu'
    );
    expect(monitorCloudInit).not.toHaveBeenCalled();
  });
});
