import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

const sshExec = vi.fn();
const pushFileOverSsh = vi.fn();
const pickSshUser = vi.fn();

vi.mock('../src/utils/ssh-remote', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssh-remote')>()),
  sshExec: (...args: unknown[]) => sshExec(...args),
  pushFileOverSsh: (...args: unknown[]) => pushFileOverSsh(...args),
}));
vi.mock('../src/utils/ssh-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssh-target')>()),
  pickSshUser: (...args: unknown[]) => pickSshUser(...args),
}));

import {
  FILES_GATE_BEGIN,
  FILES_GATE_END,
  FILES_GATE_PLACEHOLDER,
  FilesGateError,
  applyInitializationFiles,
  bootPaths,
  buildFilesGateSnippet,
  buildGateStateCommand,
  injectFilesGate,
  parseGateState,
  resolveFilesDelivery,
  stagedName,
  waitAndDeliverBootFiles,
} from '../src/utils/boot-files';
import { FILES_BEGIN } from '../src/utils/user-data-files';
import { CUSTOM_BEGIN, CUSTOM_END, MODULE_END } from '../src/utils/user-data-assembler';

const SCRIPT = [
  '#!/bin/bash',
  MODULE_END('github-clone'),
  '',
  CUSTOM_BEGIN,
  'docker compose up -d',
  CUSTOM_END,
  '',
].join('\n');

describe('resolveFilesDelivery', () => {
  it('defaults to ssh', () => {
    expect(resolveFilesDelivery({ infrastructure: { initialization: {} } })).toBe('ssh');
    expect(resolveFilesDelivery(undefined)).toBe('ssh');
  });

  it('accepts user_data and rejects anything else', () => {
    const cfg = (v: unknown) => ({ infrastructure: { initialization: { files_delivery: v } } });
    expect(resolveFilesDelivery(cfg('user_data'))).toBe('user_data');
    expect(() => resolveFilesDelivery(cfg('scp'))).toThrow('must be "ssh" or "user_data"');
  });
});

describe('injectFilesGate', () => {
  const snippet = `${FILES_GATE_BEGIN}\necho gate\n${FILES_GATE_END}`;

  it('goes right before BOUNDARY-CUSTOM BEGIN, after the modules', () => {
    const out = injectFilesGate(SCRIPT, snippet);
    expect(out.indexOf(FILES_GATE_BEGIN)).toBeGreaterThan(out.indexOf(MODULE_END('github-clone')));
    expect(out.indexOf(FILES_GATE_END)).toBeLessThan(out.indexOf(CUSTOM_BEGIN));
  });

  it('replaces an existing gate block', () => {
    const once = injectFilesGate(SCRIPT, snippet);
    const twice = injectFilesGate(once, snippet.replace('echo gate', 'echo new'));
    expect(twice.split(FILES_GATE_BEGIN)).toHaveLength(2);
    expect(twice).toContain('echo new');
    expect(twice).not.toContain('echo gate');
  });

  it('uses the placeholder line in a hand-written script', () => {
    const script = `#!/bin/bash\nsetup\n${FILES_GATE_PLACEHOLDER}\nbootstrap\n`;
    expect(injectFilesGate(script, snippet)).toBe(`#!/bin/bash\nsetup\n${snippet}\nbootstrap\n`);
  });

  it('refuses a script with no custom region or placeholder', () => {
    expect(() => injectFilesGate('#!/bin/bash\ndocker compose up\n', snippet)).toThrow(FilesGateError);
    expect(() => injectFilesGate('#!/bin/bash\n', snippet)).toThrow('files_delivery');
  });
});

