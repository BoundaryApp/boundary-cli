import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { sha512Crypt, deriveSudoSalt, isCryptSalt } from '../src/utils/sha512-crypt';
import { addSudoPasswordHash, applyEnvPlaceholders } from '../src/utils/user-data-substitution';
import { findSecretsInUserData, formatUserDataSecretWarning } from '../src/utils/user-data-secrets';
import { assembleUserData, parseUserDataSpec } from '../src/utils/user-data-assembler';
import { loadCatalog } from '../src/utils/user-data-modules';
import { TemplateValidator } from '../src/utils/template-validation';

const catalogDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'user-data-modules');

describe('sha512Crypt', () => {
  // Expected values from `openssl passwd -6 -salt <salt> <password>` (OpenSSL 3.6).
  it.each([
    ['Hello world!', 'saltstring', '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1'],
    ['p@ss', 'abcdefghijklmnop', '$6$abcdefghijklmnop$E35g1.SaBnu0vj7ZWjL6CljSTNF79.cpq8uBxdeUhX9bHTn8NyrYe0OSTSf0wRi5KDtXebSVk6Hld1rY.bYvu0'],
    ['x'.repeat(70), 'ab', '$6$ab$pWR1UD3a0xtawrhzK7aur8QQZL8ZBygJ39zGZlWYnxHrKXcb.5/71jgiq9.sKiypHLphRR4.cdIV8Hw.AJziB/'],
    [
      'correct horse battery staple, quite a long password indeed!!',
      'Zz./09',
      '$6$Zz./09$yMPHlsaYV6g0xcwMljN5aIchx3PVBHCKvv9u/1K9Y4kNkmGBcw7CNrxXdwlcVoOlGLwh0XUnT4NR53D4oUDzo1',
    ],
  ])('matches crypt(3) for %j', (password, salt, expected) => {
    expect(sha512Crypt(password, salt)).toBe(expected);
  });

  it('rejects salts crypt(3) would read differently', () => {
    expect(() => sha512Crypt('pw', '')).toThrow();
    expect(() => sha512Crypt('pw', 'has$dollar')).toThrow();
    expect(() => sha512Crypt('pw', 'a'.repeat(17))).toThrow();
  });

  it('derives a fixed salt per project, environment and user', () => {
    const salt = deriveSudoSalt('demo', 'production', 'deployer');
    expect(isCryptSalt(salt)).toBe(true);
    expect(salt).toHaveLength(16);
    expect(deriveSudoSalt('demo', 'production', 'deployer')).toBe(salt);
    expect(deriveSudoSalt('demo', 'staging', 'deployer')).not.toBe(salt);
  });
});

describe('addSudoPasswordHash', () => {
  it('adds a SHA-512 crypt hash of sudo_password', () => {
    const env: Record<string, string> = { sudo_username: 'deployer', sudo_password: 'hunter2hunter2' };
    addSudoPasswordHash(env, 'demo', 'production');
    expect(env['sudo_password_hash']).toBe(
      sha512Crypt('hunter2hunter2', deriveSudoSalt('demo', 'production', 'deployer'))
    );
  });

  it('keeps a hash set in the env file', () => {
    const env: Record<string, string> = { sudo_password: 'x', SUDO_PASSWORD_HASH: '$6$given$hash' };
    addSudoPasswordHash(env, 'demo', 'production');
    expect(env['sudo_password_hash']).toBeUndefined();
  });

  it('is empty without a password', () => {
    const env: Record<string, string> = { sudo_username: 'deployer' };
    addSudoPasswordHash(env, 'demo', 'production');
    expect(env['sudo_password_hash']).toBe('');
  });
});

describe('applyEnvPlaceholders', () => {
  it('keeps $ sequences in values literal', () => {
    expect(applyEnvPlaceholders("x='${pw}'", { pw: "a$&b$'c$1" })).toBe("x='a$&b$'c$1'");
  });
});

