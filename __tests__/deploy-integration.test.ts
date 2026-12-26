import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { DeployManager, DeployOptions } from '../src/commands/deploy.js';
import fs from 'fs-extra';
import path from 'path';
import type { Provider, EnvironmentType } from '../src/types/index';
import inquirer from 'inquirer';
import * as dbModule from '../src/db/connection';

describe('Deploy Command Integration Tests', () => {
  let deployManager: DeployManager;
  const originalEnv = process.env;

  beforeEach(() => {
    deployManager = new DeployManager();
    
    // Set up test environment variables
    process.env = {
      ...originalEnv,
      TF_VAR_cloudflare_api_token: 'test-token',
      TF_VAR_cloudflare_zone_id: 'test-zone-id',
      TF_VAR_tenancy_ocid: 'test-tenancy-ocid',
      TF_VAR_user_ocid: 'test-user-ocid',
      TF_VAR_fingerprint: 'test-fingerprint',
      TF_VAR_private_key_path: '/test/key.pem',
      TF_VAR_region: 'test-region',
      TF_VAR_scaleway_access_key: 'test-access-key',
      TF_VAR_scaleway_secret_key: 'test-secret-key',
      TF_VAR_scaleway_organization_id: 'test-org-id',
      TF_VAR_scaleway_project_id: 'test-project-id',
      TF_VAR_scaleway_region: 'test-region',
      TF_VAR_vultr_api_key: 'test-api-key',
      TF_VAR_vultr_region: 'test-region'
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('DeployManager Validation', () => {
    it('should validate correct deployment options', async () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'vultr',
        environment: 'dev',
        userDataScript: 'user_data',
        dryRun: false,
        force: false,
        skipPostflight: false,
        skipDnsChecks: false,
        workingDir: 'src'
      };

      // Should not throw
      await expect(deployManager['validateDeployment'](options)).resolves.not.toThrow();
    });

    it('should throw error for invalid provider', async () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'invalid-provider' as any,
        environment: 'dev'
      };

      await expect(deployManager['validateDeployment'](options)).rejects.toThrow('Invalid provider: invalid-provider');
    });

    it('should throw error for empty environment', async () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'vultr',
        environment: '' as any
      };

      await expect(deployManager['validateDeployment'](options)).rejects.toThrow('Environment name cannot be empty');
    });

    it('should validate all runnable providers (supported + experimental)', async () => {
      const validProviders: Provider[] = [
        'hetzner',
        'vultr',
        'digitalocean',
        'oci',
        'scaleway'
      ];
      
      for (const provider of validProviders) {
        const options: DeployOptions = {
          project: 'test-project',
          provider,
          environment: 'dev'
        };

        await expect(deployManager['validateDeployment'](options)).resolves.not.toThrow();
      }
    });

    it('should reject unsupported providers in DeployManager validation', async () => {
      for (const provider of ['aws', 'gcp', 'azure'] as Provider[]) {
        const options: DeployOptions = {
          project: 'test-project',
          provider,
          environment: 'dev'
        };
        await expect(deployManager['validateDeployment'](options)).rejects.toThrow(/Invalid provider/);
      }
    });

    it('should validate user-defined environments', async () => {
      const testEnvironments: EnvironmentType[] = ['dev', 'staging', 'production', 'testing', 'demo'];
      
      for (const environment of testEnvironments) {
        const options: DeployOptions = {
          project: 'test-project',
          provider: 'vultr',
          environment
        };

        await expect(deployManager['validateDeployment'](options)).resolves.not.toThrow();
      }
    });
  });

  describe('Provider-Specific Variable Generation', () => {
    it('should generate OCI-specific variables', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'oci',
        environment: 'dev'
      };

      const vars = deployManager['getProviderSpecificVars'](options);
      
      expect(vars).toContain('tenancy_ocid = "test-tenancy-ocid"');
      expect(vars).toContain('user_ocid = "test-user-ocid"');
      expect(vars).toContain('fingerprint = "test-fingerprint"');
      expect(vars).toContain('private_key_path = "/test/key.pem"');
      expect(vars).toContain('oci_region = "test-region"');
      expect(vars).toContain('cloudflare_api_token = "test-token"');
      expect(vars).toContain('cloudflare_zone_id = "test-zone-id"');
    });

    it('should generate Scaleway-specific variables', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'scaleway',
        environment: 'dev'
      };

      const vars = deployManager['getProviderSpecificVars'](options);
      
      expect(vars).toContain('scaleway_region = "test-region"');
      expect(vars).toContain('scaleway_project_id = "test-project-id"');
      expect(vars).toContain('scaleway_access_key = "test-access-key"');
      expect(vars).toContain('scaleway_secret_key = "test-secret-key"');
      expect(vars).toContain('scaleway_organization_id = "test-org-id"');
      expect(vars).toContain('cloudflare_api_token = "test-token"');
      expect(vars).toContain('cloudflare_zone_id = "test-zone-id"');
    });

    it('should generate Vultr-specific variables', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'vultr',
        environment: 'dev'
      };

      const vars = deployManager['getProviderSpecificVars'](options);
      
      expect(vars).toContain('vultr_region = "test-region"');
      expect(vars).toContain('vultr_api_key = "test-api-key"');
      expect(vars).toContain('cloudflare_api_token = "test-token"');
      expect(vars).toContain('cloudflare_zone_id = "test-zone-id"');
    });

    it('should handle optional Scaleway zone variable', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'scaleway',
        environment: 'dev'
      };

      // Test without zone
      let vars = deployManager['getProviderSpecificVars'](options);
      expect(vars.some(v => v.includes('scaleway_zone'))).toBe(false);

      // Test with zone
      process.env.TF_VAR_scaleway_zone = 'test-zone';
      vars = deployManager['getProviderSpecificVars'](options);
      expect(vars).toContain('scaleway_zone = "test-zone"');
    });
  });

  describe('Required Provider Variables', () => {
    it('should return correct required variables for OCI', () => {
      const vars = deployManager['getRequiredProviderVars']('oci');
      
      expect(vars).toEqual({
        'TF_VAR_tenancy_ocid': 'OCI Tenancy OCID',
        'TF_VAR_user_ocid': 'OCI User OCID',
        'TF_VAR_fingerprint': 'OCI Fingerprint',
        'TF_VAR_private_key_path': 'OCI Private Key Path',
        'TF_VAR_region': 'OCI Region'
      });
    });

    it('should return correct required variables for Scaleway', () => {
      const vars = deployManager['getRequiredProviderVars']('scaleway');
      
      expect(vars).toEqual({
        'TF_VAR_scaleway_access_key': 'Scaleway Access Key',
        'TF_VAR_scaleway_secret_key': 'Scaleway Secret Key',
        'TF_VAR_scaleway_organization_id': 'Scaleway Organization ID',
        'TF_VAR_scaleway_project_id': 'Scaleway Project ID',
        'TF_VAR_scaleway_region': 'Scaleway Region'
      });
    });

    it('should return correct required variables for Vultr', () => {
      const vars = deployManager['getRequiredProviderVars']('vultr');
      
      expect(vars).toEqual({
        'TF_VAR_vultr_api_key': 'Vultr API Key',
        'TF_VAR_vultr_region': 'Vultr Region'
      });
    });

    it('should return empty object for other providers', () => {
      const vars = deployManager['getRequiredProviderVars']('aws');
      expect(vars).toEqual({});
    });
  });

  describe('User Data Script Rendering', () => {
    it('should render user data script with basic variables', async () => {
      const scriptContent = `
#!/bin/bash
echo "Project: {{project_name}}"
echo "Environment: {{environment}}"
echo "Provider: {{cloud_provider}}"
      `.trim();

      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };

      const rendered = await deployManager['renderUserDataScript'](scriptContent, options);

      expect(rendered).toContain('echo "Project: test-project"');
      expect(rendered).toContain('echo "Environment: dev"');
      expect(rendered).toContain('echo "Provider: aws"');
    });

    it('should render user data script with TF_VAR variables', async () => {
      const scriptContent = `
#!/bin/bash
echo "API Token: {{TF_VAR_cloudflare_api_token}}"
echo "Zone ID: {{TF_VAR_cloudflare_zone_id}}"
      `.trim();

      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };

      const rendered = await deployManager['renderUserDataScript'](scriptContent, options);

      expect(rendered).toContain('echo "API Token: test-token"');
      expect(rendered).toContain('echo "Zone ID: test-zone-id"');
    });

    it('should handle missing environment variables gracefully', async () => {
      const scriptContent = `
#!/bin/bash
echo "Missing: {{TF_VAR_missing_var}}"
      `.trim();

      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };

      const rendered = await deployManager['renderUserDataScript'](scriptContent, options);

      expect(rendered).toContain('echo "Missing: {{TF_VAR_missing_var}}"');
    });
  });

  describe('CLI Command Registration', () => {
    it('should register deploy command correctly', async () => {
      const program = new Command();
      const { deployCommand } = await import('../src/commands/deploy.js');
      
      deployCommand(program);
      
      const deployCmd = program.commands.find(cmd => cmd.name() === 'deploy');
      expect(deployCmd).toBeDefined();
      expect(deployCmd?.description()).toBe('Deploy a project to a cloud provider');
      
      // Check options
      const options = deployCmd?.options || [];
      const optionNames = options.map(opt => opt.long);
      expect(optionNames).toContain('--user-data');
      expect(optionNames).toContain('--dry-run');
      expect(optionNames).toContain('--force');
      expect(optionNames).toContain('--skip-postflight');
      expect(optionNames).toContain('--skip-dns-checks');
      expect(optionNames).toContain('--working-dir');
    });
  });

  describe('Configuration Display', () => {
    it('should display deployment options correctly', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev',
        userDataScript: 'custom-script',
        workingDir: 'custom-src',
        dryRun: true,
        skipPostflight: true,
        skipDnsChecks: true
      };

      // Capture console output
      const originalLog = console.log;
      const logs: string[] = [];
      console.log = vi.fn((...args) => {
        logs.push(args.join(' '));
        originalLog(...args);
      });

      deployManager['showDeploymentOptions'](options);

      const output = logs.join(' ');
      expect(output).toContain('test-project');
      expect(output).toContain('aws');
      expect(output).toContain('dev');
      expect(output).toContain('custom-script');
      expect(output).toContain('custom-src');
      expect(output).toContain('DRY RUN');
      expect(output).toContain('DISABLED');

      // Restore console.log
      console.log = originalLog;
    });

    it('should handle optional fields correctly', () => {
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev',
        workingDir: 'src' // Set default working directory
      };

      // Capture console output
      const originalLog = console.log;
      const logs: string[] = [];
      console.log = vi.fn((...args) => {
        logs.push(args.join(' '));
        originalLog(...args);
      });

      deployManager['showDeploymentOptions'](options);

      const output = logs.join(' ');
      expect(output).toContain('test-project');
      expect(output).toContain('aws');
      expect(output).toContain('dev');
      expect(output).toContain('user_data (default)');
      expect(output).toContain('src');
      expect(output).not.toContain('undefined');

      // Restore console.log
      console.log = originalLog;
    });
  });

  describe('Deployment Conflict Detection', () => {
    let exitSpy: any;
    beforeEach(() => {
      vi.restoreAllMocks();
      exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => { throw new Error(`process.exit unexpectedly called with \"${code}\"`); });
    });

    it('should detect existing deployments for same project/environment and allow exit', async () => {
      vi.spyOn(inquirer, 'prompt').mockResolvedValue({ action: 'exit' });
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };
      const existingDeployments = [
        { id: 'deployment-1', provider: 'vultr', status: 'deployed', ipAddress: '1.2.3.4', region: 'ewr' }
      ];
      await expect(deployManager['handleDeploymentConflict'](options, existingDeployments)).rejects.toThrow(/process.exit unexpectedly called/);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('should detect existing deployments for same project/environment and allow move', async () => {
      vi.spyOn(inquirer, 'prompt')
        .mockResolvedValueOnce({ action: 'move' })
        .mockResolvedValueOnce({ confirm: true });
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };
      const existingDeployments = [
        { id: 'deployment-1', provider: 'vultr', status: 'deployed', ipAddress: '1.2.3.4', region: 'ewr' }
      ];
      // Patch db.update to avoid real DB call
      vi.spyOn(dbModule.db, 'update').mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
      await expect(deployManager['handleDeploymentConflict'](options, existingDeployments)).resolves.toBeUndefined();
    });

    it('should allow deployment when no existing deployments found', async () => {
      // Patch db.select/from/where to simulate no deployments
      vi.spyOn(dbModule, 'db', 'get').mockReturnValue({
        select: () => ({
          from: () => ({
            where: () => Promise.resolve([])
          })
        })
      });
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };
      await expect(deployManager['checkExistingDeployments'](options)).resolves.toBeUndefined();
    });

    it('should ignore failed and destroyed deployments', async () => {
      // Patch db.select/from/where to simulate only failed/destroyed deployments
      vi.spyOn(dbModule, 'db', 'get').mockReturnValue({
        select: () => ({
          from: () => ({
            where: () => Promise.resolve([
              { id: 'deployment-1', provider: 'vultr', status: 'failed', ipAddress: '1.2.3.4', region: 'ewr' },
              { id: 'deployment-2', provider: 'aws', status: 'destroyed', ipAddress: '5.6.7.8', region: 'us-east-1' }
            ])
          })
        })
      });
      const options: DeployOptions = {
        project: 'test-project',
        provider: 'aws',
        environment: 'dev'
      };
      await expect(deployManager['checkExistingDeployments'](options)).resolves.toBeUndefined();
    });
  });

  describe('Vultr Region Validation', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('should prompt for region selection when no region is configured', async () => {
      // Mock environment to have no Vultr region
      const originalEnv = process.env;
      process.env = {
        ...originalEnv,
        TF_VAR_vultr_api_key: 'test-api-key',
        // TF_VAR_vultr_region is not set
      };

      try {
        // Mock inquirer to return a selected region
        vi.spyOn(inquirer, 'prompt').mockResolvedValue({ selectedRegion: 'ewr' });
        
        // Mock fs operations
        vi.spyOn(fs, 'ensureDirSync').mockImplementation(() => {});
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
        
        // Mock the Vultr validator
        const { ProviderValidator } = await import('../src/utils/provider-validation');
        const validator = new ProviderValidator('/test/project/root');
        
        const result = await validator.validateProviderValues({
          provider: 'vultr',
          environment: 'dev',
          project: 'test-project',
          refreshCache: false
        });

        expect(result.isValid).toBe(true);
        expect(inquirer.prompt).toHaveBeenCalledWith([
          expect.objectContaining({
            type: 'list',
            name: 'selectedRegion',
            message: 'Select a Vultr region:'
          })
        ]);
      } finally {
        process.env = originalEnv;
      }
    });

    it('should validate existing region configuration', async () => {
      // Mock environment to have a Vultr region
      const originalEnv = process.env;
      process.env = {
        ...originalEnv,
        TF_VAR_vultr_api_key: 'test-api-key',
        TF_VAR_vultr_region: 'ewr'
      };

      try {
        // Mock the Vultr validator to return valid regions
        const { ProviderValidator } = await import('../src/utils/provider-validation');
        const validator = new ProviderValidator('/test/project/root');
        
        // Mock the getRegions method to return valid regions
        vi.spyOn(validator as any, 'getRegions').mockResolvedValue(['ewr', 'lhr', 'nrt']);
        
        const result = await validator.validateProviderValues({
          provider: 'vultr',
          environment: 'dev',
          project: 'test-project',
          refreshCache: false
        });

        expect(result.isValid).toBe(true);
        expect(inquirer.prompt).not.toHaveBeenCalled();
      } finally {
        process.env = originalEnv;
      }
    });

    it('should handle invalid region configuration', async () => {
      // Mock environment to have an invalid Vultr region
      const originalEnv = process.env;
      process.env = {
        ...originalEnv,
        TF_VAR_vultr_api_key: 'test-api-key',
        TF_VAR_vultr_region: 'invalid-region'
      };

      try {
        // Mock the Vultr validator to return valid regions
        const { ProviderValidator } = await import('../src/utils/provider-validation');
        const validator = new ProviderValidator('/test/project/root');
        
        // Mock the getRegions method to return valid regions
        vi.spyOn(validator as any, 'getRegions').mockResolvedValue(['ewr', 'lhr', 'nrt']);
        
        const result = await validator.validateProviderValues({
          provider: 'vultr',
          environment: 'dev',
          project: 'test-project',
          refreshCache: false
        });

        expect(result.isValid).toBe(false);
        expect(result.message).toContain('Invalid Vultr region: invalid-region');
      } finally {
        process.env = originalEnv;
      }
    });
  });
}); 