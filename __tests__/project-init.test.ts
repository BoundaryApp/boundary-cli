import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  ensureGitignore,
  findMissingInfraValues,
  findMissingProviderValues,
  findMissingUserDataValues,
  findUnwiredUpdateScript,
  getEnvTemplatePath,
  isPlaceholderValue,
  writeProviderEnvFile,
  writeUserDataEnvFile,
} from '../src/utils/project-init';
import { parseUserDataEnvContent } from '../src/utils/user-data-substitution';

describe('project-init', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-init-'));
  });

  afterEach(async () => {
    await fs.remove(workspace);
  });

  describe('isPlaceholderValue', () => {
    it.each([
      [undefined, true],
      ['', true],
      ['your_vultr_api_key_here', true],
      ['change-me', true],
      ['ssh-ed25519 AAAA... your-key-here', true],
      ['ssh-ed25519 AAAAREPLACE_WITH_YOUR_PUBLIC_KEY comment', true],
      ['ABC123realkey', false],
      ['ewr', false],
    ])('%s → %s', (value, expected) => {
      expect(isPlaceholderValue(value)).toBe(expected);
    });
  });

  describe('writeProviderEnvFile', () => {
    it('has a template for every supported provider', () => {
      for (const provider of ['hetzner', 'vultr', 'digitalocean'] as const) {
        expect(getEnvTemplatePath(provider)).not.toBeNull();
      }
    });

    it('copies the template, then leaves an existing file alone', async () => {
      const first = await writeProviderEnvFile(workspace, 'vultr');
      expect(first).toEqual({ path: path.join(workspace, '.env.vultr'), status: 'created' });
      expect(await fs.readFile(first!.path, 'utf-8')).toContain('vultr_api_key=');

      await fs.writeFile(first!.path, 'vultr_api_key=real\n');
      const second = await writeProviderEnvFile(workspace, 'vultr');
      expect(second?.status).toBe('exists');
      expect(await fs.readFile(first!.path, 'utf-8')).toBe('vultr_api_key=real\n');
    });

    it('returns null for providers without a template', async () => {
      expect(await writeProviderEnvFile(workspace, 'oci')).toBeNull();
    });
  });

  describe('writeUserDataEnvFile', () => {
    it('fills a random sudo_password and the SSH key from infra config', async () => {
      const result = await writeUserDataEnvFile(workspace, { sshPublicKey: 'ssh-ed25519 AAAAC3real me@host' });
      expect(result.status).toBe('created');
      const env = parseUserDataEnvContent(await fs.readFile(result.path, 'utf-8'));
      expect(env['ssh_public_key']).toBe('ssh-ed25519 AAAAC3real me@host');
      expect(env['sudo_password']).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect((await fs.stat(result.path)).mode & 0o777).toBe(0o600);
    });

    it('keeps the template key when infra config has a placeholder', async () => {
      const result = await writeUserDataEnvFile(workspace, {
        sshPublicKey: 'ssh-ed25519 AAAAREPLACE_WITH_YOUR_PUBLIC_KEY comment',
      });
      const env = parseUserDataEnvContent(await fs.readFile(result.path, 'utf-8'));
      expect(isPlaceholderValue(env['ssh_public_key'])).toBe(true);
    });

    it('never overwrites an existing file', async () => {
      const target = path.join(workspace, '.env.user_data');
      await fs.writeFile(target, 'sudo_username=me\n');
      expect((await writeUserDataEnvFile(workspace, {})).status).toBe('exists');
      expect(await fs.readFile(target, 'utf-8')).toBe('sudo_username=me\n');
    });
  });

  describe('ensureGitignore', () => {
    it('creates .gitignore with env files and .boundary/', async () => {
      expect(await ensureGitignore(workspace)).toEqual(['.env*', '.boundary/']);
      expect(await fs.readFile(path.join(workspace, '.gitignore'), 'utf-8')).toBe('.env*\n.boundary/\n');
    });

    it('only appends what is missing', async () => {
      await fs.writeFile(path.join(workspace, '.gitignore'), 'node_modules\n.boundary');
      expect(await ensureGitignore(workspace)).toEqual(['.env*']);
      expect(await fs.readFile(path.join(workspace, '.gitignore'), 'utf-8')).toBe(
        'node_modules\n.boundary\n.env*\n'
      );
      expect(await ensureGitignore(workspace)).toEqual([]);
    });
  });

  describe('findMissingProviderValues', () => {
    it('reports placeholder credentials from the template', async () => {
      await writeProviderEnvFile(workspace, 'hetzner');
      const missing = findMissingProviderValues(workspace, 'hetzner', { infrastructure: {} });
      expect(missing.map((m) => m.key)).toEqual(['hcloud_token']);
    });

    it('accepts provider-native names and the root .env', async () => {
      await fs.writeFile(path.join(workspace, '.env'), 'HCLOUD_TOKEN=abc\n');
      await fs.writeFile(path.join(workspace, '.env.hetzner'), 'hetzner_location=fsn1\n');
      expect(findMissingProviderValues(workspace, 'hetzner', {})).toEqual([]);
    });

    it('asks for Cloudflare keys only when domains are configured', async () => {
      await fs.writeFile(path.join(workspace, '.env.vultr'), 'vultr_api_key=abc\n');
      expect(findMissingProviderValues(workspace, 'vultr', { infrastructure: {} })).toEqual([]);
      const missing = findMissingProviderValues(workspace, 'vultr', {
        infrastructure: { networking: { domains: ['example.com'] } },
      });
      expect(missing.map((m) => m.key)).toEqual(['cloudflare_api_token', 'cloudflare_zone_id']);
    });
  });

  describe('findMissingUserDataValues', () => {
    it('skips built-ins and an intentionally empty github token', async () => {
      await fs.writeFile(
        path.join(workspace, '.env.user_data'),
        'sudo_username=admin\nssh_public_key=ssh-ed25519 AAAA... your-key-here\ngithub_access_token=\n'
      );
      const missing = await findMissingUserDataValues(workspace, [
        'environment',
        'github_access_token',
        'project_name',
        'ssh_public_key',
        'sudo_password',
        'sudo_username',
      ]);
      expect(missing.map((m) => m.key)).toEqual(['ssh_public_key', 'sudo_password']);
    });
  });

  describe('findMissingInfraValues', () => {
    it('flags a placeholder SSH key', () => {
      const placeholder = { infrastructure: { access: { ssh_public_key: 'ssh-ed25519 AAAAREPLACE_WITH_YOUR_PUBLIC_KEY c' } } };
      expect(findMissingInfraValues('/w/infra.json', placeholder)).toHaveLength(1);
      const real = { infrastructure: { access: { ssh_public_key: 'ssh-ed25519 AAAAC3real' } } };
      expect(findMissingInfraValues('/w/infra.json', real)).toEqual([]);
    });
  });

  describe('findUnwiredUpdateScript', () => {
    it('finds update.sh when lifecycle.update is not configured', async () => {
      expect(await findUnwiredUpdateScript(workspace, {})).toBeNull();
      await fs.writeFile(path.join(workspace, 'update.sh'), '#!/bin/bash\n');
      expect(await findUnwiredUpdateScript(workspace, {})).toBe('./update.sh');
      const wired = { infrastructure: { lifecycle: { update: { workdir: 'app', steps: [] } } } };
      expect(await findUnwiredUpdateScript(workspace, wired)).toBeNull();
    });
  });
});
