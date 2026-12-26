import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { getUserConfigDir } from '../src/utils/paths';
import { loadEnvFile, loadProjectEnv, mergeEnvConfigs } from '../src/utils/env';

describe('user-level env files', () => {
  let xdg: string;
  let ws: string;
  let savedXdg: string | undefined;

  beforeEach(() => {
    savedXdg = process.env['XDG_CONFIG_HOME'];
    xdg = fs.mkdtempSync(join(tmpdir(), 'boundary-xdg-'));
    ws = fs.mkdtempSync(join(tmpdir(), 'boundary-ws-'));
    process.env['XDG_CONFIG_HOME'] = xdg;
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = savedXdg;
    fs.removeSync(xdg);
    fs.removeSync(ws);
  });

  function writeUser(name: string, content: string): void {
    fs.outputFileSync(join(xdg, 'boundary', name), content);
  }

  it('user-level provider key is used when the workspace has none', () => {
    writeUser('.env.vultr', 'VULTR_API_KEY=user\n');
    expect(loadProjectEnv(ws, 'prod', 'vultr')['VULTR_API_KEY']).toBe('user');
  });

  it('workspace .env.<provider> overrides user-level', () => {
    writeUser('.env.vultr', 'VULTR_API_KEY=user\n');
    fs.writeFileSync(join(ws, '.env.vultr'), 'VULTR_API_KEY=ws\n');
    expect(loadProjectEnv(ws, 'prod', 'vultr')['VULTR_API_KEY']).toBe('ws');
  });

  it('environment provider file overrides both', () => {
    writeUser('.env.vultr', 'VULTR_API_KEY=user\n');
    fs.writeFileSync(join(ws, '.env.vultr'), 'VULTR_API_KEY=ws\n');
    fs.writeFileSync(join(ws, '.env.prod.vultr'), 'VULTR_API_KEY=prod\n');
    expect(loadProjectEnv(ws, 'prod', 'vultr')['VULTR_API_KEY']).toBe('prod');
  });

  it('user-level .env is the lowest layer', () => {
    writeUser('.env', 'SHARED=user\nONLY_USER=1\n');
    fs.writeFileSync(join(ws, '.env'), 'SHARED=ws\n');
    const env = loadProjectEnv(ws, 'prod');
    expect(env['SHARED']).toBe('ws');
    expect(env['ONLY_USER']).toBe('1');
  });

  it('user-level provider alias file is used when the provider file is absent', () => {
    writeUser('.env.hcloud', 'HCLOUD_TOKEN=user\n');
    expect(loadProjectEnv(ws, 'prod', 'hetzner')['HCLOUD_TOKEN']).toBe('user');
  });

  it("no user directory leaves today's result unchanged", () => {
    fs.writeFileSync(join(ws, '.env'), 'A=1\n');
    fs.writeFileSync(join(ws, '.env.vultr'), 'B=2\n');
    fs.writeFileSync(join(ws, '.env.prod'), 'C=3\n');
    fs.writeFileSync(join(ws, '.env.prod.vultr'), 'D=4\n');
    const expected = mergeEnvConfigs(
      loadEnvFile(join(ws, '.env')),
      loadEnvFile(join(ws, '.env.vultr')),
      loadEnvFile(join(ws, '.env.prod')),
      loadEnvFile(join(ws, '.env.prod.vultr'))
    );
    expect(loadProjectEnv(ws, 'prod', 'vultr')).toEqual(expected);
  });

  it('getUserConfigDir honours XDG_CONFIG_HOME', () => {
    expect(getUserConfigDir()).toBe(join(xdg, 'boundary'));
    delete process.env['XDG_CONFIG_HOME'];
    expect(getUserConfigDir()).toBe(join(homedir(), '.config', 'boundary'));
  });

  it('getUserConfigDir ignores a relative XDG_CONFIG_HOME', () => {
    process.env['XDG_CONFIG_HOME'] = 'relative/path';
    expect(getUserConfigDir()).toBe(join(homedir(), '.config', 'boundary'));
  });
});
