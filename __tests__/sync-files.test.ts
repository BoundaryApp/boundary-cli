import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  MAX_SYNC_FILE_BYTES,
  resolveUserDataFilesForSync,
  UserDataFilesError,
} from '../src/utils/user-data-files';
import { buildRemoteTarget, buildSshBaseArgs } from '../src/utils/ssh-remote';

describe('resolveUserDataFilesForSync', () => {
  let workspaceRoot: string;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-sync-'));
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('resolves absolute destinations with env expansion', async () => {
    await fs.writeFile(path.join(workspaceRoot, 'app.env'), 'X=1\n');
    const resolved = await resolveUserDataFilesForSync({
      files: [
        {
          source: './app.env',
          destination: '/home/${sudo_username}/app/.env',
          mode: '0600',
        },
      ],
      workspaceRoot,
      envVars: { sudo_username: 'deploy' },
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.destination).toBe('/home/deploy/app/.env');
    expect(resolved[0]!.mode).toBe('0600');
    expect(resolved[0]!.owner).toBe('deploy');
    expect(resolved[0]!.size).toBeGreaterThan(0);
    expect(resolved[0]!).not.toHaveProperty('content');
  });

  it('resolves relative_to github-clone', async () => {
    await fs.writeFile(path.join(workspaceRoot, '.django'), 'SECRET=1\n');
    const resolved = await resolveUserDataFilesForSync({
      files: [
        {
          source: './.django',
          destination: '.compose/.production/.django',
          relative_to: 'github-clone',
        },
      ],
      workspaceRoot,
      envVars: { sudo_username: 'ubuntu' },
      githubClonePath: 'app',
    });
    expect(resolved[0]!.destination).toBe(
      '/home/ubuntu/app/.compose/.production/.django'
    );
  });

  it('rejects missing source', async () => {
    await expect(
      resolveUserDataFilesForSync({
        files: [{ source: './missing', destination: '/tmp/x' }],
        workspaceRoot,
        envVars: {},
      })
    ).rejects.toThrow(UserDataFilesError);
  });

  it('rejects files over sync size limit', async () => {
    const big = Buffer.alloc(MAX_SYNC_FILE_BYTES + 1, 0x61);
    await fs.writeFile(path.join(workspaceRoot, 'big.bin'), big);
    await expect(
      resolveUserDataFilesForSync({
        files: [{ source: './big.bin', destination: '/tmp/big.bin' }],
        workspaceRoot,
        envVars: {},
      })
    ).rejects.toThrow(/sync limit/);
  });
});

describe('ssh-remote helpers', () => {
  it('buildSshBaseArgs includes BatchMode and ConnectTimeout by default', () => {
    const args = buildSshBaseArgs();
    expect(args).toEqual(
      expect.arrayContaining(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'])
    );
    expect(args).not.toContain('-i');
  });

  it('buildSshBaseArgs adds identity when provided', () => {
    const args = buildSshBaseArgs({ identity: '/tmp/id_test', connectTimeout: 30 });
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('/tmp/id_test');
    expect(args).toContain('ConnectTimeout=30');
  });

  it('buildSshBaseArgs can disable BatchMode', () => {
    const args = buildSshBaseArgs({ batchMode: false });
    expect(args.join(' ')).not.toContain('BatchMode=yes');
  });

  it('buildRemoteTarget formats user@host and user@host:path', () => {
    expect(buildRemoteTarget('u', '1.2.3.4')).toBe('u@1.2.3.4');
    expect(buildRemoteTarget('u', '1.2.3.4', '/tmp/a')).toBe('u@1.2.3.4:/tmp/a');
  });
});

describe('ssh-remote exec wrappers', () => {
  it('probeSsh and sshExec call execFile with expected args', async () => {
    const execFileMock = vi.fn(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        callback?: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        const cb =
          typeof _opts === 'function'
            ? (_opts as (err: Error | null, stdout: string, stderr: string) => void)
            : callback;
        cb?.(null, '', '');
        return {} as never;
      }
    );

    vi.doMock('child_process', () => ({
      execFile: execFileMock,
      spawn: vi.fn(),
    }));

    vi.resetModules();
    const sshRemote = await import('../src/utils/ssh-remote.ts');

    await sshRemote.probeSsh('10.0.0.1', 'ubuntu', { identity: '/key' });
    await sshRemote.sshExec('10.0.0.1', 'ubuntu', 'mkdir -p /tmp/x', {
      identity: '/key',
    });

    const sshCalls = execFileMock.mock.calls.filter((c) => c[0] === 'ssh');
    expect(sshCalls.length).toBe(2);
    expect(sshCalls[0]![1]).toEqual(
      expect.arrayContaining(['-i', '/key', 'ubuntu@10.0.0.1', 'true'])
    );
    expect(sshCalls[1]![1]).toEqual(
      expect.arrayContaining(['-i', '/key', 'ubuntu@10.0.0.1', "bash -c 'mkdir -p /tmp/x'"])
    );

    vi.doUnmock('child_process');
    vi.resetModules();
  });

  it('sshSpawn resolves on exit 0 and rejects on non-zero', async () => {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const spawnMock = vi.fn(() => ({
      on: (event: string, cb: (...args: unknown[]) => void) => {
        (handlers[event] ??= []).push(cb);
      },
    }));

    vi.doMock('child_process', () => ({
      execFile: vi.fn(),
      spawn: spawnMock,
    }));

    vi.resetModules();
    const { sshSpawn } = await import('../src/utils/ssh-remote.ts');

    const okPromise = sshSpawn('10.0.0.1', 'ubuntu', 'true', { identity: '/key' });
    expect(spawnMock).toHaveBeenCalledWith(
      'ssh',
      expect.arrayContaining(['-i', '/key', 'ubuntu@10.0.0.1', "bash -c 'true'"]),
      { stdio: ['inherit', 'inherit', 'inherit'] }
    );
    handlers['close']!.forEach((cb) => cb(0, null));
    await expect(okPromise).resolves.toBeUndefined();

    const failPromise = sshSpawn('10.0.0.1', 'ubuntu', 'false');
    handlers['close']!.forEach((cb) => cb(7, null));
    await expect(failPromise).rejects.toThrow(/exit code 7/);

    vi.doUnmock('child_process');
    vi.resetModules();
  });
});
