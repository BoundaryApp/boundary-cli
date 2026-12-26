import { describe, it, expect, beforeAll } from 'vitest';
import path from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import { fileURLToPath } from 'url';
import {
  assembleUserData,
  buildSpecFromInit,
  CUSTOM_BEGIN,
  CUSTOM_END,
  diffGeneratedScripts,
  extractCustomRegion,
  extractUserDataSpecFromConfig,
  hintsFromInfrastructureConfig,
  MODULE_BEGIN,
  MODULE_END,
  parseUserDataSpec,
  resolveModuleOrder,
  resolveSwapSizeGb,
  resolveUserDataSpec,
  stripCustomRegion,
  validateSwapAgainstCompute,
  writeUserDataSpecToInfraConfig,
} from '../src/utils/user-data-assembler';
import { expandPreset, loadCatalog, PRESETS } from '../src/utils/user-data-modules';
import { applyScriptTemplates } from '../src/utils/config-template';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogDir = path.join(packageRoot, 'user-data-modules');

describe('user-data modules catalog', () => {
  let catalog: Awaited<ReturnType<typeof loadCatalog>>;

  beforeAll(async () => {
    catalog = await loadCatalog(catalogDir);
  });

  it('loads all phase-1 modules', () => {
    expect([...catalog.keys()].sort()).toEqual([
      'base-apt',
      'docker',
      'docker-compose',
      'external-volume',
      'fish',
      'git',
      'github-clone',
      'node',
      'ssh-keys',
      'sudo-user',
      'swap',
      'ufw',
    ]);
  });

  it('expands presets', () => {
    expect(expandPreset('docker-host')).toEqual(PRESETS['docker-host']);
    expect(expandPreset('node-host')).toContain('node');
    expect(expandPreset('node-host')).toContain('fish');
    expect(() => expandPreset('nope')).toThrow(/Unknown preset/);
  });
});

describe('resolveModuleOrder', () => {
  let catalog: Awaited<ReturnType<typeof loadCatalog>>;

  beforeAll(async () => {
    catalog = await loadCatalog(catalogDir);
  });

  it('orders dependencies before dependents', () => {
    const ordered = resolveModuleOrder(
      ['docker-compose', 'fish', 'base-apt'],
      catalog
    );
    expect(ordered.indexOf('sudo-user')).toBeLessThan(ordered.indexOf('fish'));
    expect(ordered.indexOf('docker')).toBeLessThan(ordered.indexOf('docker-compose'));
    expect(ordered).toContain('base-apt');
  });

  it('throws on unknown module', () => {
    expect(() => resolveModuleOrder(['not-a-module'], catalog)).toThrow(/Unknown module/);
  });

  it('throws on circular dependency', () => {
    const cyclic = new Map(catalog);
    const a = catalog.get('base-apt')!;
    const b = catalog.get('ufw')!;
    cyclic.set('base-apt', {
      ...a,
      meta: { ...a.meta, requires: ['ufw'] },
    });
    cyclic.set('ufw', {
      ...b,
      meta: { ...b.meta, requires: ['base-apt'] },
    });
    expect(() => resolveModuleOrder(['base-apt', 'ufw'], cyclic)).toThrow(/Circular/);
  });
});

