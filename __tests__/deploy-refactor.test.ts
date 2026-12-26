import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { DeployManager } from '../src/commands/deploy';
import { TerraformGenerator } from '../src/utils/terraform-generator';
import type { Provider } from '../src/types';

// Mock dependencies
vi.mock('fs-extra');
vi.mock('../src/utils/terraform-generator');
vi.mock('../src/commands/projects');
vi.mock('../src/utils/env');
vi.mock('../src/commands/preflight');
vi.mock('../src/providers/vultr-ip');
vi.mock('child_process');
vi.mock('../src/utils/vultr-ssh-key', () => ({ findVultrSshKeyId: vi.fn().mockResolvedValue(null) }));

describe('DeployManager - Refactored', () => {
  let deployManager: DeployManager;
  let mockOptions: any;

  beforeEach(() => {
    deployManager = new DeployManager();
    
    mockOptions = {
      project: 'test-project',
      provider: 'vultr' as Provider,
      environment: 'dev',
      userDataScript: 'user_data',
      dryRun: false,
      force: false,
      skipPostflight: false,
      skipDnsChecks: false,
      skipPreflight: false,
      workingDir: '/tmp/test-deploy',
      allocateReservedIP: false,
      region: 'ewr'
    };

    // Mock environment variables
    process.env.TF_VAR_vultr_region = 'ewr';
    process.env.TF_VAR_vultr_api_key = 'test-vultr-key';
    process.env.TF_VAR_cloudflare_api_token = 'test-cloudflare-token';
    process.env.TF_VAR_cloudflare_zone_id = 'test-zone-id';
    process.env.TF_VAR_tenancy_ocid = 'test-tenancy-ocid';
    process.env.TF_VAR_user_ocid = 'test-user-ocid';
    process.env.TF_VAR_fingerprint = 'test-fingerprint';
    process.env.TF_VAR_private_key_path = 'test-key-path';
    process.env.TF_VAR_region = 'us-ashburn-1';

    // Reset mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    
    // Clean up environment variables
    delete process.env.TF_VAR_vultr_region;
    delete process.env.TF_VAR_vultr_api_key;
    delete process.env.TF_VAR_cloudflare_api_token;
    delete process.env.TF_VAR_cloudflare_zone_id;
    delete process.env.TF_VAR_tenancy_ocid;
    delete process.env.TF_VAR_user_ocid;
    delete process.env.TF_VAR_fingerprint;
    delete process.env.TF_VAR_private_key_path;
    delete process.env.TF_VAR_region;
  });

  describe('convertConfig', () => {
    it('should use TerraformGenerator instead of old module approach', async () => {
      const mockReadFile = vi.mocked(fs.readFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockTerraformGenerator = vi.mocked(TerraformGenerator);

      // Mock infrastructure config
      const mockInfrastructureConfig = {
        infrastructure: {
          compute: {
            ubuntu_version: '24.04',
            vcpus: 2,
            ram_gb: 8,
            disk_gb: 20
          },
          storage: {
            external_volume: {
              enabled: true,
              size_gb: 80,
              mount_directory: '/mnt/data'
            }
          },
          access: {
            ssh_public_key: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... test-key'
          },
          networking: {
            domains: ['api.test.com', 'docs.test.com']
          },
          initialization: {
            startup_script: '#!/bin/bash\necho "Test setup complete"'
          }
        }
      };

      mockPathExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue(JSON.stringify(mockInfrastructureConfig) as any);
      mockWriteFile.mockResolvedValue(undefined as any);

      // Mock TerraformGenerator instance
      const mockGeneratorInstance = {
        generateTerraformConfig: vi.fn().mockResolvedValue(undefined)
      };
      mockTerraformGenerator.mockImplementation(() => mockGeneratorInstance as any);

      // Call the private method using any
      await (deployManager as any).convertConfig(mockOptions);

      // Verify TerraformGenerator was used
      expect(mockTerraformGenerator).toHaveBeenCalled();
      expect(mockGeneratorInstance.generateTerraformConfig).toHaveBeenCalledWith({
        project: 'test-project',
        provider: 'vultr',
        environment: 'dev',
        workingDir: '/tmp/test-deploy',
        infrastructureConfig: mockInfrastructureConfig.infrastructure,
        userDataScript: 'user_data',
        dryRun: false,
        vultrSshKeyId: null
      });

      // Verify terraform.tfvars was generated
      expect(mockWriteFile).toHaveBeenCalledWith(
        path.join('/tmp/test-deploy', 'terraform.tfvars'),
        expect.any(String)
      );
    });

    it('should handle missing project-specific config and fallback to root', async () => {
      const mockReadFile = vi.mocked(fs.readFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockTerraformGenerator = vi.mocked(TerraformGenerator);

      // Mock that project-specific config doesn't exist but root config does
      mockPathExists
        .mockResolvedValueOnce(false) // Project-specific config doesn't exist
        .mockResolvedValueOnce(true); // Root config exists

      const mockInfrastructureConfig = {
        infrastructure: {
          compute: { ubuntu_version: '24.04', vcpus: 2, ram_gb: 8, disk_gb: 20 },
          storage: { external_volume: { enabled: false, size_gb: 50, mount_directory: '/mnt/data' } },
          access: { ssh_public_key: 'test-key' },
          networking: { domains: ['test.com'] },
          initialization: { startup_script: 'echo "test"' }
        }
      };

      mockReadFile.mockResolvedValue(JSON.stringify(mockInfrastructureConfig) as any);
      mockWriteFile.mockResolvedValue(undefined as any);

      const mockGeneratorInstance = {
        generateTerraformConfig: vi.fn().mockResolvedValue(undefined)
      };
      mockTerraformGenerator.mockImplementation(() => mockGeneratorInstance as any);

      await (deployManager as any).convertConfig(mockOptions);

      // Verify it tried to read the root config
      expect(mockReadFile).toHaveBeenCalledWith('../infrastructure-config.json', 'utf-8');
    });

    it('should throw error when no infrastructure config is found', async () => {
      const mockPathExists = vi.mocked(fs.pathExists);

      // Mock that neither project-specific nor root config exists
      mockPathExists.mockResolvedValue(false);

      await expect((deployManager as any).convertConfig(mockOptions))
        .rejects
        .toThrow('No infrastructure configuration found');
    });
  });

  describe('generateTerraformVars', () => {
    it('should generate correct terraform.tfvars content', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      mockWriteFile.mockResolvedValue(undefined as any);

      // Call the private method
      await (deployManager as any).updateTerraformVars(mockOptions, '/tmp/test.tfvars');

      expect(mockWriteFile).toHaveBeenCalledWith('/tmp/test.tfvars', expect.any(String));

      const tfvarsContent = mockWriteFile.mock.calls[0][1] as string;
      
      expect(tfvarsContent).toContain('project_name = "test-project"');
      expect(tfvarsContent).toContain('environment = "dev"');
      expect(tfvarsContent).toContain('cloud_provider = "vultr"');
      expect(tfvarsContent).toContain('dns_provider = "cloudflare"');
    });

    it('should include provider-specific variables for Vultr', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      mockWriteFile.mockResolvedValue(undefined as any);

      await (deployManager as any).updateTerraformVars(mockOptions, '/tmp/test.tfvars');

      const tfvarsContent = mockWriteFile.mock.calls[0][1] as string;
      
      expect(tfvarsContent).toContain('vultr_region = "ewr"');
      expect(tfvarsContent).toContain('vultr_api_key = "');
      expect(tfvarsContent).toContain('cloudflare_api_token = "');
      expect(tfvarsContent).toContain('cloudflare_zone_id = "');
    });

    it('should include provider-specific variables for OCI', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      mockWriteFile.mockResolvedValue(undefined as any);

      mockOptions.provider = 'oci';
      mockOptions.region = 'us-ashburn-1';

      await (deployManager as any).updateTerraformVars(mockOptions, '/tmp/test.tfvars');

      const tfvarsContent = mockWriteFile.mock.calls[0][1] as string;
      
      expect(tfvarsContent).toContain('tenancy_ocid = "');
      expect(tfvarsContent).toContain('user_ocid = "');
      expect(tfvarsContent).toContain('fingerprint = "');
      expect(tfvarsContent).toContain('private_key_path = "');
      expect(tfvarsContent).toContain('oci_region = "us-ashburn-1"');
    });
  });

  describe('Removed Methods', () => {
    it('should not have old module-based methods', () => {
      // These methods should no longer exist
      expect(deployManager).not.toHaveProperty('copyTerraformFiles');
      expect(deployManager).not.toHaveProperty('loadUserDataScript');
      expect(deployManager).not.toHaveProperty('findUserDataScript');
      expect(deployManager).not.toHaveProperty('renderUserDataScript');
      expect(deployManager).not.toHaveProperty('validateTemplateVariables');
      expect(deployManager).not.toHaveProperty('isValidUserDataScript');
    });
  });

  describe('Integration with TerraformGenerator', () => {
    it('should pass correct options to TerraformGenerator', async () => {
      const mockReadFile = vi.mocked(fs.readFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockTerraformGenerator = vi.mocked(TerraformGenerator);

      mockPathExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('{"infrastructure": {"compute": {"ubuntu_version": "24.04"}}}' as any);
      mockWriteFile.mockResolvedValue(undefined as any);

      const mockGeneratorInstance = {
        generateTerraformConfig: vi.fn().mockResolvedValue(undefined)
      };
      mockTerraformGenerator.mockImplementation(() => mockGeneratorInstance as any);

      await (deployManager as any).convertConfig(mockOptions);

      expect(mockGeneratorInstance.generateTerraformConfig).toHaveBeenCalledWith({
        project: 'test-project',
        provider: 'vultr',
        environment: 'dev',
        workingDir: '/tmp/test-deploy',
        infrastructureConfig: { compute: { ubuntu_version: '24.04' } },
        userDataScript: 'user_data',
        dryRun: false
      });
    });

    it('should handle TerraformGenerator errors', async () => {
      const mockReadFile = vi.mocked(fs.readFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockTerraformGenerator = vi.mocked(TerraformGenerator);

      mockPathExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('{"infrastructure": {}}' as any);

      const mockGeneratorInstance = {
        generateTerraformConfig: vi.fn().mockRejectedValue(new Error('Generator failed'))
      };
      mockTerraformGenerator.mockImplementation(() => mockGeneratorInstance as any);

      await expect((deployManager as any).convertConfig(mockOptions))
        .rejects
        .toThrow('Failed to generate Terraform configuration: Error: Generator failed');
    });
  });

  describe('Working Directory Management', () => {
    it('should create working directory if it does not exist', async () => {
      const mockEnsureDir = vi.mocked(fs.ensureDir);
      const mockReadFile = vi.mocked(fs.readFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockTerraformGenerator = vi.mocked(TerraformGenerator);

      mockPathExists.mockResolvedValue(true);
      mockReadFile.mockResolvedValue('{"infrastructure": {}}' as any);
      mockWriteFile.mockResolvedValue(undefined as any);
      mockEnsureDir.mockResolvedValue(undefined as any);

      const mockGeneratorInstance = {
        generateTerraformConfig: vi.fn().mockResolvedValue(undefined)
      };
      mockTerraformGenerator.mockImplementation(() => mockGeneratorInstance as any);

      await (deployManager as any).convertConfig(mockOptions);

      expect(mockEnsureDir).toHaveBeenCalledWith('/tmp/test-deploy');
    });
  });
}); 