describe('applyInitializationFiles', () => {
  let ws: string;

  beforeEach(async () => {
    ws = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-boot-files-'));
    await fs.writeFile(path.join(ws, '.env.production'), 'SECRET_KEY=hunter2\n');
  });

  afterEach(async () => {
    await fs.remove(ws);
  });

  const files = [{ source: '.env.production', destination: '.env', relative_to: 'github-clone' }];
  const base = () => ({
    script: SCRIPT,
    files,
    workspaceRoot: ws,
    envVars: { sudo_username: 'deployer' },
    githubClonePath: 'app',
    provider: 'vultr',
    environment: 'production',
  });

  it('by default carries no file contents, only the gate', async () => {
    const result = await applyInitializationFiles({ ...base(), config: {} });
    expect(result.delivery).toBe('ssh');
    expect(result.script).not.toContain(FILES_BEGIN);
    expect(result.script).not.toContain('hunter2');
    expect(result.script).not.toContain(Buffer.from('SECRET_KEY=hunter2\n').toString('base64'));
    expect(result.script).toContain(FILES_GATE_BEGIN);
    expect(result.script).toContain(stagedName('/home/deployer/app/.env'));
    expect(result.script).not.toContain('${');
    expect(result.script).not.toContain('%{');
    expect(result.bootFiles.map((f) => f.destination)).toEqual(['/home/deployer/app/.env']);
    expect(result.warnings).toEqual([]);
  });

  it('embeds and warns with files_delivery "user_data"', async () => {
    const result = await applyInitializationFiles({
      ...base(),
      config: { infrastructure: { initialization: { files_delivery: 'user_data' } } },
    });
    expect(result.delivery).toBe('user_data');
    expect(result.script).toContain(FILES_BEGIN);
    expect(result.script).not.toContain(FILES_GATE_BEGIN);
    expect(result.bootFiles).toEqual([]);
    expect(result.warnings[0]).toMatch(/169\.254\.169\.254/);
    expect(result.warnings[0]).toMatch(/panel and API/);
    expect(result.warnings[0]).toMatch(/terraform\.tfstate/);
  });

  it('allows files over the embed limit when they go over SSH', async () => {
    await fs.writeFile(path.join(ws, '.env.production'), Buffer.alloc(100 * 1024, 'a'));
    const result = await applyInitializationFiles({ ...base(), config: {} });
    expect(result.totalBytes).toBe(100 * 1024);
  });
});