describe('assembleUserData', () => {
  let catalog: Awaited<ReturnType<typeof loadCatalog>>;

  beforeAll(async () => {
    catalog = await loadCatalog(catalogDir);
  });

  it('wraps modules in markers and injects options', async () => {
    const spec = parseUserDataSpec({
      modules: ['base-apt', 'sudo-user', 'node', 'ufw'],
      options: {
        node: { version: '20' },
        ufw: { ports: [22, 8080] },
      },
    });

    const result = await assembleUserData({ spec, catalog, preserveCustom: true });
    expect(result.script.startsWith('#!/bin/bash')).toBe(true);
    expect(result.script).toContain(MODULE_BEGIN('node'));
    expect(result.script).toContain(MODULE_END('node'));
    expect(result.script).toContain('setup_20.x');
    expect(result.script).toContain('ufw allow 8080');
    expect(result.script).toContain(CUSTOM_BEGIN);
    expect(result.script).toContain(CUSTOM_END);
    expect(result.requiredVars).toContain('sudo_username');
    expect(result.requiredVars).toContain('sudo_password');
  });

  it('preserves CUSTOM region on regenerate', async () => {
    const existing = [
      '#!/bin/bash',
      MODULE_BEGIN('base-apt'),
      'old',
      MODULE_END('base-apt'),
      CUSTOM_BEGIN,
      'echo "my app setup"',
      CUSTOM_END,
      '',
    ].join('\n');

    const spec = parseUserDataSpec({ modules: ['base-apt'] });
    const result = await assembleUserData({
      spec,
      catalog,
      existingContent: existing,
      preserveCustom: true,
    });

    expect(extractCustomRegion(result.script)).toContain('echo "my app setup"');
  });

  it('discards CUSTOM when preserveCustom is false', async () => {
    const existing = [
      CUSTOM_BEGIN,
      'echo keep-me',
      CUSTOM_END,
    ].join('\n');

    const spec = parseUserDataSpec({ modules: ['base-apt'] });
    const result = await assembleUserData({
      spec,
      catalog,
      existingContent: existing,
      preserveCustom: false,
    });

    expect(result.script).not.toContain('echo keep-me');
    expect(result.script).toContain('Add project-specific bootstrap');
  });

  it('assembles node-host + external-volume with expected sections', async () => {
    const modules = [...expandPreset('node-host'), 'external-volume'];
    const spec = parseUserDataSpec({
      preset: 'node-host',
      modules,
      options: {
        node: { version: '24' },
        ufw: { ports: [22, 80, 443, 2222] },
      },
    });

    const result = await assembleUserData({ spec, catalog });
    for (const id of modules) {
      expect(result.script).toContain(MODULE_BEGIN(id));
    }
    expect(result.script).toContain('Installing fish shell');
    expect(result.script).toContain('Installing Docker Compose');
    expect(result.script).toContain('/etc/boundary/volume_path');
    expect(result.orderedModules.indexOf('sudo-user')).toBeLessThan(
      result.orderedModules.indexOf('docker')
    );
  });

  it('bakes github-clone url/path/branch and seeds CUSTOM stub', async () => {
    const spec = parseUserDataSpec({
      modules: ['base-apt', 'git', 'sudo-user', 'github-clone'],
      options: {
        'github-clone': {
          url: 'https://github.com/org/my-app.git',
          path: 'my-app',
          branch: 'main',
        },
      },
    });

    const result = await assembleUserData({ spec, catalog, preserveCustom: true });
    expect(result.script).toContain(MODULE_BEGIN('github-clone'));
    expect(result.script).toContain('https://github.com/org/my-app.git');
    expect(result.script).toContain('APP_REL_DIR="my-app"');
    expect(result.script).toContain('REPO_BRANCH="main"');
    expect(result.script).toContain('BRANCH_ARGS="--branch main --single-branch"');
    expect(result.script).toContain('remote set-url origin');
    expect(result.script).toContain('pull --ff-only');
    expect(result.script).not.toContain('__BOUNDARY_');
    expect(result.script).toContain('github_access_token');
    expect(result.script).toContain('[ -n "${github_access_token}" ]');
    expect(result.requiredVars).toContain('github_access_token');
    expect(result.requiredVars).not.toContain('github_repo_url');

    const custom = extractCustomRegion(result.script);
    expect(custom).toContain('APP_DIR="/home/${sudo_username}/my-app"');
    expect(custom).toContain('cd "$APP_DIR"');
    expect(custom).toContain('Add your app startup command below');
  });

  it('uses env placeholders when github-clone url is not in options', async () => {
    const spec = parseUserDataSpec({
      modules: ['git', 'sudo-user', 'github-clone'],
      options: {},
    });

    const result = await assembleUserData({ spec, catalog });
    expect(result.script).toContain('REPO_URL_RAW="${github_repo_url}"');
    expect(result.script).toContain('REPO_BRANCH=""');
    expect(result.script).toContain('github_repo_branch');
    expect(result.script).toContain('--single-branch');
    expect(result.requiredVars).toContain('github_repo_url');
    expect(result.requiredVars).toContain('github_access_token');
  });

  it('auto-includes github-clone when only options.github-clone is set', async () => {
    const spec = parseUserDataSpec({
      modules: ['base-apt', 'git', 'sudo-user'],
      options: {
        'github-clone': { url: 'https://github.com/org/app.git' },
      },
    });

    const result = await assembleUserData({ spec, catalog });
    expect(result.orderedModules).toContain('github-clone');
    expect(result.script).toContain(MODULE_BEGIN('github-clone'));
  });

  it('bakes swap size_gb into fallocate/dd placeholders', async () => {
    const spec = parseUserDataSpec({
      modules: ['base-apt', 'swap'],
      options: { swap: { size_gb: 4 } },
    });

    const result = await assembleUserData({ spec, catalog });
    expect(result.script).toContain(MODULE_BEGIN('swap'));
    expect(result.script).toContain('fallocate -l 4G /swapfile');
    expect(result.script).toContain('count=4096');
    expect(result.script).toContain('vm.swappiness=10');
    expect(result.script).not.toContain('__BOUNDARY_SWAP_');
  });

  it('defaults swap size to 2G when options.swap is omitted', async () => {
    const spec = parseUserDataSpec({ modules: ['swap'] });
    expect(resolveSwapSizeGb(spec.options)).toBe(2);

    const result = await assembleUserData({ spec, catalog });
    expect(result.script).toContain('fallocate -l 2G /swapfile');
    expect(result.script).toContain('count=2048');
  });

  it('preserves existing CUSTOM when github-clone is present', async () => {
    const existing = [
      CUSTOM_BEGIN,
      'echo "keep my bootstrap"',
      CUSTOM_END,
    ].join('\n');

    const spec = parseUserDataSpec({
      modules: ['git', 'sudo-user', 'github-clone'],
      options: {
        'github-clone': { url: 'https://github.com/org/app.git' },
      },
    });

    const result = await assembleUserData({
      spec,
      catalog,
      existingContent: existing,
      preserveCustom: true,
    });

    expect(extractCustomRegion(result.script)).toContain('echo "keep my bootstrap"');
    expect(extractCustomRegion(result.script)).not.toContain('Add your app startup command');
  });
});

