import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PassThrough } from 'stream';
import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

type LocalExecModule = typeof import('../src/utils/local-exec');

/** Fake docker state; git/tar run for real so git exports are exercised. */
const docker = {
  plugins: 'buildx compose',
  imagePlatform: 'linux/amd64' as string | null,
  /** Snapshot of the build cwd's files, taken when docker build runs. */
  buildCwdFiles: [] as string[],
};

let actual: LocalExecModule;

const localSpawn = vi.fn(async (cmd: string, args: string[], opts?: { cwd?: string }) => {
  if (cmd !== 'docker') {
    return actual.localSpawn(cmd, args, opts);
  }
  if (args[0] === 'build' && opts?.cwd) {
    docker.buildCwdFiles = (await fs.readdir(opts.cwd)).sort();
  }
  return undefined;
});
const localExec = vi.fn(async (cmd: string, args: string[], opts?: { cwd?: string }) => {
  if (cmd !== 'docker') {
    return actual.localExec(cmd, args, opts);
  }
  if (args[0] === 'info') {
    return `${docker.plugins}\n`;
  }
  if (args[0] === 'image') {
    if (!docker.imagePlatform) {
      throw new Error('No such image');
    }
    return `${docker.imagePlatform}\n`;
  }
  return '';
});
const localSpawnStdout = vi.fn();
const sshExec = vi.fn(async () => 'linux/amd64\n');
const sshSpawnWithInput = vi.fn(
  async (_h: string, _u: string, _c: string, input: NodeJS.ReadableStream) => {
    // Drain the gzip stream so the pipeline completes like a real ssh would.
    for await (const _chunk of input as AsyncIterable<unknown>) {
      // discard
    }
  }
);

vi.mock('../src/utils/local-exec', async () => {
  actual = await vi.importActual<LocalExecModule>('../src/utils/local-exec');
  return { localSpawn, localExec, localSpawnStdout };
});

vi.mock('../src/utils/ssh-remote', () => ({
  sshExec,
  sshSpawnWithInput,
}));

const {
  buildDockerBuildArgs,
  buildPusshArgs,
  platformsMatch,
  isPusshAvailable,
  resolveShipMethod,
  runShipImage,
  describeShipImagePlan,
  REMOTE_LOAD_COMMAND,
} = await import('../src/utils/ship-image');
const { LifecycleUpdateError } = await import('../src/utils/lifecycle-update');

function fakeSave(data = 'image-tar-bytes') {
  const stdout = new PassThrough();
  stdout.end(data);
  return { stdout, done: Promise.resolve() };
}

let ws: string;
const target = { host: '203.0.113.10', user: 'deploy', sshOpts: {} };

async function write(rel: string, contents = 'x') {
  await fs.ensureDir(path.dirname(path.join(ws, rel)));
  await fs.writeFile(path.join(ws, rel), contents);
}

function git(...args: string[]) {
  execFileSync('git', ['-C', ws, ...args], { stdio: 'ignore' });
}

beforeEach(async () => {
  vi.clearAllMocks();
  ws = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ship-'));
  await write('Dockerfile', 'FROM scratch\nCOPY . /app\n');
  await write('app.py');
  docker.plugins = 'buildx compose';
  docker.imagePlatform = 'linux/amd64';
  docker.buildCwdFiles = [];
  localSpawnStdout.mockImplementation(() => fakeSave());
  sshExec.mockResolvedValue('linux/amd64\n');
});

afterEach(async () => {
  await fs.remove(ws);
});

describe('ship-image helpers', () => {
  it('builds docker build args with platform, dockerfile, target, and build args', () => {
    expect(buildDockerBuildArgs({ builtin: 'ship-image', image: 'app:1', build: true }, 'linux/amd64'))
      .toEqual(['build', '--platform', 'linux/amd64', '--load', '-t', 'app:1', '.']);
    expect(
      buildDockerBuildArgs(
        {
          builtin: 'ship-image',
          image: 'api:1',
          build: { context: 'api', dockerfile: 'api/Dockerfile', target: 'prod', args: { A: '1' } },
        },
        'linux/arm64'
      )
    ).toEqual([
      'build', '--platform', 'linux/arm64', '--load', '-t', 'api:1',
      '-f', 'api/Dockerfile', '--target', 'prod', '--build-arg', 'A=1', 'api',
    ]);
  });

  it('builds pussh args with optional identity', () => {
    expect(buildPusshArgs({ image: 'a:1', host: 'h', user: 'u' })).toEqual(['pussh', 'a:1', 'u@h']);
    expect(buildPusshArgs({ image: 'a:1', host: 'h', user: 'u', identity: '/k' })).toEqual([
      'pussh', '-i', '/k', 'a:1', 'u@h',
    ]);
  });

  it('compares platforms on os/arch only', () => {
    expect(platformsMatch('linux/arm/v7', 'linux/arm')).toBe(true);
    expect(platformsMatch('linux/arm64', 'linux/amd64')).toBe(false);
  });
});