describe('files gate shell logic', () => {
  let root: string;
  let bin: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-gate-'));
    bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    // chown needs root and id needs the user to exist: record and pretend instead.
    await fs.writeFile(path.join(bin, 'chown'), `#!/bin/sh\necho "$*" >> '${root}/chown.log'\n`, {
      mode: 0o755,
    });
    await fs.writeFile(path.join(bin, 'id'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  function gate(entries: { destination: string; mode: string; owner?: string }[], timeoutSeconds = 20) {
    return buildFilesGateSnippet({
      entries,
      stagingOwner: 'deployer',
      environment: 'production',
      stateDir: path.join(root, 'state'),
      timeoutSeconds,
      pollSeconds: 1,
    });
  }

  function runGate(snippet: string) {
    const child = spawn('bash', ['-c', snippet], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const done = new Promise<{ code: number | null; output: string }>((resolve) =>
      child.on('close', (code) => resolve({ code, output }))
    );
    return { done };
  }

  async function waitFor(file: string) {
    for (let i = 0; i < 100; i++) {
      if (await fs.pathExists(file)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${file}`);
  }

  it('is valid bash', () => {
    const result = spawnSync('bash', ['-n'], {
      input: gate([{ destination: '/etc/app.conf', mode: '0600', owner: 'deployer' }]),
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('waits for the staged files, installs them and marks delivery', async () => {
    const dest = path.join(root, 'app', 'config', '.env');
    const etc = path.join(root, 'etc');
    await fs.mkdir(etc);
    const conf = path.join(etc, 'app.conf');
    const paths = bootPaths(path.join(root, 'state'));
    const { done } = runGate(
      gate([
        { destination: dest, mode: '0600', owner: 'deployer' },
        { destination: conf, mode: '0644' },
      ])
    );

    await waitFor(paths.wanted);
    expect((await fs.stat(paths.incoming)).mode & 0o777).toBe(0o700);
    // What deploy does: stage each file, then .ready.
    await fs.writeFile(path.join(paths.incoming, stagedName(dest)), 'SECRET=1\n');
    await fs.writeFile(path.join(paths.incoming, stagedName(conf)), 'listen 80\n');
    await fs.writeFile(paths.ready, '');

    const { code, output } = await done;
    expect(output).toContain('Boundary-managed local files installed');
    expect(code).toBe(0);
    expect(await fs.readFile(dest, 'utf8')).toBe('SECRET=1\n');
    expect((await fs.stat(dest)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(conf, 'utf8')).toBe('listen 80\n');
    expect((await fs.stat(conf)).mode & 0o777).toBe(0o644);
    expect(await fs.pathExists(paths.incoming)).toBe(false);
    expect(await fs.pathExists(paths.delivered)).toBe(true);
    const chowns = (await fs.readFile(path.join(root, 'chown.log'), 'utf8')).trim().split('\n');
    expect(chowns[0]).toBe(`-R deployer ${paths.incoming}.new`);
    expect(chowns).toContain(`-R deployer:deployer ${path.join(root, 'app')}`);
    expect(chowns).toContain(`deployer:deployer ${dest}`);
    // The existing directory keeps its owner.
    expect(chowns.some((c) => c.includes(etc) && !c.includes(conf))).toBe(false);
  }, 15000);

  it('stops the boot with a clear error when the files never arrive', async () => {
    const { done } = runGate(gate([{ destination: path.join(root, 'x'), mode: '0600' }], 1));
    const { code, output } = await done;
    expect(code).toBe(1);
    expect(output).toContain('did not deliver initialization.files within 1 seconds');
    expect(output).toContain('boundary-cli sync-files production');
    expect(await fs.pathExists(path.join(root, 'x'))).toBe(false);
  }, 15000);

  it('stops the boot when a staged file is missing', async () => {
    const dest = path.join(root, 'missing.env');
    const paths = bootPaths(path.join(root, 'state'));
    const { done } = runGate(gate([{ destination: dest, mode: '0600' }]));
    await waitFor(paths.wanted);
    await fs.writeFile(paths.ready, '');
    const { code, output } = await done;
    expect(code).toBe(1);
    expect(output).toContain(`did not deliver ${dest}`);
    expect(await fs.pathExists(paths.delivered)).toBe(false);
  }, 15000);
});

describe('gate state probe', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-gate-state-'));
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  function probe(cloudInit = 'status: running'): string {
    const bin = path.join(root, 'bin');
    fs.ensureDirSync(bin);
    fs.writeFileSync(path.join(bin, 'cloud-init'), `#!/bin/sh\necho '${cloudInit}'\n`, { mode: 0o755 });
    const result = spawnSync('bash', ['-c', buildGateStateCommand(path.join(root, 'state'))], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
      encoding: 'utf8',
    });
    return parseGateState(result.stdout);
  }

  it('reports each stage of the boot', async () => {
    const p = bootPaths(path.join(root, 'state'));
    expect(probe()).toBe('booting');
    expect(probe('status: done')).toBe('finished');
    await fs.ensureDir(p.incoming);
    await fs.writeFile(p.wanted, '');
    expect(probe()).toBe('waiting');
    await fs.writeFile(p.ready, '');
    expect(probe()).toBe('delivered');
    await fs.remove(p.incoming);
    await fs.writeFile(p.delivered, '');
    expect(probe('status: done')).toBe('delivered');
  });
});

describe('waitAndDeliverBootFiles', () => {
  const files = [
    { sourcePath: '/ws/.env', destination: '/home/deployer/app/.env', mode: '0600', owner: 'deployer', size: 9 },
    { sourcePath: '/ws/app.conf', destination: '/etc/app.conf', mode: '0644', size: 3 },
  ];
  const base = {
    files,
    host: '203.0.113.10',
    candidates: ['deployer', 'root', 'ubuntu'],
    opts: { batchMode: true },
    environment: 'production',
    pollSeconds: 10,
    timeoutSeconds: 60,
    delay: async () => undefined,
  };

  beforeEach(() => {
    sshExec.mockReset();
    pushFileOverSsh.mockReset().mockResolvedValue(undefined);
    pickSshUser.mockReset().mockResolvedValue('deployer');
  });

  it('waits for the gate, stages every file, then writes .ready', async () => {
    const calls: string[] = [];
    pickSshUser.mockRejectedValueOnce(new Error('connection refused')).mockResolvedValue('deployer');
    sshExec.mockImplementation(async (_h: string, _u: string, cmd: string) => {
      if (cmd.startsWith('touch')) {
        calls.push(cmd);
        return '';
      }
      return sshExec.mock.calls.length < 3 ? 'booting\n' : 'waiting\n';
    });
    pushFileOverSsh.mockImplementation(async (p: { remotePath: string }) => {
      calls.push(`push ${p.remotePath}`);
    });

    const result = await waitAndDeliverBootFiles(base);

    expect(result).toEqual({ outcome: 'delivered', user: 'deployer' });
    const incoming = bootPaths().incoming;
    expect(calls).toEqual([
      `push ${incoming}/${stagedName('/home/deployer/app/.env')}`,
      `push ${incoming}/${stagedName('/etc/app.conf')}`,
      `touch '${incoming}/.ready'`,
    ]);
    // Staged files are private to the SSH user; the gate applies mode and owner.
    expect(pushFileOverSsh.mock.calls.every(([p]) => p.mode === '0600' && p.owner === undefined)).toBe(true);
  });

  it('pushes nothing to a server that is not waiting', async () => {
    sshExec.mockResolvedValue('finished\n');
    const result = await waitAndDeliverBootFiles(base);
    expect(result.outcome).toBe('not-waiting');
    expect(pushFileOverSsh).not.toHaveBeenCalled();
  });

  it('times out naming the recovery command', async () => {
    sshExec.mockResolvedValue('booting\n');
    await expect(waitAndDeliverBootFiles(base)).rejects.toThrow(
      'boundary-cli sync-files production'
    );
    expect(pushFileOverSsh).not.toHaveBeenCalled();
  });

  it('fails when the SSH user cannot use the staging directory', async () => {
    pickSshUser.mockResolvedValue('ubuntu');
    sshExec.mockResolvedValue('forbidden\n');
    await expect(waitAndDeliverBootFiles(base)).rejects.toThrow("ubuntu can't write the staging directory");
  });
});
