import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { PassThrough } from 'stream';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  bashCommand,
  buildSshBaseArgs,
  buildSshWrapperScript,
  opensshSupportsMultiplexing,
  pushFileOverSsh,
  resetSshControlDirForTests,
  sshExec,
  sshSpawnWithInput,
  sshStream,
} from '../src/utils/ssh-remote';
import { lastOutputLine } from '../src/utils/lifecycle-update';
import { hostInventoryScript } from '../src/utils/host-inventory';

const hasFish = spawnSync('fish', ['--version']).status === 0;
const loginShells = ['sh', ...(hasFish ? ['fish --no-config'] : [])];

describe.each(loginShells)('remote commands under a noisy %s login shell', (loginShell) => {
  let dir: string;
  let originalPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-login-shell-'));
    // Fake ssh: like sshd, print startup-file noise, then hand the command string
    // to the login shell with -c.
    await fs.writeFile(
      path.join(dir, 'ssh'),
      '#!/bin/sh\nfor last; do :; done\necho "Welcome to the login shell"\nexec $FAKE_LOGIN_SHELL -c "$last"\n',
      { mode: 0o755 }
    );
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}:${originalPath ?? ''}`;
    process.env['FAKE_LOGIN_SHELL'] = loginShell;
  });

  afterEach(async () => {
    process.env['PATH'] = originalPath;
    delete process.env['FAKE_LOGIN_SHELL'];
    await fs.remove(dir);
  });

  it('runs POSIX syntax, quotes and backslashes through bash unchanged', async () => {
    const command = String.raw`export A='x y' && for s in a b; do printf '%s\\n' "$A-$s"; done && echo 'it'\''s' && echo trail\\`;
    const out = await sshExec('h', 'u', command);
    expect(out).toBe('Welcome to the login shell\nx y-a\\nx y-b\\nit\'s\ntrail\\\n');
  });

  it('hands bash the host inventory script byte for byte', async () => {
    // A fish root shell broke on this script (nested quotes, awk programs, $(...)); a quoted
    // heredoc echoes it back without running it.
    const script = hostInventoryScript();
    const out = await sshExec('h', 'u', `cat <<'END_OF_SCRIPT'\n${script}\nEND_OF_SCRIPT`);
    expect(out).toBe(`Welcome to the login shell\n${script}\n`);
  });

  it('reports the exit code and stderr, not the encoded command line', async () => {
    const err = await sshExec('h', 'u', "echo 'boom' >&2; exit 3").catch((e: Error) => e);
    expect((err as Error).message).toBe('SSH command failed on u@h: exit code 3\nboom');
  });

  it('pushFileOverSsh writes exact bytes, creates the directory and sets the mode', async () => {
    const local = path.join(dir, 'local.bin');
    const bytes = Buffer.from([0, 1, 2, 255, 10, 13, 39, 92]);
    await fs.writeFile(local, bytes);
    const remote = path.join(dir, "it's here", 'nested', 'app.env');

    await pushFileOverSsh({ localPath: local, host: 'h', user: 'u', remotePath: remote, mode: '0640' });

    expect(await fs.readFile(remote)).toEqual(bytes);
    expect((await fs.stat(remote)).mode & 0o777).toBe(0o640);
    expect(await fs.readdir(path.dirname(remote))).toEqual(['app.env']);
  });

  describe('when the destination directory is not writable (created by root at boot)', () => {
    let lockedDir: string;
    let local: string;

    beforeEach(async () => {
      lockedDir = path.join(dir, '.envs');
      await fs.mkdir(lockedDir);
      local = path.join(dir, 'local.env');
      await fs.writeFile(local, 'NEW=1\n');
    });

    afterEach(async () => {
      await fs.chmod(lockedDir, 0o755);
    });

    it('overwrites a writable existing file in place', async () => {
      const remote = path.join(lockedDir, '.env');
      await fs.writeFile(remote, 'OLD=1\nMUCH_LONGER_OLD_CONTENT=1\n', { mode: 0o644 });
      await fs.chmod(lockedDir, 0o555);

      await pushFileOverSsh({ localPath: local, host: 'h', user: 'u', remotePath: remote, mode: '0600' });

      expect(await fs.readFile(remote, 'utf8')).toBe('NEW=1\n');
      expect((await fs.stat(remote)).mode & 0o777).toBe(0o600);
      expect(await fs.readdir(lockedDir)).toEqual(['.env']);
    });

    it('fails when the file does not exist yet', async () => {
      await fs.chmod(lockedDir, 0o555);
      await expect(
        pushFileOverSsh({
          localPath: local,
          host: 'h',
          user: 'u',
          remotePath: path.join(lockedDir, '.env'),
          mode: '0600',
        })
      ).rejects.toThrow(/Upload failed .*exit code 1/);
    });
  });
});

