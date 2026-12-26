import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { classifyDeploymentDrift } from '../src/utils/repair-drift';

describe('repair drift classification', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repair-test-'));
  });

  afterEach(async () => {
    await fs.remove(tmp).catch(() => {});
  });

  it('reports missing_dir when path does not exist', async () => {
    const p = path.join(tmp, 'nope');
    const c = await classifyDeploymentDrift(p);
    expect(c.driftKinds).toEqual(['missing_dir']);
    expect(c.needsGenerate).toBe(true);
    expect(c.needsImport).toBe(true);
  });

  it('reports missing_config when directory empty', async () => {
    const dep = path.join(tmp, 'proj', 'env', 'hetzner');
    await fs.ensureDir(dep);
    const c = await classifyDeploymentDrift(dep);
    expect(c.driftKinds).toContain('missing_config');
    expect(c.needsGenerate).toBe(true);
  });

  it('reports missing_state_or_outputs when config present but no state', async () => {
    const dep = path.join(tmp, 'proj', 'env', 'hetzner');
    await fs.ensureDir(dep);
    await fs.writeFile(path.join(dep, 'main.tf'), 'resource "null_resource" "x" {}\n');
    await fs.writeFile(path.join(dep, 'variables.tf'), 'variable "x" { default = "" }\n');
    await fs.writeFile(path.join(dep, 'providers.tf'), 'terraform { required_providers {} }\n');
    const c = await classifyDeploymentDrift(dep);
    expect(c.driftKinds).toContain('missing_state_or_outputs');
    expect(c.needsGenerate).toBe(false);
    expect(c.needsImport).toBe(true);
  });

  it('reports no drift when config and state outputs exist', async () => {
    const dep = path.join(tmp, 'proj', 'env', 'hetzner');
    await fs.ensureDir(dep);
    await fs.writeFile(path.join(dep, 'main.tf'), 'resource "null_resource" "x" {}\n');
    await fs.writeFile(path.join(dep, 'variables.tf'), 'variable "x" { default = "" }\n');
    await fs.writeFile(path.join(dep, 'providers.tf'), 'terraform { required_providers {} }\n');
    const state = {
      version: 4,
      outputs: {
        public_ip: { value: '1.2.3.4' }
      }
    };
    await fs.writeJson(path.join(dep, 'terraform.tfstate'), state);
    const c = await classifyDeploymentDrift(dep);
    expect(c.driftKinds).toEqual([]);
  });
});