describe('spec helpers', () => {
  it('buildSpecFromInit expands preset and merges hints', () => {
    const spec = buildSpecFromInit({
      preset: 'docker-host',
      hintModules: ['external-volume'],
    });
    expect(spec.modules).toContain('docker');
    expect(spec.modules).toContain('external-volume');
    expect(spec.preset).toBe('docker-host');
  });

  it('buildSpecFromInit auto-includes github-clone from options', () => {
    const spec = buildSpecFromInit({
      preset: 'docker-host',
      options: {
        'github-clone': { url: 'https://github.com/org/app.git', path: 'app' },
      },
    });
    expect(spec.modules).toContain('github-clone');
  });

  it('hintsFromInfrastructureConfig suggests volume and http ports', () => {
    const hints = hintsFromInfrastructureConfig({
      infrastructure: {
        storage: { external_volume: { enabled: true } },
        networking: { domains: ['example.com'] },
      },
    });
    expect(hints.modules).toEqual(['external-volume']);
    expect(hints.ufwPorts).toEqual([22, 80, 443]);
  });

  it('extractUserDataSpecFromConfig reads initialization.user_data', () => {
    const spec = extractUserDataSpecFromConfig({
      infrastructure: {
        initialization: {
          startup_script: 'user_data',
          user_data: {
            preset: 'node-host',
            modules: ['base-apt', 'sudo-user', 'node'],
            options: { node: { version: '20' } },
          },
        },
      },
    });
    expect(spec?.modules).toEqual(['base-apt', 'sudo-user', 'node']);
    expect(spec?.options?.node?.version).toBe('20');
    expect(extractUserDataSpecFromConfig({ infrastructure: {} })).toBeNull();
  });

  it('stripCustomRegion and diff ignore custom body', () => {
    const a = `gen\n${CUSTOM_BEGIN}\nold\n${CUSTOM_END}\n`;
    const b = `gen\n${CUSTOM_BEGIN}\nnew\n${CUSTOM_END}\n`;
    expect(stripCustomRegion(a).trim()).toBe('gen');
    expect(diffGeneratedScripts(a, b).trim()).toBe('');
  });
});

describe('validateSwapAgainstCompute', () => {
  it('is a no-op when swap module is not listed', () => {
    const spec = parseUserDataSpec({ modules: ['base-apt'] });
    const result = validateSwapAgainstCompute(spec, { ram_gb: 2, disk_gb: 25 });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('warns when swap is larger than RAM but within 2×', () => {
    const spec = parseUserDataSpec({
      modules: ['swap'],
      options: { swap: { size_gb: 2 } },
    });
    const result = validateSwapAgainstCompute(spec, { ram_gb: 1, disk_gb: 25 });
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => /larger than compute.ram_gb=1/.test(w))).toBe(true);
  });

  it('errors when swap exceeds 2× RAM', () => {
    const spec = parseUserDataSpec({
      modules: ['swap'],
      options: { swap: { size_gb: 8 } },
    });
    const result = validateSwapAgainstCompute(spec, { ram_gb: 2, disk_gb: 40 });
    expect(result.errors.some((e) => /exceeds 2× compute.ram_gb=2/.test(e))).toBe(true);
  });

  it('errors when swap is greater than or equal to disk', () => {
    const spec = parseUserDataSpec({
      modules: ['swap'],
      options: { swap: { size_gb: 25 } },
    });
    const result = validateSwapAgainstCompute(spec, { ram_gb: 32, disk_gb: 25 });
    expect(result.errors.some((e) => /must be less than compute.disk_gb=25/.test(e))).toBe(true);
  });

  it('warns when compute sizing is missing', () => {
    const spec = parseUserDataSpec({ modules: ['swap'] });
    const result = validateSwapAgainstCompute(spec, {});
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => /missing/.test(w))).toBe(true);
  });
});

