import { describe, it, expect } from 'vitest';
import { convertJsonToTfvars } from '../src/utils/convert-json-config';
import fs from 'fs-extra';
import path from 'path';

describe('convertJsonToTfvars', () => {
  it('should convert JSON config to Terraform variables format', async () => {
    // Create a test JSON config
    const testConfig = {
      infrastructure: {
        compute: {
          ubuntu_version: "24.04",
          vcpus: 2,
          ram_gb: 4,
          disk_gb: 40
        },
        storage: {
          external_volume: {
            enabled: true,
            size_gb: 100,
            mount_directory: "/mnt/data"
          }
        },
        access: {
          ssh_public_key: "ssh-rsa test-key"
        },
        networking: {
          domains: ["test.example.com", "www.test.example.com"]
        },
        initialization: {
          startup_script: "#!/bin/bash\necho 'Hello World'\n"
        }
      }
    };

    // Create temporary config file
    const tempDir = path.join(process.cwd(), 'temp-test');
    await fs.ensureDir(tempDir);
    const configPath = path.join(tempDir, 'test-config.json');
    await fs.writeFile(configPath, JSON.stringify(testConfig, null, 2));

    try {
      // Convert the config
      const result = convertJsonToTfvars(configPath);

      // Verify the output contains expected content
      expect(result).toContain('infrastructure = {');
      expect(result).toContain('compute = {');
      expect(result).toContain('ubuntu_version = "24.04"');
      expect(result).toContain('vcpus = 2');
      expect(result).toContain('ram_gb = 4');
      expect(result).toContain('disk_gb = 40');
      expect(result).toContain('storage = {');
      expect(result).toContain('external_volume = {');
      expect(result).toContain('enabled = true');
      expect(result).toContain('size_gb = 100');
      expect(result).toContain('mount_directory = "/mnt/data"');
      expect(result).toContain('access = {');
      expect(result).toContain('ssh_public_key = "ssh-rsa test-key"');
      expect(result).toContain('networking = {');
      expect(result).toContain('domains = ["test.example.com","www.test.example.com"]');
      expect(result).toContain('initialization = {');
      expect(result).toContain('startup_script = <<-EOT');
      expect(result).toContain('#!/bin/bash');
      expect(result).toContain('echo \'Hello World\'');
      expect(result).toContain('EOT');
      expect(result).toContain('cloud_provider = "aws"');

    } finally {
      // Clean up
      await fs.remove(tempDir);
    }
  });

  it('should handle missing optional fields with defaults', async () => {
    // Create a minimal JSON config
    const testConfig = {
      infrastructure: {}
    };

    // Create temporary config file
    const tempDir = path.join(process.cwd(), 'temp-test');
    await fs.ensureDir(tempDir);
    const configPath = path.join(tempDir, 'test-config.json');
    await fs.writeFile(configPath, JSON.stringify(testConfig, null, 2));

    try {
      // Convert the config
      const result = convertJsonToTfvars(configPath);

      // Verify default values are used
      expect(result).toContain('ubuntu_version = "24.04"');
      expect(result).toContain('vcpus = 1');
      expect(result).toContain('ram_gb = 2');
      expect(result).toContain('disk_gb = 20');
      expect(result).toContain('enabled = false');
      expect(result).toContain('size_gb = 50');
      expect(result).toContain('mount_directory = "/mnt/data"');
      expect(result).toContain('ssh_public_key = ""');
      expect(result).toContain('domains = []');
      expect(result).toContain('startup_script = ""');

    } finally {
      // Clean up
      await fs.remove(tempDir);
    }
  });

  it('should emit preserve_instance in the compute block when set', async () => {
    const tempDir = path.join(process.cwd(), 'temp-test-preserve');
    await fs.ensureDir(tempDir);
    const configPath = path.join(tempDir, 'test-config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ infrastructure: { compute: { ubuntu_version: '24.04', preserve_instance: true } } })
    );

    try {
      expect(convertJsonToTfvars(configPath)).toContain('preserve_instance = true');
    } finally {
      await fs.remove(tempDir);
    }
  });

  it('should throw error for non-existent file', () => {
    expect(() => {
      convertJsonToTfvars('/non/existent/file.json');
    }).toThrow('File /non/existent/file.json not found');
  });

  it('should throw error for invalid JSON', async () => {
    // Create temporary config file with invalid JSON
    const tempDir = path.join(process.cwd(), 'temp-test');
    await fs.ensureDir(tempDir);
    const configPath = path.join(tempDir, 'invalid-config.json');
    await fs.writeFile(configPath, 'invalid json content');

    try {
      expect(() => {
        convertJsonToTfvars(configPath);
      }).toThrow('Invalid JSON in');
    } finally {
      // Clean up
      await fs.remove(tempDir);
    }
  });
}); 