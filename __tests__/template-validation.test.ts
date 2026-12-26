import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import {
  TemplateValidator,
  formatVariableValueForDisplay,
  isSecretVariableName,
  type TemplateValidationResult
} from '../src/utils/template-validation';

// Mock fs-extra
vi.mock('fs-extra');
const mockFs = vi.mocked(fs);

// Mock process.env
const originalEnv = process.env;

describe('TemplateValidator', () => {
  let templateValidator: TemplateValidator;
  const mockProjectRoot = '/mock/project/root';

  beforeEach(() => {
    templateValidator = new TemplateValidator(mockProjectRoot);
    vi.clearAllMocks();
    
    // Reset process.env
    process.env = { ...originalEnv };
    
    // Mock basic fs operations
    mockFs.pathExists.mockResolvedValue(true);
    mockFs.readFile.mockResolvedValue('');
  });

  describe('validateUserDataTemplate', () => {
    it('should validate template with all variables available', async () => {
      const scriptContent = `#!/bin/bash
echo "Project: \${project_name}"
echo "Environment: \${environment}"
echo "Provider: \${cloud_provider}"
echo "Custom: \${custom_var}"`;

      mockFs.readFile.mockResolvedValue(scriptContent);
      
      // Mock environment variables
      process.env.TF_VAR_custom_var = 'test-value';

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.variables).toHaveLength(4);
      expect(result.variables.map(v => v.name)).toEqual(['project_name', 'environment', 'cloud_provider', 'custom_var']);
      expect(result.missing).toHaveLength(0);
    });

    it('should detect missing variables', async () => {
      const scriptContent = `#!/bin/bash
echo "Project: \${project_name}"
echo "Missing: \${missing_var}"
echo "Another: \${another_missing}"`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(false);
      expect(result.missing).toContain('missing_var');
      expect(result.missing).toContain('another_missing');
      expect(result.errors).toContain('Missing 2 template variable(s): missing_var, another_missing');
    });

    it('should handle user data script not found', async () => {
      mockFs.pathExists.mockResolvedValue(false);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toMatch(/User data script not found at workspace root/);
    });

    it('should ignore shell variables', async () => {
      const scriptContent = `#!/bin/bash
SSH_KEYS=""
ROOT_KEYS=""
echo "Project: \${project_name}"
echo "SSH Keys: \${SSH_KEYS}"
echo "Root Keys: \${ROOT_KEYS}"`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.variables.map(v => v.name)).toEqual(['project_name']);
      expect(result.variables.map(v => v.name)).not.toContain('SSH_KEYS');
      expect(result.variables.map(v => v.name)).not.toContain('ROOT_KEYS');
    });

    it('should ignore bash parameter expansion (e.g. ${mount_point#/mnt/})', async () => {
      const scriptContent = `#!/bin/bash
local mount_point=\$(echo "\$line" | awk '{print \$6}')
if [ "\${mount_point#/mnt/}" != "\$mount_point" ]; then
  echo "Project: \${project_name}"
fi`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.variables.map(v => v.name)).toEqual(['project_name']);
      expect(result.missing).not.toContain('mount_point');
      expect(result.missing).not.toContain('mount_point#/mnt/');
    });

    it('should ignore variables assigned inside the script', async () => {
      const scriptContent = `#!/bin/bash
REPO_URL_RAW="https://github.com/org/repo.git"
CLEAN_URL="https://example.com"
CLONE_URL="\${CLEAN_URL}"
REPO_BRANCH="main"
BRANCH_ARGS="--branch main"
APP_USER="\${sudo_username}"
DJANGO_ENV="/tmp/django"
POSTGRES_ENV="/tmp/postgres"
echo "user \${sudo_username}"
echo "token \${github_access_token}"
echo "clone \${CLONE_URL} branch \${REPO_BRANCH} \${BRANCH_ARGS}"
echo "\${APP_USER} \${DJANGO_ENV} \${POSTGRES_ENV} \${REPO_URL_RAW} \${CLEAN_URL}"`;

      const envContent = `sudo_username=admin
github_access_token=`;

      mockFs.readFile
        .mockResolvedValueOnce(scriptContent)
        .mockResolvedValueOnce(envContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'production', 'vultr');

      expect(result.variables.map((v) => v.name)).toEqual(['sudo_username', 'github_access_token']);
      expect(result.missing).toHaveLength(0);
      expect(result.isValid).toBe(true);
    });

    it('should read variables from .env.user_data file', async () => {
      const scriptContent = `#!/bin/bash
echo "Custom: \${custom_var}"`;

      const envContent = `custom_var=test-value
another_var=another-value`;

      mockFs.readFile
        .mockResolvedValueOnce(scriptContent) // user_data.tftpl
        .mockResolvedValueOnce(envContent);   // .env.user_data

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.variables.map(v => v.name)).toEqual(['custom_var']);
      expect(result.sources.find(s => s.name === 'custom_var')?.value).toBe('test-value');
    });

    it('should handle environment variables with TF_VAR_ prefix', async () => {
      const scriptContent = `#!/bin/bash
echo "API Token: \${cloudflare_api_token}"`;

      process.env.TF_VAR_cloudflare_api_token = 'test-token';

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.sources.find(s => s.name === 'cloudflare_api_token')?.value).toBe('test-token');
    });

    it('should provide built-in variables', async () => {
      const scriptContent = `#!/bin/bash
echo "Project: \${project_name}"
echo "Environment: \${environment}"
echo "Provider: \${cloud_provider}"`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.sources.find(s => s.name === 'project_name')?.value).toBe('test-project');
      expect(result.sources.find(s => s.name === 'environment')?.value).toBe('dev');
      expect(result.sources.find(s => s.name === 'cloud_provider')?.value).toBe('vultr');
    });

    it('should generate warnings for empty values', async () => {
      const scriptContent = `#!/bin/bash
echo "Empty: \${empty_var}"`;

      process.env.TF_VAR_empty_var = '';

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.warnings).toContain("Variable 'empty_var' is defined but has empty value (source: terraform_var in environment)");
    });

    it('should generate warnings for placeholder values', async () => {
      const scriptContent = `#!/bin/bash
echo "Placeholder: \${placeholder_var}"`;

      process.env.TF_VAR_placeholder_var = 'your_api_key_here';

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      expect(result.warnings).toContain("Variable 'placeholder_var' may contain placeholder value: \"your_api_key_here\"");
    });

    it('should handle custom user data script name', async () => {
      const scriptContent = `#!/bin/bash
echo "Custom script"`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr', 'custom_script');

      expect(result.isValid).toBe(true);
      expect(mockFs.pathExists).toHaveBeenCalledWith('/mock/project/root/custom_script.tftpl');
    });
  });

  describe('extractTemplateVariables', () => {
    it('should extract variables with line numbers and context', async () => {
      const scriptContent = `#!/bin/bash
# Line 2 comment
echo "Project: \${project_name}"  # Line 3
echo "Environment: \${environment}"  # Line 4
echo "Provider: \${cloud_provider}"  # Line 5`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.variables).toHaveLength(3);
      expect(result.variables[0]).toEqual({
        name: 'project_name',
        lineNumber: 3,
        context: 'echo "Project: ${project_name}"  # Line 3',
        source: 'user_data.tftpl'
      });
    });

    it('should handle duplicate variables', async () => {
      const scriptContent = `#!/bin/bash
echo "First: \${project_name}"
echo "Second: \${project_name}"
echo "Third: \${project_name}"`;

      mockFs.readFile.mockResolvedValue(scriptContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.variables).toHaveLength(1);
      expect(result.variables[0].name).toBe('project_name');
    });
  });

  describe('variable sources', () => {
    it('should check multiple environment file locations', async () => {
      const scriptContent = `#!/bin/bash
echo "Var: \${test_var}"`;

      const projectEnvContent = 'test_var=project-value';
      const envSpecificContent = 'test_var=env-value';
      const rootEnvContent = 'test_var=root-value';

      mockFs.readFile
        .mockResolvedValueOnce(scriptContent)     // user_data.tftpl
        .mockResolvedValueOnce(projectEnvContent) // project/.env
        .mockResolvedValueOnce(envSpecificContent) // dev/.env
        .mockResolvedValueOnce(rootEnvContent);   // root/.env

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.isValid).toBe(true);
      // Should use the first found value (project/.env)
      expect(result.sources.find(s => s.name === 'test_var')?.value).toBe('project-value');
    });
  });
  describe('secret masking', () => {
    it('should treat names ending in secret-like suffixes as secret', () => {
      for (const name of [
        'vultr_api_key', 'github_access_token', 'APP_SECRET', 'sudo_password',
        'db_passwd', 'smtp_pass', 'gcp_credential', 'gcp_credentials', 'ssh_public_key'
      ]) {
        expect(isSecretVariableName(name)).toBe(true);
      }
      for (const name of ['sudo_username', 'project_name', 'password_hint', 'token_url']) {
        expect(isSecretVariableName(name)).toBe(false);
      }
    });

    it('should mask secret values and truncate long plain values', () => {
      expect(formatVariableValueForDisplay('sudo_password', 'hunter2-hunter2-hunter2!')).toBe('(set, 24 chars)');
      expect(formatVariableValueForDisplay('sudo_password', '')).toBe('(empty)');
      expect(formatVariableValueForDisplay('sudo_username', 'admin')).toBe('admin');
      expect(formatVariableValueForDisplay('domain', 'a'.repeat(60))).toBe('a'.repeat(47) + '...');
    });

    it('should not print secret values in the variable listing', async () => {
      const scriptContent = `#!/bin/bash
echo "\${sudo_username} \${sudo_password} \${cloudflare_api_token}"`;
      const envContent = `sudo_username=admin
sudo_password=s3cret-sudo-pw`;

      mockFs.readFile
        .mockResolvedValueOnce(scriptContent)
        .mockResolvedValueOnce(envContent);
      process.env.TF_VAR_cloudflare_api_token = 'cf-real-token-value';

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');
      expect(result.sources.find(s => s.name === 'sudo_password')?.value).toBe('s3cret-sudo-pw');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        templateValidator.printValidationResults(result, 'test-project', 'dev');
        const output = logSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(output).not.toContain('s3cret-sudo-pw');
        expect(output).not.toContain('cf-real-token-value');
        expect(output).toContain('sudo_password = (set, 14 chars)');
        expect(output).toContain('cloudflare_api_token = (set, 19 chars)');
        expect(output).toContain('sudo_username = admin');
      } finally {
        logSpy.mockRestore();
      }
    });

    it('should warn about secret placeholders and empty secrets without printing the value', async () => {
      const scriptContent = `#!/bin/bash
echo "\${github_access_token} \${sudo_password}"`;
      const envContent = `github_access_token=your_github_token_here
sudo_password=`;

      mockFs.readFile
        .mockResolvedValueOnce(scriptContent)
        .mockResolvedValueOnce(envContent);

      const result = await templateValidator.validateUserDataTemplate('test-project', 'dev', 'vultr');

      expect(result.warnings).toContain(
        "Variable 'github_access_token' may contain placeholder value: (set, 22 chars)"
      );
      expect(result.warnings.join('\n')).not.toContain('your_github_token_here');
      expect(result.warnings.some(w => w.startsWith("Variable 'sudo_password' is defined but has empty value"))).toBe(true);
    });
  });
}); 