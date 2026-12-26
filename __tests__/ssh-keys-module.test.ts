import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { assembleUserData, MODULE_BEGIN, MODULE_END, parseUserDataSpec } from '../src/utils/user-data-assembler';
import { loadCatalog } from '../src/utils/user-data-modules';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogDir = path.join(packageRoot, 'user-data-modules');

async function assembleSshKeys(options: Record<string, unknown> = {}): Promise<string> {
  const catalog = await loadCatalog(catalogDir);
  const spec = parseUserDataSpec({ modules: ['sudo-user', 'ssh-keys'], options });
  const { script } = await assembleUserData({ spec, catalog, preserveCustom: false });
  const begin = script.indexOf(MODULE_BEGIN('ssh-keys'));
  const end = script.indexOf(MODULE_END('ssh-keys'));
  return script.slice(begin, end);
}

/** The harden_sshd function definition from the assembled module. */
function extractHardenFunction(fragment: string): string {
  const match = fragment.match(/^SSH_PASSWORD_AUTH=.*\n[\s\S]*?^harden_sshd\(\) \{\n[\s\S]*?^\}\n/m);
  if (!match) throw new Error('harden_sshd not found in ssh-keys fragment');
  return match[0];
}

describe('ssh-keys module output', () => {
  let fragment: string;

  beforeAll(async () => {
    fragment = await assembleSshKeys();
  });

  it('never enables root or password logins', () => {
    expect(fragment).not.toMatch(/PermitRootLogin\s+yes/);
    expect(fragment).not.toMatch(/PasswordAuthentication\s+yes/);
    expect(fragment).not.toContain('tee -a /etc/ssh/sshd_config');
  });

  it('does not restore a backup sshd_config when the check fails', () => {
    expect(fragment).not.toContain('sshd_config.backup');
  });

  it('writes the 00-key-only drop-in with key-only settings', () => {
    expect(fragment).toContain('sshd_config.d/00-key-only.conf');
    expect(fragment).toContain('SSH_PASSWORD_AUTH="no"');
    expect(fragment).toContain('echo "PermitRootLogin prohibit-password"');
    expect(fragment).toContain('echo "KbdInteractiveAuthentication no"');
    expect(fragment).toContain('echo "AuthenticationMethods publickey"');
  });

  it('stops the boot instead of generating a key when none are found', () => {
    expect(fragment).not.toContain('ssh-keygen');
    expect(fragment).toMatch(/No SSH keys[\s\S]*?exit 1/);
  });

  it('stops the boot when sshd does not apply the settings', () => {
    expect(fragment).toContain('harden_sshd || exit 1');
  });

  it('creates the host registry so a non-root SSH user can write to it', () => {
    expect(fragment).toContain('install -d -m 1777 /var/lib/boundary/projects');
  });

  it('is valid bash', () => {
    const result = spawnSync('bash', ['-n'], { input: fragment, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('turns password authentication on only with options.ssh-keys.allow_password', async () => {
    const withPassword = await assembleSshKeys({ 'ssh-keys': { allow_password: true } });
    expect(withPassword).toContain('SSH_PASSWORD_AUTH="yes"');
    expect(withPassword).toContain('echo "PermitRootLogin prohibit-password"');
    expect(withPassword).not.toMatch(/PermitRootLogin\s+yes/);
  });

  it('rejects a non-boolean allow_password', () => {
    expect(() =>
      parseUserDataSpec({ modules: ['ssh-keys'], options: { 'ssh-keys': { allow_password: 'yes' } } })
    ).toThrow();
  });
});

describe('harden_sshd', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await fs.remove(dir);
  });

  /**
   * Run harden_sshd against a temp SSHD_DIR. `sshdT` is what the stub `sshd -T` prints;
   * `sshdTest` is the stub `sshd -t` exit code.
   */
  async function runHarden(opts: {
    allowPassword?: boolean;
    sshdConfig: string;
    sshdT: string;
    sshdTest?: number;
  }) {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ssh-keys-'));
    const sshdDir = path.join(dir, 'ssh');
    const bin = path.join(dir, 'bin');
    await fs.ensureDir(sshdDir);
    await fs.ensureDir(bin);
    await fs.writeFile(path.join(sshdDir, 'sshd_config'), opts.sshdConfig);
    await fs.writeFile(path.join(dir, 'sshd-T.txt'), opts.sshdT);

    const stub = (name: string, body: string) =>
      fs.writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    // /run/sshd is the only absolute path the function touches outside SSHD_DIR.
    await stub('sudo', `if [ "$1" = mkdir ]; then shift; for a in "$@"; do [ "$a" = /run/sshd ] || mkdir "$a"; done; exit 0; fi\nexec "$@"`);
    await stub(
      'sshd',
      `if [ "$1" = -t ]; then exit ${opts.sshdTest ?? 0}; fi\nif [ "$1" = -T ]; then cat "${dir}/sshd-T.txt"; fi`
    );
    await stub('systemctl', `echo "systemctl $*" >> "${dir}/systemctl.log"`);

    const fragment = await assembleSshKeys(
      opts.allowPassword ? { 'ssh-keys': { allow_password: true } } : {}
    );
    const script = `${extractHardenFunction(fragment)}\nharden_sshd`;
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env['PATH']}`, SSHD_DIR: sshdDir },
    });
    const read = async (p: string) => ((await fs.pathExists(p)) ? fs.readFile(p, 'utf8') : '');
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      dropin: await read(path.join(sshdDir, 'sshd_config.d', '00-key-only.conf')),
      sshdConfig: await read(path.join(sshdDir, 'sshd_config')),
      systemctl: await read(path.join(dir, 'systemctl.log')),
    };
  }

  const keyOnly = [
    'permitrootlogin without-password',
    'passwordauthentication no',
    'kbdinteractiveauthentication no',
    'pubkeyauthentication yes',
  ].join('\n');

  it('writes the drop-in and restarts ssh when sshd reports key-only settings', async () => {
    const r = await runHarden({
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n',
      sshdT: keyOnly,
    });
    expect(r.status).toBe(0);
    expect(r.dropin).toContain('PermitRootLogin prohibit-password\n');
    expect(r.dropin).toContain('PasswordAuthentication no\n');
    expect(r.dropin).toContain('AuthenticationMethods publickey\n');
    expect(r.systemctl).toContain('restart ssh');
    expect(r.sshdConfig).toBe('Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n');
  });

  it('accepts prohibit-password as sshd -T spells it on newer OpenSSH', async () => {
    const r = await runHarden({
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\n',
      sshdT: keyOnly.replace('without-password', 'prohibit-password'),
    });
    expect(r.status).toBe(0);
  });

  it('adds the Include line at the top when sshd_config has none', async () => {
    const r = await runHarden({ sshdConfig: 'Port 22\n', sshdT: keyOnly });
    expect(r.status).toBe(0);
    expect(r.sshdConfig).toBe('Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n');
  });

  it('fails and stops ssh when another file still turns on password logins', async () => {
    const r = await runHarden({
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\n',
      sshdT: keyOnly.replace('passwordauthentication no', 'passwordauthentication yes'),
    });
    expect(r.status).not.toBe(0);
    expect(r.systemctl).toContain('stop');
    expect(r.systemctl).not.toContain('restart');
    expect(r.output).toContain('passwordauthentication');
  });

  it('fails and stops ssh when root can log in with a password', async () => {
    const r = await runHarden({
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\n',
      sshdT: keyOnly.replace('permitrootlogin without-password', 'permitrootlogin yes'),
    });
    expect(r.status).not.toBe(0);
    expect(r.systemctl).toContain('stop');
  });

  it('fails and stops ssh when sshd -t rejects the config', async () => {
    const r = await runHarden({
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\n',
      sshdT: keyOnly,
      sshdTest: 255,
    });
    expect(r.status).not.toBe(0);
    expect(r.systemctl).toContain('stop');
    expect(r.dropin).toContain('PasswordAuthentication no');
  });

  it('expects passwordauthentication yes with allow_password', async () => {
    const withPassword = keyOnly.replace('passwordauthentication no', 'passwordauthentication yes');
    const r = await runHarden({
      allowPassword: true,
      sshdConfig: 'Include /etc/ssh/sshd_config.d/*.conf\n',
      sshdT: withPassword,
    });
    expect(r.status).toBe(0);
    expect(r.dropin).toContain('PasswordAuthentication yes\n');
    expect(r.dropin).not.toContain('AuthenticationMethods');
  });
});
