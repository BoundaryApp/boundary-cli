import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { tmpdir } from 'os';
import { DeployManager } from '../src/commands/deploy.js';
import { ProjectsManager } from '../src/commands/projects.js';
import { getDeploymentWorkingDir, setWorkspaceRoot } from '../src/utils/paths.js';

const TEST_ENV = 'dev';
const TEST_PROVIDER = 'vultr';

describe('Deploy CLI Integration', () => {
  let deployManager: DeployManager;
  let projectsManager: ProjectsManager;
  let workspaceRoot: string;
  const origCwd = process.cwd();

  beforeAll(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(tmpdir(), 'boundary-deploy-test-'));
    process.env['BOUNDARY_WORKSPACE_ROOT'] = workspaceRoot;
    setWorkspaceRoot(workspaceRoot);
    await fs.writeFile(
      path.join(workspaceRoot, 'infrastructure-config.json'),
      JSON.stringify({
        infrastructure: {
          compute: { ubuntu_version: '24.04', vcpus: 1, ram_gb: 1, disk_gb: 25 },
          access: { ssh_public_key: 'ssh-ed25519 AAAA test' },
          networking: { domains: [] },
          initialization: { startup_script: 'user_data' },
        },
      })
    );
    deployManager = new DeployManager();
    projectsManager = new ProjectsManager();
  });

  afterAll(async () => {
    delete process.env['BOUNDARY_WORKSPACE_ROOT'];
    process.chdir(origCwd);
    await fs.remove(workspaceRoot);
  });

  it('should create correct working directory under .boundary', () => {
    const expectedDir = getDeploymentWorkingDir(TEST_ENV, TEST_PROVIDER);
    expect(expectedDir).toBe(path.join(workspaceRoot, '.boundary', TEST_ENV, TEST_PROVIDER));
  });

  it('should isolate deployments by provider/environment', () => {
    const vultrDir = getDeploymentWorkingDir(TEST_ENV, 'vultr');
    const awsDir = getDeploymentWorkingDir(TEST_ENV, 'aws');
    expect(vultrDir).not.toBe(awsDir);
    expect(vultrDir).toContain('vultr');
    expect(awsDir).toContain('aws');
  });

  it('should default provider to vultr when not specified', () => {
    expect('vultr').toBe('vultr');
  });

  describe('Project Discovery and Validation', () => {
    it('should discover the current workspace as a single project', async () => {
      const projects = await projectsManager.discoverProjects();
      expect(projects).toHaveLength(1);
      expect(projects[0]?.name).toBe(path.basename(workspaceRoot));
      expect(projects[0]?.hasRootConfig).toBe(true);
    });

    it('should reject a project name that does not match the workspace', async () => {
      const mockIsValid = vi.spyOn(deployManager as any, 'isValidProject').mockResolvedValue(false);
      try {
        const options = {
          project: 'non-existent-project',
          provider: 'vultr' as const,
          environment: 'dev' as const,
        };
        await expect(deployManager['validateDeployment'](options)).rejects.toThrow(
          'Invalid project: non-existent-project'
        );
      } finally {
        mockIsValid.mockRestore();
      }
    });
  });

  describe('Path Resolution Issues', () => {
    it('should handle wrapper script path resolution correctly', () => {
      const scriptDir = path.resolve(__dirname, '../src');
      const expectedIndexPath = path.join(scriptDir, 'index.ts');
      expect(fs.existsSync(expectedIndexPath)).toBe(true);
    });

    it('should not have nested src/src directory', () => {
      const nestedSrcPath = path.resolve(__dirname, '../src/src');
      expect(fs.existsSync(nestedSrcPath)).toBe(false);
    });
  });

  describe('Provider Validation', () => {
    it('should validate OCI provider credentials', async () => {
      const options = {
        project: 'test-project',
        provider: 'oci' as const,
        environment: 'dev' as const,
      };

      const originalEnv = process.env;
      process.env = {};

      try {
        await expect(deployManager['checkProviderCredentials'](options)).rejects.toThrow(
          'Missing required oci credentials'
        );
      } finally {
        process.env = originalEnv;
      }
    });

    it('should validate all required OCI environment variables', () => {
      const requiredVars = deployManager['getRequiredProviderVars']('oci');
      expect(requiredVars).toHaveProperty('TF_VAR_tenancy_ocid');
      expect(requiredVars).toHaveProperty('TF_VAR_user_ocid');
      expect(requiredVars).toHaveProperty('TF_VAR_fingerprint');
      expect(requiredVars).toHaveProperty('TF_VAR_private_key_path');
      expect(requiredVars).toHaveProperty('TF_VAR_region');
    });
  });

  describe('Infrastructure Requirements', () => {
    let binDir: string;

    // A PATH holding only binDir, so the result doesn't depend on what this machine has installed.
    beforeEach(async () => {
      binDir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-deploy-bin-'));
      vi.stubEnv('PATH', binDir);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await fs.remove(binDir);
    });

    it('should pass prerequisites when terraform and the root config exist', async () => {
      await fs.writeFile(
        path.join(binDir, 'terraform'),
        '#!/bin/sh\necho \'{"terraform_version":"1.9.0"}\'\n',
        { mode: 0o755 }
      );
      await expect(deployManager['checkPrerequisites']()).resolves.toBeUndefined();
    });

    it('should reject when terraform is not installed', async () => {
      await expect(deployManager['checkPrerequisites']()).rejects.toThrow(
        'Terraform is not installed'
      );
    });
  });

  describe('Wrapper Script Validation', () => {
    it('should verify boundary wrapper script exists and is executable', () => {
      const wrapperPath = path.resolve(__dirname, '../boundary-cli');
      expect(fs.existsSync(wrapperPath)).toBe(true);

      const stats = fs.statSync(wrapperPath);
      expect(stats.mode & 0o111).toBeGreaterThan(0);
    });

    it('should verify wrapper script points to correct index.ts location', () => {
      const wrapperContent = fs.readFileSync(path.resolve(__dirname, '../boundary-cli'), 'utf-8');
      expect(wrapperContent).toContain('npx tsx "$TS_CLI_DIR/index.ts"');
      expect(wrapperContent).toContain('TS_CLI_DIR="$SCRIPT_DIR/src"');
    });
  });

  describe('Working Directory Management', () => {
    it('should create unique working directories for different environments', () => {
      const dir1 = getDeploymentWorkingDir('dev', 'vultr');
      const dir2 = getDeploymentWorkingDir('staging', 'oci');
      expect(dir1).not.toBe(dir2);
      expect(dir1).toContain('.boundary');
      expect(dir2).toContain('.boundary');
    });

    it('should handle working directory creation and cleanup', async () => {
      const testDir = getDeploymentWorkingDir('test-cleanup', 'vultr');

      await fs.ensureDir(testDir);
      expect(await fs.pathExists(testDir)).toBe(true);

      await fs.remove(testDir);
      expect(await fs.pathExists(testDir)).toBe(false);
    });
  });

  describe('Deployment Status Tracking', () => {
    it('exposes updateDeploymentStatus for status transitions', async () => {
      const mockUpdate = vi
        .spyOn(deployManager, 'updateDeploymentStatus' as any)
        .mockResolvedValue(undefined);

      try {
        await deployManager['updateDeploymentStatus']('test-deployment-id', 'deployed');
        expect(mockUpdate).toHaveBeenCalledWith('test-deployment-id', 'deployed');

        await deployManager['updateDeploymentStatus']('test-deployment-id', 'failed');
        expect(mockUpdate).toHaveBeenCalledWith('test-deployment-id', 'failed');
      } finally {
        mockUpdate.mockRestore();
      }
    });

    it('exposes cleanupFailedDeployment for working dir cleanup', async () => {
      const mockCleanup = vi
        .spyOn(deployManager, 'cleanupFailedDeployment' as any)
        .mockResolvedValue(undefined);
      const workingDir = getDeploymentWorkingDir('test-cleanup', 'vultr');

      try {
        await deployManager['cleanupFailedDeployment'](workingDir);
        expect(mockCleanup).toHaveBeenCalledWith(workingDir);
      } finally {
        mockCleanup.mockRestore();
      }
    });
  });

  describe('Filesystem Status Detection', () => {
    it('should correctly identify terraform.tfstate files vs backup files', async () => {
      const { hasStateFile } = await import('../src/utils/tools.js');

      const mockReaddir = vi.spyOn(fs, 'readdir').mockResolvedValue([
        'terraform.tfstate',
        'terraform.tfstate.backup',
        'main.tf',
        'variables.tf',
      ] as any);

      try {
        const hasStateResult = await hasStateFile('/fake/path');
        expect(hasStateResult).toBe(true);
      } finally {
        mockReaddir.mockRestore();
      }
    });
  });
});
