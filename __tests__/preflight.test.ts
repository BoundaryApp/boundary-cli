import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolChecker } from '../src/utils/tools';
import { CredentialValidator } from '../src/utils/credentials';

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn()
}));

// Mock fs
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn()
}));

// Mock env module
vi.mock('../src/utils/env', () => ({
  loadProjectEnv: vi.fn()
}));

describe('Preflight Check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('ToolChecker', () => {
    it('should check if terraform is available', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync).mockReturnValue(Buffer.from('Terraform v1.5.0\n'));

      const toolChecker = new ToolChecker();
      const result = await toolChecker.checkTool('terraform', 'terraform version');

      expect(result.available).toBe(true);
      expect(result.version).toBe('Terraform v1.5.0');
    });

    it('should handle missing tools', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync).mockImplementation(() => {
        throw new Error('Command not found');
      });

      const toolChecker = new ToolChecker();
      const result = await toolChecker.checkTool('nonexistent', 'nonexistent --version');

      expect(result.available).toBe(false);
      expect(result.error).toBe('Command not found');
    });

    it('should check all required tools for AWS', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from('Terraform v1.5.0\n'))
        .mockReturnValueOnce(Buffer.from('Python 3.9.0\n'))
        .mockReturnValueOnce(Buffer.from('aws-cli/2.0.0\n'));

      const toolChecker = new ToolChecker();
      const results = await toolChecker.checkRequiredTools('aws');

      expect(results).toHaveLength(3);
      expect(results[0].name).toBe('terraform');
      expect(results[1].name).toBe('python3');
      expect(results[2].name).toBe('aws-cli');
      expect(results.every(r => r.available)).toBe(true);
    });
  });

  describe('CredentialValidator', () => {
    it('should validate AWS credentials using .env files', async () => {
      // Mock the loadProjectEnv function to return valid credentials
      const mockEnvConfig = {
        'AWS_ACCESS_KEY_ID': 'AKIA1234567890',
        'AWS_SECRET_ACCESS_KEY': 'abcdefghijklmnop',
        'AWS_DEFAULT_REGION': 'us-west-2'
      };

      // Mock the loadProjectEnv function
      const { loadProjectEnv } = await import('../src/utils/env');
      vi.mocked(loadProjectEnv).mockReturnValue(mockEnvConfig);

      const credentialValidator = new CredentialValidator('/test/path');
      const result = await credentialValidator.validateCredentials('aws', 'dev');

      expect(result.isValid).toBe(true);
      expect(result.message).toContain('AWS credentials');
    });

    it('should handle missing .env files', async () => {
      // Mock the loadProjectEnv function to return empty config
      const { loadProjectEnv } = await import('../src/utils/env');
      vi.mocked(loadProjectEnv).mockReturnValue({});

      const credentialValidator = new CredentialValidator('/test/path');
      const result = await credentialValidator.validateCredentials('aws', 'dev');

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('AWS credentials incomplete');
    });
  });
}); 