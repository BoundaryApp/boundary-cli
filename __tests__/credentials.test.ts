import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CredentialValidator, type CredentialValidationResult } from '../src/utils/credentials';
import { loadProjectEnv } from '../src/utils/env';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';

// Mock the execSync function
vi.mock('child_process', () => ({
  execSync: vi.fn()
}));

// Mock the loadProjectEnv function
vi.mock('../src/utils/env', () => ({
  loadProjectEnv: vi.fn()
}));

// Mock fs for OCI private key checks
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  rmSync: vi.fn(),
  readFileSync: vi.fn()
}));

describe('CredentialValidator', () => {
  let validator: CredentialValidator;
  let tempDir: string;
  let projectsDir: string;

  beforeEach(() => {
    // Create temporary directory structure
    tempDir = join(process.cwd(), 'temp-test');
    projectsDir = join(tempDir, 'projects');
    
    mkdirSync(projectsDir, { recursive: true });
    
    validator = new CredentialValidator(tempDir);
    
    // Reset all mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Clean up temporary directory
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('validateCredentials', () => {
    it('should validate AWS credentials from .env files', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'test-access-key',
        'AWS_SECRET_ACCESS_KEY': 'test-secret-key',
        'AWS_DEFAULT_REGION': 'us-east-1'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(loadProjectEnv).toHaveBeenCalledWith(projectsDir, 'test-project', 'dev', 'aws');
      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
    });

    it('should validate AWS credentials with TF_VAR prefix', async () => {
      const mockEnvConfig = {
        'TF_VAR_aws_access_key_id': 'test-access-key',
        'TF_VAR_aws_secret_access_key': 'test-secret-key',
        'TF_VAR_aws_region': 'us-west-2'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
    });

    it('should fail AWS validation when credentials are missing', async () => {
      const mockEnvConfig = {
        'AWS_DEFAULT_REGION': 'us-east-1'
        // Missing access key and secret key
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('AWS credentials incomplete');
      expect(result.details).toContain('Missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY');
    });

    it('should handle AWS CLI not available gracefully', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'test-access-key',
        'AWS_SECRET_ACCESS_KEY': 'test-secret-key'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockImplementation(() => {
        throw new Error('aws: command not found');
      });

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials found in .env files');
      expect(result.details).toContain('AWS CLI test skipped');
    });

    it('should validate GCP credentials from .env files', async () => {
      const mockEnvConfig = {
        'GOOGLE_APPLICATION_CREDENTIALS': '/path/to/service-account.json',
        'GOOGLE_CLOUD_PROJECT': 'test-project-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('Activated service account credentials', 'utf8'));

      const result = await validator.validateCredentials('gcp', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('GCP service account is valid and working');
    });

    it('should validate GCP credentials with TF_VAR prefix', async () => {
      const mockEnvConfig = {
        'TF_VAR_gcp_credentials': '/path/to/service-account.json',
        'TF_VAR_gcp_project_id': 'test-project-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('Activated service account credentials', 'utf8'));

      const result = await validator.validateCredentials('gcp', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('GCP service account is valid and working');
    });

    it('should fail GCP validation when service account key is missing', async () => {
      const mockEnvConfig = {
        'GOOGLE_CLOUD_PROJECT': 'test-project-id'
        // Missing service account key
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('gcp', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('GCP service account key not found');
      expect(result.details).toContain('Missing GOOGLE_APPLICATION_CREDENTIALS');
    });

    it('should fail GCP validation when project ID is missing', async () => {
      const mockEnvConfig = {
        'GOOGLE_APPLICATION_CREDENTIALS': '/path/to/service-account.json'
        // Missing project ID
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('gcp', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('GCP project ID not found');
      expect(result.details).toContain('Missing GOOGLE_CLOUD_PROJECT');
    });

    it('should validate Azure credentials from .env files', async () => {
      const mockEnvConfig = {
        'ARM_TENANT_ID': 'test-tenant-id',
        'ARM_CLIENT_ID': 'test-client-id',
        'ARM_CLIENT_SECRET': 'test-client-secret',
        'ARM_SUBSCRIPTION_ID': 'test-subscription-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('azure', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Azure service principal credentials found in .env files');
    });

    it('should validate Azure credentials with TF_VAR prefix', async () => {
      const mockEnvConfig = {
        'TF_VAR_arm_tenant_id': 'test-tenant-id',
        'TF_VAR_arm_client_id': 'test-client-id',
        'TF_VAR_arm_client_secret': 'test-client-secret',
        'TF_VAR_arm_subscription_id': 'test-subscription-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('azure', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Azure service principal credentials found in .env files');
    });

    it('should fail Azure validation when credentials are incomplete', async () => {
      const mockEnvConfig = {
        'ARM_TENANT_ID': 'test-tenant-id',
        'ARM_CLIENT_ID': 'test-client-id'
        // Missing client secret and subscription ID
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('azure', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Azure credentials incomplete');
      expect(result.details).toContain('Missing required ARM_* environment variables');
    });

    it('should validate OCI credentials from .env files', async () => {
      const mockEnvConfig = {
        'TF_VAR_oci_tenancy_ocid': 'ocid1.tenancy.oc1..test',
        'TF_VAR_oci_user_ocid': 'ocid1.user.oc1..test',
        'TF_VAR_oci_fingerprint': 'test-fingerprint',
        'TF_VAR_oci_private_key_path': '/path/to/private-key.pem'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      
      // Mock file existence check
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(true);

      const result = await validator.validateCredentials('oci', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('OCI credentials found in .env files');
    });

    it('should fail OCI validation when private key file does not exist', async () => {
      const mockEnvConfig = {
        'TF_VAR_oci_tenancy_ocid': 'ocid1.tenancy.oc1..test',
        'TF_VAR_oci_user_ocid': 'ocid1.user.oc1..test',
        'TF_VAR_oci_fingerprint': 'test-fingerprint',
        'TF_VAR_oci_private_key_path': '/nonexistent/path/to/private-key.pem'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      
      // Mock file existence check to return false
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(false);

      const result = await validator.validateCredentials('oci', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('OCI private key file not found');
      expect(result.details).toContain('Private key file not found at');
    });

    it('should validate Scaleway credentials from .env files', async () => {
      const mockEnvConfig = {
        'SCW_ACCESS_KEY': 'test-access-key',
        'SCW_SECRET_KEY': 'test-secret-key',
        'SCW_DEFAULT_PROJECT_ID': 'test-project-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('scaleway', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Scaleway credentials found in .env files');
    });

    it('should validate Scaleway credentials with TF_VAR prefix', async () => {
      const mockEnvConfig = {
        'TF_VAR_scaleway_access_key': 'test-access-key',
        'TF_VAR_scaleway_secret_key': 'test-secret-key',
        'TF_VAR_scaleway_project_id': 'test-project-id'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('scaleway', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Scaleway credentials found in .env files');
    });

    it('should fail Scaleway validation when credentials are incomplete', async () => {
      const mockEnvConfig = {
        'SCW_ACCESS_KEY': 'test-access-key'
        // Missing secret key and project ID
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('scaleway', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Scaleway credentials incomplete');
      expect(result.details).toContain('Missing required SCW_* environment variables');
    });

    it('should validate Vultr credentials from .env files', async () => {
      const mockEnvConfig = {
        'VULTR_API_KEY': 'test-api-key'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Vultr credentials found in .env files');
    });

    it('should validate Vultr credentials with TF_VAR prefix', async () => {
      const mockEnvConfig = {
        'TF_VAR_vultr_api_key': 'test-api-key'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Vultr credentials found in .env files');
    });

    it('should fail Vultr validation when API key is missing', async () => {
      const mockEnvConfig = {};
      // Empty config - no API key

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Vultr credentials incomplete');
      expect(result.details).toContain('Missing VULTR_API_KEY or TF_VAR_vultr_api_key');
    });

    it('should handle unknown provider gracefully', async () => {
      const mockEnvConfig = {};

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('unknown-provider' as any, 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Unknown provider: unknown-provider');
    });

    it('should handle loadProjectEnv errors gracefully', async () => {
      (loadProjectEnv as any).mockImplementation(() => {
        throw new Error('Failed to load .env files');
      });

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Failed to load credentials');
      expect(result.details).toContain('Failed to load .env files');
    });

    it('should use default project name when not provided', async () => {
      const mockEnvConfig = {
        'VULTR_API_KEY': 'test-api-key'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      await validator.validateCredentials('vultr', 'dev');

      expect(loadProjectEnv).toHaveBeenCalledWith(projectsDir, 'default', 'dev', 'vultr');
    });

    it('should handle mixed credential formats (both standard and TF_VAR)', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'standard-access-key',
        'TF_VAR_aws_secret_access_key': 'tfvar-secret-key',
        'AWS_DEFAULT_REGION': 'us-east-1'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
    });
  });

  describe('Edge Cases and Error Handling', () => {
    it('should handle empty environment variables', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': '',
        'AWS_SECRET_ACCESS_KEY': '   ',
        'VULTR_API_KEY': undefined as any
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const awsResult = await validator.validateCredentials('aws', 'dev', 'test-project');
      const vultrResult = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(awsResult.isValid).toBe(false);
      expect(awsResult.message).toBe('AWS credentials incomplete');
      expect(vultrResult.isValid).toBe(false);
      expect(vultrResult.message).toBe('Vultr credentials incomplete');
    });

    it('should handle special characters in environment variables', async () => {
      const mockEnvConfig = {
        'VULTR_API_KEY': 'test-api-key-with-special-chars!@#$%^&*()',
        'AWS_ACCESS_KEY_ID': 'AKIAIOSFODNN7EXAMPLE',
        'AWS_SECRET_ACCESS_KEY': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const vultrResult = await validator.validateCredentials('vultr', 'dev', 'test-project');
      const awsResult = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(vultrResult.isValid).toBe(true);
      expect(awsResult.isValid).toBe(true);
    });

    it('should handle very long environment variables', async () => {
      const longApiKey = 'a'.repeat(1000);
      const mockEnvConfig = {
        'VULTR_API_KEY': longApiKey
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const result = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Vultr credentials found in .env files');
    });

    it('should handle concurrent validation calls', async () => {
      const mockEnvConfig = {
        'VULTR_API_KEY': 'test-api-key'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const promises = [
        validator.validateCredentials('vultr', 'dev', 'test-project'),
        validator.validateCredentials('vultr', 'staging', 'test-project'),
        validator.validateCredentials('vultr', 'production', 'test-project')
      ];

      const results = await Promise.all(promises);

      expect(results).toHaveLength(3);
      results.forEach(result => {
        expect(result.isValid).toBe(true);
        expect(result.message).toBe('Vultr credentials found in .env files');
      });
    });
  });

  describe('Migration from Old .credentials Pattern', () => {
    it('should not use .credentials directory anymore', async () => {
      // Create old .credentials directory structure to ensure it's ignored
      const oldCredentialsDir = join(tempDir, '.credentials');
      const awsCredentialsDir = join(oldCredentialsDir, 'aws');
      mkdirSync(awsCredentialsDir, { recursive: true });
      
      const oldCredFile = join(awsCredentialsDir, 'dev-credentials');
      writeFileSync(oldCredFile, 'AWS_ACCESS_KEY_ID=old-key\nAWS_SECRET_ACCESS_KEY=old-secret');

      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'new-key',
        'AWS_SECRET_ACCESS_KEY': 'new-secret'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      // Should use new .env pattern, not old .credentials
      expect(loadProjectEnv).toHaveBeenCalledWith(projectsDir, 'test-project', 'dev', 'aws');
      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
    });

    it('should handle missing projects directory gracefully', async () => {
      // Remove projects directory
      rmSync(projectsDir, { recursive: true, force: true });

      (loadProjectEnv as any).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory, scandir');
      });

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Failed to load credentials');
      expect(result.details).toContain('ENOENT');
    });

    it('should use new .env pattern instead of old .credentials files', async () => {
      // Create old .credentials structure to ensure it's ignored
      const oldCredentialsDir = join(tempDir, '.credentials');
      const awsCredentialsDir = join(oldCredentialsDir, 'aws');
      mkdirSync(awsCredentialsDir, { recursive: true });
      
      const oldCredFile = join(awsCredentialsDir, 'dev-credentials');
      writeFileSync(oldCredFile, 'AWS_ACCESS_KEY_ID=old-key\nAWS_SECRET_ACCESS_KEY=old-secret');

      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'new-key',
        'AWS_SECRET_ACCESS_KEY': 'new-secret'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      // Should use new .env pattern, not old .credentials
      expect(loadProjectEnv).toHaveBeenCalledWith(projectsDir, 'test-project', 'dev', 'aws');
      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
      
      // Verify that the old credential file content is not used
      expect(result.message).not.toContain('old-key');
    });
  });

  describe('Security and Validation Edge Cases', () => {
    it('should not expose sensitive credentials in error messages', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'AKIAIOSFODNN7EXAMPLE',
        'AWS_SECRET_ACCESS_KEY': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockImplementation(() => {
        throw new Error('Invalid credentials');
      });

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials found in .env files');
      expect(result.details).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(result.details).not.toContain('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
    });

    it('should handle malformed environment variable names', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'valid-key',
        'AWS_SECRET_ACCESS_KEY': 'valid-secret',
        'INVALID_VAR_NAME_WITH_SPACES': 'should-be-ignored',
        'TF_VAR_aws_region': 'us-east-1'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const result = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS credentials are valid and working');
    });

    it('should handle environment variables with newlines and special characters', async () => {
      const mockEnvConfig = {
        'VULTR_API_KEY': 'test-api-key\nwith-newline',
        'AWS_ACCESS_KEY_ID': 'key-with\ttab',
        'AWS_SECRET_ACCESS_KEY': 'secret-with\r\ncarriage-return'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);
      (execSync as any).mockReturnValue(Buffer.from('{"UserId": "test-user"}', 'utf8'));

      const vultrResult = await validator.validateCredentials('vultr', 'dev', 'test-project');
      const awsResult = await validator.validateCredentials('aws', 'dev', 'test-project');

      expect(vultrResult.isValid).toBe(true);
      expect(awsResult.isValid).toBe(true);
    });

    it('should validate all supported providers', async () => {
      const providers: Array<{ provider: any; envConfig: Record<string, string> }> = [
        {
          provider: 'aws',
          envConfig: { 'AWS_ACCESS_KEY_ID': 'test', 'AWS_SECRET_ACCESS_KEY': 'test' }
        },
        {
          provider: 'gcp',
          envConfig: { 'GOOGLE_APPLICATION_CREDENTIALS': '/path/to/key.json', 'GOOGLE_CLOUD_PROJECT': 'test' }
        },
        {
          provider: 'azure',
          envConfig: { 'ARM_TENANT_ID': 'test', 'ARM_CLIENT_ID': 'test', 'ARM_CLIENT_SECRET': 'test', 'ARM_SUBSCRIPTION_ID': 'test' }
        },
        {
          provider: 'oci',
          envConfig: { 'TF_VAR_oci_tenancy_ocid': 'test', 'TF_VAR_oci_user_ocid': 'test', 'TF_VAR_oci_fingerprint': 'test', 'TF_VAR_oci_private_key_path': '/path/to/key.pem' }
        },
        {
          provider: 'scaleway',
          envConfig: { 'SCW_ACCESS_KEY': 'test', 'SCW_SECRET_KEY': 'test', 'SCW_DEFAULT_PROJECT_ID': 'test' }
        },
        {
          provider: 'vultr',
          envConfig: { 'VULTR_API_KEY': 'test' }
        }
      ];

      for (const { provider, envConfig } of providers) {
        (loadProjectEnv as any).mockReturnValue(envConfig);
        
        if (provider === 'oci') {
          const { existsSync } = await import('fs');
          vi.mocked(existsSync).mockReturnValue(true);
        }

        const result = await validator.validateCredentials(provider, 'dev', 'test-project');
        expect(result.isValid).toBe(true);
      }
    });

    it('should handle loadProjectEnv returning null or undefined values', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': null as any,
        'AWS_SECRET_ACCESS_KEY': undefined as any,
        'VULTR_API_KEY': ''
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      const awsResult = await validator.validateCredentials('aws', 'dev', 'test-project');
      const vultrResult = await validator.validateCredentials('vultr', 'dev', 'test-project');

      expect(awsResult.isValid).toBe(false);
      expect(awsResult.message).toBe('AWS credentials incomplete');
      expect(vultrResult.isValid).toBe(false);
      expect(vultrResult.message).toBe('Vultr credentials incomplete');
    });

    it('should handle execSync throwing different types of errors', async () => {
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'test-key',
        'AWS_SECRET_ACCESS_KEY': 'test-secret'
      };

      (loadProjectEnv as any).mockReturnValue(mockEnvConfig);

      // Test different error types
      const errorTypes = [
        new Error('aws: command not found'),
        new TypeError('Invalid argument'),
        { message: 'Unknown error' }
      ];

      for (const error of errorTypes) {
        (execSync as any).mockImplementation(() => {
          throw error;
        });

        const result = await validator.validateCredentials('aws', 'dev', 'test-project');
        expect(result.isValid).toBe(true);
        expect(result.message).toBe('AWS credentials found in .env files');
        expect(result.details).toContain('AWS CLI test skipped');
      }
    });
  });
}); 