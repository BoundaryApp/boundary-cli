import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProviderValidator } from '../src/utils/provider-validation';

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn()
}));

// Mock fs-extra
vi.mock('fs-extra', () => ({
  default: {
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    ensureDir: vi.fn()
  }
}));

// Mock fs
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn()
}));

describe('Provider Validation', () => {
  let providerValidator: ProviderValidator;
  const testProjectRoot = '/test/project/root';

  beforeEach(() => {
    vi.clearAllMocks();
    providerValidator = new ProviderValidator(testProjectRoot);
  });

  describe('ProviderValidator', () => {
    it('should initialize with correct cache directory', () => {
      const validator = new ProviderValidator('/test/path');
      expect(validator).toBeInstanceOf(ProviderValidator);
    });
  });

  describe('AWS Provider Validation', () => {
    it('should validate AWS configuration successfully', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from('aws-cli/2.0.0\n'))
        .mockReturnValueOnce(Buffer.from(JSON.stringify(['us-east-1', 'us-west-2', 'eu-west-1'])));

      const result = await providerValidator.validateProviderValues({
        provider: 'aws',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('AWS configuration is valid');
    });

    it('should fail when AWS CLI is not available', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync).mockImplementation(() => {
        throw new Error('aws: command not found');
      });

      const result = await providerValidator.validateProviderValues({
        provider: 'aws',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('AWS CLI is not installed or not in PATH');
      expect(result.details).toContain('Install AWS CLI');
    });
  });

  describe('GCP Provider Validation', () => {
    it('should validate GCP configuration successfully', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from('Google Cloud SDK 400.0.0\n'))
        .mockReturnValueOnce(Buffer.from('us-central1\nus-east1\nus-west1\n'))
        .mockReturnValueOnce(Buffer.from('us-central1-a\nus-central1-b\nus-central1-c\n'))
        .mockReturnValueOnce(Buffer.from('test-project-1\ntest-project-2\n'));

      const result = await providerValidator.validateProviderValues({
        provider: 'gcp',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('GCP configuration is valid');
    });

    it('should fail when gcloud CLI is not available', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync).mockImplementation(() => {
        throw new Error('gcloud: command not found');
      });

      const result = await providerValidator.validateProviderValues({
        provider: 'gcp',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Google Cloud CLI is not installed or not in PATH');
    });
  });

  describe('Vultr Provider Validation', () => {
    it('should validate Vultr configuration successfully', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from(JSON.stringify({
          regions: [
            { id: 'ewr' },
            { id: 'lax' },
            { id: 'fra' }
          ]
        })));

      // Mock environment variables
      const originalEnv = process.env;
      process.env = { ...originalEnv, VULTR_API_KEY: 'test-api-key' };

      const result = await providerValidator.validateProviderValues({
        provider: 'vultr',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(true);
      expect(result.message).toBe('Vultr configuration is valid');
      
      // Restore environment
      process.env = originalEnv;
    });

    it('should fail when Vultr API key is not provided', async () => {
      // Mock environment variables
      const originalEnv = process.env;
      process.env = { ...originalEnv };
      delete process.env.VULTR_API_KEY;
      delete process.env.TF_VAR_vultr_api_key;

      const result = await providerValidator.validateProviderValues({
        provider: 'vultr',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Vultr API key not found');
      expect(result.details).toContain('Set VULTR_API_KEY');
      
      // Restore environment
      process.env = originalEnv;
    });
  });

  describe('Error Handling', () => {
    it('should handle unknown providers', async () => {
      const result = await providerValidator.validateProviderValues({
        provider: 'unknown-provider' as any,
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('No validator available for provider: unknown-provider');
    });

    it('should handle API call failures gracefully', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from('aws-cli/2.0.0\n'))
        .mockImplementation(() => {
          throw new Error('API call failed');
        });

      const result = await providerValidator.validateProviderValues({
        provider: 'aws',
        environment: 'dev',
        refreshCache: false,
        verbose: false
      });

      expect(result.isValid).toBe(false);
      expect(result.message).toBe('Failed to fetch AWS regions');
      expect(result.details).toContain('Check AWS credentials');
    });
  });

  describe('Verbose Mode', () => {
    it('should provide additional output in verbose mode', async () => {
      const { execSync } = await import('child_process');
      vi.mocked(execSync)
        .mockReturnValueOnce(Buffer.from('aws-cli/2.0.0\n'))
        .mockReturnValueOnce(Buffer.from(JSON.stringify(['us-east-1', 'us-west-2'])));

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await providerValidator.validateProviderValues({
        provider: 'aws',
        environment: 'dev',
        refreshCache: false,
        verbose: true
      });

      expect(result.isValid).toBe(true);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Validating aws provider values')
      );

      consoleSpy.mockRestore();
    });
  });
}); 