describe('sudo-user module', () => {
  async function rendered(env: Record<string, string>): Promise<string> {
    const catalog = await loadCatalog(catalogDir);
    const spec = parseUserDataSpec({ modules: ['sudo-user'] });
    const { script } = await assembleUserData({ spec, catalog, preserveCustom: false });
    addSudoPasswordHash(env, 'demo', 'production');
    return applyEnvPlaceholders(script, env);
  }

  /** Run the rendered module with sudo, adduser and usermod recorded instead of run. */
  function run(script: string, dir: string): { chpasswd: string; log: string } {
    const bin = path.join(dir, 'bin');
    fs.ensureDirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'sudo'),
      `#!/bin/sh\nif [ "$1" = chpasswd ]; then echo "args: $*" >> '${dir}/chpasswd'; cat >> '${dir}/chpasswd'; fi\nexit 0\n`,
      { mode: 0o755 }
    );
    const result = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
      encoding: 'utf8',
    });
    const file = path.join(dir, 'chpasswd');
    return { chpasswd: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', log: result.stdout };
  }

  it('sends the hash, never the password, and sets it with chpasswd -e', async () => {
    const env: Record<string, string> = { sudo_username: 'deployer', sudo_password: 'hunter2hunter2' };
    const script = await rendered(env);
    expect(script).not.toContain('hunter2hunter2');
    expect(script).toContain('chpasswd -e');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-sudo-user-'));
    try {
      const { chpasswd } = run(script, dir);
      expect(chpasswd).toBe(`args: chpasswd -e\ndeployer:${env['sudo_password_hash']}\n`);
    } finally {
      await fs.remove(dir);
    }
  });

  it('sets no password when sudo_password is empty', async () => {
    const script = await rendered({ sudo_username: 'deployer', sudo_password: '' });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-sudo-user-'));
    try {
      const { chpasswd, log } = run(script, dir);
      expect(chpasswd).toBe('');
      expect(log).toContain('No sudo_password set');
    } finally {
      await fs.remove(dir);
    }
  });

  it('passes template validation with only sudo_password set', async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-sudo-validate-'));
    try {
      const catalog = await loadCatalog(catalogDir);
      const { script } = await assembleUserData({
        spec: parseUserDataSpec({ modules: ['sudo-user'] }),
        catalog,
        preserveCustom: false,
      });
      await fs.writeFile(path.join(ws, 'user_data.tftpl'), script);
      await fs.writeFile(path.join(ws, '.env.user_data'), 'sudo_username=deployer\nsudo_password=hunter2hunter2\n');
      const ok = await new TemplateValidator(ws).validateUserDataTemplate('demo', 'production', 'vultr');
      expect(ok.missing).toEqual([]);

      await fs.writeFile(path.join(ws, '.env.user_data'), 'sudo_username=deployer\n');
      const missing = await new TemplateValidator(ws).validateUserDataTemplate('demo', 'production', 'vultr');
      expect(missing.missing).toEqual(['sudo_password']);
    } finally {
      await fs.remove(ws);
    }
  });
});

describe('findSecretsInUserData', () => {
  const token = 'ghp_' + 'A'.repeat(36);

  it('names secret variables whose values are in the script, not the values', () => {
    const findings = findSecretsInUserData(`echo 'deployer:hunter2hunter2' | chpasswd\ngit clone https://x:${token}@github.com/o/r`, {
      sudo_password: 'hunter2hunter2',
      github_access_token: token,
      sudo_password_hash: '$6$abc$def',
      ssh_public_key: 'ssh-ed25519 AAAAC3Nza deployer',
    });
    expect(findings.map((f) => f.what)).toEqual([
      'the value of sudo_password',
      'the value of github_access_token',
    ]);
    expect(findings[0]!.advice).toContain('boundary-cli user-data generate');
    expect(findings[1]!.advice).toContain('read-only');
    const warning = formatUserDataSecretWarning(findings[1]!);
    expect(warning).toContain('169.254.169.254');
    expect(warning).not.toContain(token);
  });

  it('ignores public keys, hashes and short values', () => {
    expect(
      findSecretsInUserData("ssh-ed25519 AAAAC3Nza deployer\n$6$abc$def\nyes", {
        ssh_public_key: 'ssh-ed25519 AAAAC3Nza deployer',
        sudo_password_hash: '$6$abc$def',
        api_key: 'yes',
      })
    ).toEqual([]);
  });

  it('spots well-known token formats with no variable behind them', () => {
    const findings = findSecretsInUserData(`TOKEN=${token}\n-----BEGIN OPENSSH PRIVATE KEY-----\n`, {});
    expect(findings.map((f) => f.what)).toEqual(['a GitHub token', 'a private key']);
  });
});
