import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import { deepMerge, findInfrastructureConfig } from '../src/utils/config-loader';

describe('deepMerge', () => {
  it('merges nested objects and lets override win', () => {
    const base = { a: 1, nested: { x: 1, y: 2 }, keep: true };
    const override = { nested: { y: 99, z: 3 }, a: 2 };
    expect(deepMerge(base, override)).toEqual({
      a: 2,
      nested: { x: 1, y: 99, z: 3 },
      keep: true,
    });
  });

  it('replaces arrays wholesale', () => {
    const base = { domains: ['a.com', 'b.com'], tags: ['one'] };
    const override = { domains: ['c.com'] };
    expect(deepMerge(base, override)).toEqual({
      domains: ['c.com'],
      tags: ['one'],
    });
  });

  it('replaces primitives and returns override when base is not an object', () => {
    expect(deepMerge(1 as any, 2)).toBe(2);
    expect(deepMerge([1, 2] as any, [3])).toEqual([3]);
  });
});

describe('findInfrastructureConfig with environment overrides', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `boundary-cfg-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await fs.ensureDir(root);
    await fs.writeJson(join(root, 'infra.json'), {
      infrastructure: {
        compute: { vcpus: 2, ram_gb: 4 },
        networking: { domains: ['base.example'] },
      },
    });
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  it('loads base config without environment', async () => {
    const { filePath, overridePath, config } = await findInfrastructureConfig({
      projectRoot: root,
    });
    expect(filePath).toBe(join(root, 'infra.json'));
    expect(overridePath).toBeUndefined();
    expect(config.infrastructure.compute.vcpus).toBe(2);
  });

  it('deep-merges infra.<env>.json when present', async () => {
    await fs.writeJson(join(root, 'infra.dev.json'), {
      infrastructure: {
        compute: { ram_gb: 16 },
        networking: { domains: ['dev.example'] },
      },
    });

    const { overridePath, config } = await findInfrastructureConfig({
      projectRoot: root,
      environment: 'dev',
    });

    expect(overridePath).toBe(join(root, 'infra.dev.json'));
    expect(config.infrastructure.compute.vcpus).toBe(2);
    expect(config.infrastructure.compute.ram_gb).toBe(16);
    expect(config.infrastructure.networking.domains).toEqual(['dev.example']);
  });

  it('ignores missing override for the environment', async () => {
    const { overridePath, config } = await findInfrastructureConfig({
      projectRoot: root,
      environment: 'production',
    });
    expect(overridePath).toBeUndefined();
    expect(config.infrastructure.compute.ram_gb).toBe(4);
  });

  it('supports infrastructure-config.<env>.json naming', async () => {
    await fs.remove(join(root, 'infra.json'));
    await fs.writeJson(join(root, 'infrastructure-config.json'), {
      infrastructure: { compute: { vcpus: 1 } },
    });
    await fs.writeJson(join(root, 'infrastructure-config.staging.json'), {
      infrastructure: { compute: { vcpus: 8 } },
    });

    const { overridePath, config } = await findInfrastructureConfig({
      projectRoot: root,
      environment: 'staging',
    });
    expect(overridePath).toContain('infrastructure-config.staging.json');
    expect(config.infrastructure.compute.vcpus).toBe(8);
  });

  it('uses the top-level project for {{project}} and rejects it in overrides', async () => {
    await fs.writeJson(join(root, 'infra.json'), {
      project: 'my-site',
      vars: { tag: '{{project}}-{{environment}}' },
      infrastructure: { compute: { vcpus: 2 } },
    });

    const { config } = await findInfrastructureConfig({ projectRoot: root, environment: 'dev' });
    expect(config.vars.tag).toBe('my-site-dev');

    await fs.writeJson(join(root, 'infra.dev.json'), { project: 'other' });
    await expect(
      findInfrastructureConfig({ projectRoot: root, environment: 'dev' })
    ).rejects.toThrow(/can only be set in infra\.json/);
  });
});