describe('pussh detection', () => {
  it('reads the plugin list from docker info instead of trusting --help', async () => {
    expect(await isPusshAvailable()).toBe(false);
    docker.plugins = 'buildx pussh compose';
    expect(await isPusshAvailable()).toBe(true);
    expect(localExec).toHaveBeenCalledWith('docker', [
      'info', '--format', '{{range .ClientInfo.Plugins}}{{.Name}} {{end}}',
    ]);
  });

  it('auto falls back to save-load when pussh is missing or docker info fails', async () => {
    expect(await resolveShipMethod({ builtin: 'ship-image', image: 'a' })).toBe('save-load');
    localExec.mockRejectedValueOnce(new Error('daemon down'));
    expect(await resolveShipMethod({ builtin: 'ship-image', image: 'a' })).toBe('save-load');
    docker.plugins = 'pussh';
    expect(await resolveShipMethod({ builtin: 'ship-image', image: 'a' })).toBe('pussh');
  });

  it('explicit method skips detection', async () => {
    expect(await resolveShipMethod({ builtin: 'ship-image', image: 'a', method: 'save-load' })).toBe(
      'save-load'
    );
    expect(localExec).not.toHaveBeenCalled();
  });
});

describe('runShipImage', () => {
  it('probes server platform, builds for it, and streams save/load over ssh', async () => {
    sshExec.mockResolvedValueOnce('linux/arm64\n');
    await runShipImage({ ...target, workspaceRoot: ws, step: { builtin: 'ship-image', image: 'app:1', build: true } });

    expect(sshExec.mock.calls[0]![2]).toContain('docker version');
    expect(localSpawn).toHaveBeenCalledWith(
      'docker',
      ['build', '--platform', 'linux/arm64', '--load', '-t', 'app:1', '.'],
      { cwd: ws }
    );
    expect(localSpawnStdout).toHaveBeenCalledWith('docker', ['save', 'app:1'], { cwd: ws });
    expect(sshSpawnWithInput).toHaveBeenCalledWith(
      '203.0.113.10',
      'deploy',
      REMOTE_LOAD_COMMAND,
      expect.anything(),
      {}
    );
  });

  it('uses explicit platform without probing the server', async () => {
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'app:1', build: true, platform: 'linux/amd64' },
    });
    expect(sshExec).not.toHaveBeenCalled();
  });

  it('ships with pussh when the plugin is installed', async () => {
    docker.plugins = 'buildx pussh';
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      identity: '/k',
      step: { builtin: 'ship-image', image: 'app:1', build: true },
    });
    expect(localSpawn).toHaveBeenLastCalledWith(
      'docker',
      ['pussh', '-i', '/k', 'app:1', 'deploy@203.0.113.10'],
      { cwd: ws }
    );
    expect(sshSpawnWithInput).not.toHaveBeenCalled();
  });

  it('rejects a prebuilt image for the wrong platform', async () => {
    docker.imagePlatform = 'linux/arm64';
    await expect(
      runShipImage({ ...target, workspaceRoot: ws, step: { builtin: 'ship-image', image: 'app:1' } })
    ).rejects.toThrow(/linux\/arm64 but the server needs linux\/amd64/);
    expect(localSpawnStdout).not.toHaveBeenCalled();
  });

  it('reports a missing prebuilt image', async () => {
    docker.imagePlatform = null;
    await expect(
      runShipImage({ ...target, workspaceRoot: ws, step: { builtin: 'ship-image', image: 'app:1' } })
    ).rejects.toThrow(LifecycleUpdateError);
  });

  it('explains a docker probe failure', async () => {
    sshExec.mockRejectedValueOnce(new Error('permission denied'));
    await expect(
      runShipImage({ ...target, workspaceRoot: ws, step: { builtin: 'ship-image', image: 'app:1', build: true } })
    ).rejects.toThrow(/docker group/);
  });

  it('fails when docker save fails', async () => {
    localSpawnStdout.mockImplementation(() => {
      const stdout = new PassThrough();
      stdout.end();
      return { stdout, done: Promise.reject(new Error('Local command failed (docker): exit code 1')) };
    });
    await expect(
      runShipImage({ ...target, workspaceRoot: ws, step: { builtin: 'ship-image', image: 'app:1', build: true } })
    ).rejects.toThrow(/exit code 1/);
  });
});