describe('resolveUserDataSpec / writeUserDataSpecToInfraConfig', () => {
  it('writes and resolves spec from infra.json', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-'));
    try {
      await fs.writeJson(path.join(dir, 'infra.json'), {
        infrastructure: {
          compute: { ubuntu_version: '24.04', vcpus: 1, ram_gb: 1, disk_gb: 25 },
          storage: { external_volume: { enabled: true } },
          networking: { domains: [] },
          access: { ssh_public_key: 'ssh-ed25519 AAAA test' },
        },
      });

      const spec = buildSpecFromInit({
        preset: 'docker-host',
        hintModules: ['external-volume'],
      });
      const written = await writeUserDataSpecToInfraConfig(dir, spec);
      expect(written.filePath).toBe(path.join(dir, 'infra.json'));

      const cfg = await fs.readJson(written.filePath);
      expect(cfg.infrastructure.initialization.startup_script).toBe('user_data');
      expect(cfg.infrastructure.initialization.user_data.modules).toContain('external-volume');
      expect(cfg.infrastructure.compute.vcpus).toBe(1);

      const resolved = await resolveUserDataSpec(dir);
      expect(resolved.source).toBe('infra');
      expect(resolved.spec.modules).toContain('docker');

      await expect(writeUserDataSpecToInfraConfig(dir, spec)).rejects.toThrow(/already exists/);
      await writeUserDataSpecToInfraConfig(dir, spec, { force: true });
    } finally {
      await fs.remove(dir);
    }
  });

  it('keeps {{vars.*}} in generated modules so deploy resolves them per environment', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-vars-'));
    try {
      await fs.writeJson(path.join(dir, 'infra.json'), {
        vars: { branch: 'main' },
        infrastructure: {
          initialization: {
            user_data: {
              modules: ['git', 'github-clone'],
              options: {
                'github-clone': { url: 'https://github.com/org/app.git', branch: '{{vars.branch}}' },
              },
            },
          },
        },
      });

      const resolved = await resolveUserDataSpec(dir);
      const { script: content } = await assembleUserData({ spec: resolved.spec, existingContent: null });
      expect(content).toContain('REPO_BRANCH="{{vars.branch}}"');

      expect(applyScriptTemplates(content, { project: 'app', environment: 'production', vars: { branch: 'main' } }))
        .toContain('BRANCH_ARGS="--branch main --single-branch"');
      expect(applyScriptTemplates(content, { project: 'app', environment: 'staging', vars: { branch: 'staging' } }))
        .toContain('BRANCH_ARGS="--branch staging --single-branch"');
    } finally {
      await fs.remove(dir);
    }
  });

  it('writes the spec without resolving or clobbering placeholders', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-write-'));
    try {
      const infraPath = path.join(dir, 'infra.json');
      await fs.writeJson(infraPath, {
        vars: { domain: 'example.com' },
        infrastructure: { networking: { domains: ['api.{{vars.domain}}'] } },
      });
      const spec = buildSpecFromInit({ preset: 'docker-host' });

      await writeUserDataSpecToInfraConfig(dir, spec);
      const cfg = await fs.readJson(infraPath);
      expect(cfg.vars).toEqual({ domain: 'example.com' });
      expect(cfg.infrastructure.networking.domains).toEqual(['api.{{vars.domain}}']);

      const broken = { vars: {}, infrastructure: { networking: { domains: ['{{vars.domain}}'] } } };
      await fs.writeJson(infraPath, broken);
      await expect(writeUserDataSpecToInfraConfig(dir, spec, { force: true })).rejects.toThrow(
        /\{\{vars\.domain\}\}/
      );
      expect(await fs.readJson(infraPath)).toEqual(broken);
    } finally {
      await fs.remove(dir);
    }
  });

  it('falls back to legacy user-data.spec.json', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-legacy-'));
    try {
      await fs.writeJson(path.join(dir, 'infra.json'), {
        infrastructure: { compute: { ubuntu_version: '24.04' } },
      });
      await fs.writeJson(path.join(dir, 'user-data.spec.json'), {
        modules: ['base-apt', 'ufw'],
      });

      const resolved = await resolveUserDataSpec(dir);
      expect(resolved.source).toBe('legacy-file');
      expect(resolved.spec.modules).toEqual(['base-apt', 'ufw']);
    } finally {
      await fs.remove(dir);
    }
  });
});