describe('lastOutputLine', () => {
  it('skips login-shell noise printed before the command output', () => {
    expect(lastOutputLine('Welcome to fish shell on web-1!\nType sysinfo\nlinux/amd64\n')).toBe(
      'linux/amd64'
    );
    expect(lastOutputLine('linux/arm64\n')).toBe('linux/arm64');
  });
});

describe('bashCommand', () => {
  it('wraps a plain command in bash -c', () => {
    expect(bashCommand('docker ps')).toBe("bash -c 'docker ps'");
  });

  it('sends anything beyond plain words base64-encoded, so the login shell sees no quotes or backslashes', () => {
    const wrapped = bashCommand(String.raw`echo 'a\b' "$(uname)"`);
    expect(wrapped).toMatch(/^bash -c 'eval "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 -d\)"'$/);
    const encoded = wrapped.match(/printf %s (\S+)/)![1]!;
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(String.raw`echo 'a\b' "$(uname)"`);
  });
});

describe('ssh helpers with a fake ssh binary', () => {
  let dir: string;
  let originalPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-fake-ssh-'));
    // Fake ssh: print one arg per line, then echo stdin to stdout.
    await fs.writeFile(
      path.join(dir, 'ssh'),
      '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\ncat > "$(dirname "$0")/stdin.out"\n',
      { mode: 0o755 }
    );
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}:${originalPath ?? ''}`;
  });

  afterEach(async () => {
    process.env['PATH'] = originalPath;
    await fs.remove(dir);
  });

  it('wrapper passes boundary options, target, and caller args intact', async () => {
    const wrapper = path.join(dir, 'wrapper');
    await fs.writeFile(
      wrapper,
      buildSshWrapperScript('203.0.113.10', 'deploy', { identity: '/keys/my key' }),
      { mode: 0o700 }
    );
    const stdout = execFileSync(wrapper, ['docker load', '--quiet'], {
      env: process.env,
      input: '',
      encoding: 'utf8',
    });
    expect(stdout.trim().split('\n')).toEqual([
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=8',
      '-i', '/keys/my key',
      'deploy@203.0.113.10',
      'docker load',
      '--quiet',
    ]);
  });

  it('sshSpawnWithInput streams input to the remote command stdin', async () => {
    const input = new PassThrough();
    input.end('payload-bytes');
    await sshSpawnWithInput('h', 'u', 'cat', input);
    expect(await fs.readFile(path.join(dir, 'stdin.out'), 'utf8')).toBe('payload-bytes');
  });

  it('sshSpawnWithInput rejects on non-zero exit', async () => {
    await fs.writeFile(path.join(dir, 'ssh'), '#!/bin/sh\ncat >/dev/null\nexit 3\n', {
      mode: 0o755,
    });
    const input = new PassThrough();
    input.end('x');
    await expect(sshSpawnWithInput('h', 'u', 'cat', input)).rejects.toThrow(/exit code 3/);
  });
});

describe('sshStream', () => {
  let dir: string;
  let originalPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ssh-stream-'));
    // Fake ssh with a quiet login shell: stdout carries only the command's bytes.
    await fs.writeFile(path.join(dir, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n', { mode: 0o755 });
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}:${originalPath ?? ''}`;
  });

  afterEach(async () => {
    process.env['PATH'] = originalPath;
    await fs.remove(dir);
  });

  async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
    return Buffer.concat(chunks);
  }

  it('hands over the remote stdout as bytes and resolves on exit 0', async () => {
    const { stdout, done } = sshStream('h', 'u', String.raw`printf 'a\000b\377'`);
    const [bytes] = await Promise.all([collect(stdout), done]);
    expect(bytes).toEqual(Buffer.from([0x61, 0, 0x62, 0xff]));
  });

  it('rejects when the remote command fails after writing output', async () => {
    const { stdout, done } = sshStream('h', 'u', 'printf partial; exit 3');
    const bytes = await collect(stdout);
    expect(bytes.toString()).toBe('partial');
    await expect(done).rejects.toThrow(/exit code 3/);
  });

  it('includes the remote stderr in the error', async () => {
    const { stdout, done } = sshStream('h', 'u', 'echo "tar: /srv: Cannot open" >&2; exit 2');
    await collect(stdout);
    await expect(done).rejects.toThrow(/Cannot open/);
  });
});

