import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import {
  discoverFilesystemDeployments,
  hasConfigFiles,
  hasStateFile,
  hasPlanFile,
  hasTerraformState,
} from '../src/utils/tools';

// Integration test for filesystem deployment discovery under .boundary/<env>/<provider>

describe('Filesystem Deployment Discovery - Integration Tests', () => {
  const testRoot = path.resolve(__dirname, '../.boundary-integration-test');
  const project = 'integration-test-project';
  const env = 'integration-test-env';
  const provider = 'integration-test-provider';
  const deploymentPath = path.join(testRoot, env, provider);

  beforeEach(async () => {
    await fs.remove(testRoot);
    await fs.ensureDir(deploymentPath);
  });

  afterEach(async () => {
    await fs.remove(testRoot);
  });

  it('should discover a deployment with all required config files and state', async () => {
    await fs.writeFile(path.join(deploymentPath, 'main.tf'), '# Test main.tf');
    await fs.writeFile(path.join(deploymentPath, 'variables.tf'), '# Test variables.tf');
    await fs.writeFile(path.join(deploymentPath, 'providers.tf'), '# Test providers.tf');
    await fs.writeFile(path.join(deploymentPath, 'terraform.tfstate'), '{"version": 4}');
    await fs.ensureDir(path.join(deploymentPath, '.terraform'));
    await fs.writeFile(
      path.join(deploymentPath, '.terraform', 'terraform.tfstate'),
      '{"version": 4}'
    );

    const results = await discoverFilesystemDeployments(testRoot, { project });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      project,
      environment: env,
      provider,
      status: 'configured',
      hasConfigFiles: true,
      hasTerraformState: true,
      deploymentPath,
    });

    expect(await hasConfigFiles(deploymentPath)).toBe(true);
    expect(await hasStateFile(deploymentPath)).toBe(true);
    expect(await hasTerraformState(deploymentPath)).toBe(true);
  });

  it('should discover a deployment with only config files (no state)', async () => {
    await fs.writeFile(path.join(deploymentPath, 'main.tf'), '# Test main.tf');
    await fs.writeFile(path.join(deploymentPath, 'variables.tf'), '# Test variables.tf');
    await fs.writeFile(path.join(deploymentPath, 'providers.tf'), '# Test providers.tf');

    const results = await discoverFilesystemDeployments(testRoot, { project });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      project,
      environment: env,
      provider,
      status: 'configured',
      hasConfigFiles: true,
      hasTerraformState: false,
      deploymentPath,
    });
  });

  it('should skip logs directory under .boundary', async () => {
    const logsPath = path.join(testRoot, 'logs');
    await fs.ensureDir(logsPath);
    await fs.writeFile(path.join(logsPath, 'combined.log'), 'test');

    const results = await discoverFilesystemDeployments(testRoot, { project });
    expect(results).toHaveLength(0);
  });

  it('should skip hidden directories under .boundary', async () => {
    // A stray .boundary/.boundary/, left by a run started inside .boundary/.
    const hiddenPath = path.join(testRoot, '.boundary', 'vultr');
    await fs.ensureDir(hiddenPath);
    await fs.writeFile(path.join(hiddenPath, 'main.tf'), '# Test');
    await fs.writeFile(path.join(hiddenPath, 'variables.tf'), '# Test');
    await fs.writeFile(path.join(hiddenPath, 'providers.tf'), '# Test');

    const results = await discoverFilesystemDeployments(testRoot, { project });
    expect(results).toHaveLength(0);
  });

  it('should filter by environment and provider', async () => {
    await fs.writeFile(path.join(deploymentPath, 'main.tf'), '# Test main.tf');
    await fs.writeFile(path.join(deploymentPath, 'variables.tf'), '# Test variables.tf');
    await fs.writeFile(path.join(deploymentPath, 'providers.tf'), '# Test providers.tf');

    const otherPath = path.join(testRoot, 'staging', 'vultr');
    await fs.ensureDir(otherPath);
    await fs.writeFile(path.join(otherPath, 'main.tf'), '# Test');
    await fs.writeFile(path.join(otherPath, 'variables.tf'), '# Test');
    await fs.writeFile(path.join(otherPath, 'providers.tf'), '# Test');

    const filtered = await discoverFilesystemDeployments(testRoot, {
      project,
      environment: env,
      provider,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.environment).toBe(env);
    expect(filtered[0]?.provider).toBe(provider);
  });

  it('should detect plan files', async () => {
    await fs.writeFile(path.join(deploymentPath, 'main.tf'), '# Test');
    await fs.writeFile(path.join(deploymentPath, 'variables.tf'), '# Test');
    await fs.writeFile(path.join(deploymentPath, 'providers.tf'), '# Test');
    await fs.writeFile(path.join(deploymentPath, 'terraform.tfplan'), 'plan');

    expect(await hasPlanFile(deploymentPath)).toBe(true);
  });
});