describe('build context secrets preflight', () => {
  beforeEach(async () => {
    await write('.env.hetzner', 'HCLOUD_TOKEN=secret');
    await write('.env.user_data', 'github_access_token=ghp_secret');
    await write('.boundary/production/hetzner/terraform.tfvars', 'token = "secret"');
    await write('config/django.env', 'SECRET_KEY=x');
    await write('.dockerignore', '.envs/\n');
  });

  it('refuses to build a working tree whose context leaks secrets, before docker runs', async () => {
    const err = await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'app:1', build: true },
      secretSources: ['config/django.env'],
    }).catch((e: unknown) => e as Error);

    expect(err).toBeInstanceOf(LifecycleUpdateError);
    expect(err.message).toContain('.boundary/');
    expect(err.message).toContain('.env.hetzner');
    expect(err.message).toContain('.env.user_data');
    expect(err.message).toContain('config/django.env');
    expect(err.message).toContain('"from": "git"');
    expect(localSpawn).not.toHaveBeenCalledWith('docker', expect.anything(), expect.anything());
  });

  it('builds once .dockerignore excludes them', async () => {
    await write('.dockerignore', '.env*\n.boundary\nconfig/django.env\n');
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'app:1', build: true },
      secretSources: ['config/django.env'],
    });
    expect(localSpawn.mock.calls.some((c) => c[0] === 'docker' && c[1][0] === 'build')).toBe(true);
  });

  it('only checks files inside the build context', async () => {
    await write('api/Dockerfile', 'FROM scratch\n');
    await write('api/main.py');
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'api:1', build: { context: 'api', dockerfile: 'api/Dockerfile' } },
      secretSources: ['config/django.env'],
    });
    expect(docker.buildCwdFiles).toContain('api');
  });

  it('dry-run fails the same way without running docker build', async () => {
    await expect(
      describeShipImagePlan({ builtin: 'ship-image', image: 'app:1', build: true }, ws)
    ).rejects.toThrow(/\.env\.hetzner/);
    expect(localSpawn).not.toHaveBeenCalled();
    expect(sshExec).not.toHaveBeenCalled();
  });
});

describe('build from git', () => {
  beforeEach(async () => {
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    await write('.gitignore', '.env*\n.boundary/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    await write('.env.hetzner', 'HCLOUD_TOKEN=secret');
    await write('.boundary/boundary.db');
    await write('untracked.txt');
  });

  it('builds a clean export of HEAD and removes it afterwards', async () => {
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'app:1', build: { from: 'git' } },
    });
    expect(docker.buildCwdFiles).toEqual(['.gitignore', 'Dockerfile', 'app.py']);
    const buildCwd = localSpawn.mock.calls.find((c) => c[0] === 'docker' && c[1][0] === 'build')![2]!
      .cwd!;
    expect(buildCwd).toContain('boundary-build-');
    expect(await fs.pathExists(buildCwd)).toBe(false);
  });

  it('exports the requested ref, not the working tree', async () => {
    git('tag', 'v1');
    await write('app2.py');
    git('add', 'app2.py');
    git('commit', '-q', '-m', 'two');
    await runShipImage({
      ...target,
      workspaceRoot: ws,
      step: { builtin: 'ship-image', image: 'app:1', build: { from: 'git', ref: 'v1' } },
    });
    expect(docker.buildCwdFiles).not.toContain('app2.py');
  });

  it('keeps the workspace position when the workspace is a repo subdirectory', async () => {
    await write('svc/Dockerfile', 'FROM scratch\n');
    await write('svc/main.py');
    git('add', 'svc');
    git('commit', '-q', '-m', 'svc');
    await runShipImage({
      ...target,
      workspaceRoot: path.join(ws, 'svc'),
      step: { builtin: 'ship-image', image: 'svc:1', build: { from: 'git' } },
    });
    expect(docker.buildCwdFiles).toEqual(['Dockerfile', 'main.py']);
  });

  it('still runs the preflight on committed secrets', async () => {
    await write('prod.tfvars', 'token = "x"');
    git('add', 'prod.tfvars');
    git('commit', '-q', '-m', 'oops');
    await expect(
      runShipImage({
        ...target,
        workspaceRoot: ws,
        step: { builtin: 'ship-image', image: 'app:1', build: { from: 'git' } },
      })
    ).rejects.toThrow(/prod\.tfvars/);
  });

  it('reports an unknown ref clearly', async () => {
    await expect(
      runShipImage({
        ...target,
        workspaceRoot: ws,
        step: { builtin: 'ship-image', image: 'app:1', build: { from: 'git', ref: 'nope' } },
      })
    ).rejects.toThrow(/could not resolve ref "nope"/);
  });
});