describe('SSH connection reuse', () => {
  let dir: string;
  let originalPath: string | undefined;
  const controlDir = `/tmp/boundary-ssh-${process.getuid?.() ?? 0}-${process.pid}`;

  async function fakeSshVersion(version: string): Promise<void> {
    await fs.writeFile(path.join(dir, 'ssh'), `#!/bin/sh\necho '${version}' >&2\n`, { mode: 0o755 });
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ssh-mux-'));
    originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}:${originalPath ?? ''}`;
    delete process.env['BOUNDARY_SSH_MULTIPLEX'];
    resetSshControlDirForTests();
    await fs.remove(controlDir);
  });

  afterEach(async () => {
    process.env['PATH'] = originalPath;
    process.env['BOUNDARY_SSH_MULTIPLEX'] = '0';
    resetSshControlDirForTests();
    await fs.remove(dir);
    await fs.remove(controlDir);
  });

  it('adds ControlMaster options with a private per-process socket folder', async () => {
    await fakeSshVersion('OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13');
    const args = buildSshBaseArgs();
    expect(args.slice(-6)).toEqual([
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${controlDir}/%C`,
      '-o', 'ControlPersist=60',
    ]);
    expect((await fs.stat(controlDir)).mode & 0o777).toBe(0o700);
  });

  it('puts caller options first, so a caller can turn reuse off', async () => {
    await fakeSshVersion('OpenSSH_10.3p1, LibreSSL 3.3.6');
    const args = buildSshBaseArgs({ extraOptions: ['ControlMaster=no'] });
    expect(args.indexOf('ControlMaster=no')).toBeLessThan(args.indexOf('ControlMaster=auto'));
  });

  it('is off for OpenSSH before 7.3, with BOUNDARY_SSH_MULTIPLEX=0, and when the folder already exists', async () => {
    await fakeSshVersion('OpenSSH_7.2p2 Ubuntu-4ubuntu2.10, OpenSSL 1.0.2g');
    expect(buildSshBaseArgs().join(' ')).not.toContain('ControlMaster');

    await fakeSshVersion('OpenSSH_9.6p1');
    resetSshControlDirForTests();
    process.env['BOUNDARY_SSH_MULTIPLEX'] = '0';
    expect(buildSshBaseArgs().join(' ')).not.toContain('ControlMaster');

    delete process.env['BOUNDARY_SSH_MULTIPLEX'];
    resetSshControlDirForTests();
    await fs.mkdir(controlDir);
    expect(buildSshBaseArgs().join(' ')).not.toContain('ControlMaster');
  });

  it('opensshSupportsMultiplexing reads the version from ssh -V', () => {
    expect(opensshSupportsMultiplexing('OpenSSH_7.3p1')).toBe(true);
    expect(opensshSupportsMultiplexing('OpenSSH_10.0p2')).toBe(true);
    expect(opensshSupportsMultiplexing('OpenSSH_6.9p1')).toBe(false);
    expect(opensshSupportsMultiplexing('Welcome to the login shell')).toBe(false);
  });
});
