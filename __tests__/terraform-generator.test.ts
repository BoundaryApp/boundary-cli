import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { TerraformGenerator, TerraformGeneratorOptions } from '../src/utils/terraform-generator';
import type { Provider } from '../src/types';

// Mock fs-extra
vi.mock('fs-extra');

describe('TerraformGenerator', () => {
  let generator: TerraformGenerator;
  let mockOptions: TerraformGeneratorOptions;
  let testWorkingDir: string;

  beforeEach(() => {
    generator = new TerraformGenerator();
    testWorkingDir = '/tmp/test-terraform';
    
    mockOptions = {
      project: 'test-project',
      provider: 'vultr',
      environment: 'dev',
      workingDir: testWorkingDir,
      infrastructureConfig: {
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
      },
      userDataScript: 'user_data',
      dryRun: false
    };

    // Reset mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('generateTerraformConfig', () => {
    it('should generate all required Terraform files', async () => {
      const mockEnsureDir = vi.mocked(fs.ensureDir);
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      const mockCopy = vi.mocked(fs.copy);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      expect(mockEnsureDir).toHaveBeenCalledWith(testWorkingDir);
      expect(mockWriteFile).toHaveBeenCalledTimes(6); // user_data.sh, main.tf, variables.tf, providers.tf, outputs.tf, backend.tf
      expect(mockCopy).toHaveBeenCalledWith(
        expect.stringContaining('versions.tf'),
        path.join(testWorkingDir, 'versions.tf')
      );
    });

    it('should always write backend.tf with explicit local backend', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      expect(mockWriteFile).toHaveBeenCalledWith(
        path.join(testWorkingDir, 'backend.tf'),
        expect.stringContaining('backend "local"')
      );
    });

    it('should write backend.tf for dry runs the same as non-dry-run', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);
      mockOptions.dryRun = true;

      await generator.generateTerraformConfig(mockOptions);

      const backendCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'backend.tf')
      );
      expect(backendCall).toBeDefined();
      expect(backendCall?.[1]).toContain('backend "local"');
    });
  });

  describe('Provider Templates', () => {
    describe('Vultr Template', () => {
      it('should generate valid Vultr Terraform configuration', async () => {
        const mockWriteFile = vi.mocked(fs.writeFile);
        const mockPathExists = vi.mocked(fs.pathExists);

        mockPathExists.mockResolvedValue(true);

        await generator.generateTerraformConfig(mockOptions);

        const mainTfCall = mockWriteFile.mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        );
        expect(mainTfCall).toBeDefined();

        const mainTfContent = mainTfCall![1] as string;
        
        // Check for Vultr-specific resources
        expect(mainTfContent).toContain('resource "vultr_instance"');
        expect(mainTfContent).toContain('data "vultr_os"');
        expect(mainTfContent).toContain('resource "vultr_block_storage"');
        expect(mainTfContent).toContain('resource "cloudflare_dns_record"');
        expect(mainTfContent).toContain('test-project-dev');
        expect(mainTfContent).toContain('Ubuntu 24.04');
      });

      it('uses the smallest real Vultr plan that fits and warns when it is larger', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.mocked(fs.pathExists).mockResolvedValue(true);

        await generator.generateTerraformConfig(mockOptions);

        const mainTfContent = vi.mocked(fs.writeFile).mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        )![1] as string;
        expect(mainTfContent).toContain('plan   = "vc2-4c-8gb"');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('using vc2-4c-8gb (4 vCPUs, 8 GB)'));
        warn.mockRestore();
      });

      it('refuses a Vultr size larger than every plan', async () => {
        vi.mocked(fs.pathExists).mockResolvedValue(true);
        mockOptions.infrastructureConfig.compute.vcpus = 32;

        await expect(generator.generateTerraformConfig(mockOptions)).rejects.toThrow(/No Vultr plan has 32 vCPUs/);
      });

      it('should include volume resources when external volume is enabled', async () => {
        const mockWriteFile = vi.mocked(fs.writeFile);
        const mockPathExists = vi.mocked(fs.pathExists);

        mockPathExists.mockResolvedValue(true);
        mockOptions.infrastructureConfig.storage.external_volume.enabled = true;

        await generator.generateTerraformConfig(mockOptions);

        const mainTfCall = mockWriteFile.mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        );
        const mainTfContent = mainTfCall![1] as string;

        expect(mainTfContent).toContain('resource "vultr_block_storage"');
        expect(mainTfContent).toContain('attached_to_instance = vultr_instance.instance.id');
        expect(mainTfContent).toContain('block_type = "storage_opt"');
        expect(mainTfContent).toContain('count = var.infrastructure.storage.external_volume.enabled ? 1 : 0');
      });

      it('uses the configured block type', async () => {
        vi.mocked(fs.pathExists).mockResolvedValue(true);
        mockOptions.infrastructureConfig.storage.external_volume.enabled = true;
        mockOptions.infrastructureConfig.storage.external_volume.block_type = 'high_perf';

        await generator.generateTerraformConfig(mockOptions);

        const mainTfContent = vi.mocked(fs.writeFile).mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        )![1] as string;
        expect(mainTfContent).toContain('block_type = "high_perf"');

        mockOptions.infrastructureConfig.storage.external_volume.block_type = 'nvme';
        await expect(generator.generateTerraformConfig(mockOptions)).rejects.toThrow(/block_type is "nvme"/);
      });

      it('should not include volume resources when external volume is disabled', async () => {
        const mockWriteFile = vi.mocked(fs.writeFile);
        const mockPathExists = vi.mocked(fs.pathExists);

        mockPathExists.mockResolvedValue(true);
        mockOptions.infrastructureConfig.storage.external_volume.enabled = false;

        await generator.generateTerraformConfig(mockOptions);

        const mainTfCall = mockWriteFile.mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        );
        const mainTfContent = mainTfCall![1] as string;

        expect(mainTfContent).toContain('count = var.infrastructure.storage.external_volume.enabled ? 1 : 0');
      });
    });

    describe('OCI Template', () => {
      it('should generate valid OCI Terraform configuration', async () => {
        const mockWriteFile = vi.mocked(fs.writeFile);
        const mockPathExists = vi.mocked(fs.pathExists);

        mockPathExists.mockResolvedValue(true);
        mockOptions.provider = 'oci';

        await generator.generateTerraformConfig(mockOptions);

        const mainTfCall = mockWriteFile.mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        );
        expect(mainTfCall).toBeDefined();

        const mainTfContent = mainTfCall![1] as string;
        
        // Check for OCI-specific resources
        expect(mainTfContent).toContain('resource "oci_core_instance"');
        expect(mainTfContent).toContain('data "oci_core_images"');
        expect(mainTfContent).toContain('data "oci_identity_availability_domains"');
        expect(mainTfContent).toContain('test-project-dev');
      });
    });

    describe('Scaleway Template', () => {
      const generateScaleway = async (
        overrides: { compute?: object; scalewaySshKeyId?: string | null } = {}
      ): Promise<{ main: string; outputs: string; variables: string }> => {
        vi.mocked(fs.pathExists).mockResolvedValue(true);
        await generator.generateTerraformConfig({
          ...mockOptions,
          provider: 'scaleway',
          infrastructureConfig: {
            ...mockOptions.infrastructureConfig,
            compute: { ubuntu_version: '24.04', vcpus: 2, ram_gb: 4, disk_gb: 40, ...(overrides.compute ?? {}) },
          },
          ...('scalewaySshKeyId' in overrides ? { scalewaySshKeyId: overrides.scalewaySshKeyId } : {}),
        });
        const file = (name: string) =>
          vi.mocked(fs.writeFile).mock.calls.find((call) => call[0] === path.join(testWorkingDir, name))?.[1] as string;
        return { main: file('main.tf'), outputs: file('outputs.tf'), variables: file('variables.tf') };
      };

      it('generates a PLAY2/PRO2 server with an SBS root volume, a flexible IP and an SBS data volume', async () => {
        const { main, outputs } = await generateScaleway();
        expect(main).toContain('type  = "PLAY2-NANO"');
        expect(main).toContain('image = "ubuntu_noble"');
        expect(main).toMatch(/root_volume\s*{[^}]*volume_type\s*=\s*"sbs_volume"[^}]*size_in_gb\s*=\s*var\.infrastructure\.compute\.disk_gb/s);
        expect(main).toContain('resource "scaleway_instance_ip" "ip"');
        expect(main).toContain('ip_id = scaleway_instance_ip.ip.id');
        expect(main).toContain('"cloud-init" = file("user_data.sh")');
        expect(main).toMatch(/additional_volume_ids\s*=\s*var\.infrastructure\.storage\.external_volume\.enabled \? \[scaleway_block_volume\.volume\[0\]\.id\] : \[\]/);
        expect(main).toContain('iops       = 5000');
        expect(main).not.toContain('scaleway_instance_volume');
        expect(main).not.toContain('b_ssd');
        expect(main).not.toContain('DEV1');
        expect(main).toContain('content = scaleway_instance_ip.ip.address');
        expect(main).toContain('name  = "test-project-dev"');
        expect(outputs).toContain('value       = scaleway_instance_ip.ip.address');
      });

      it('creates no SSH key when the project already has it', async () => {
        const { main } = await generateScaleway({ scalewaySshKeyId: 'k-1' });
        expect(main).toMatch(/resource "scaleway_iam_ssh_key" "main" {\s*count\s*=\s*0/);
      });

      it('creates the SSH key before the server when the project has none', async () => {
        const { main } = await generateScaleway({ scalewaySshKeyId: null });
        expect(main).toMatch(/resource "scaleway_iam_ssh_key" "main" {\s*count\s*=\s*1/);
        expect(main).toContain('name       = "test-project-dev-ssh-key"');
        expect(main).toContain('depends_on = [scaleway_iam_ssh_key.main]');
      });

      it('ignores image and user_data changes with preserve_instance', async () => {
        const { main } = await generateScaleway({ compute: { preserve_instance: true } });
        expect(main).toContain('ignore_changes = [image, user_data]');
      });

      it('refuses an Ubuntu release with no Scaleway image label', async () => {
        await expect(generateScaleway({ compute: { ubuntu_version: '20.04' } })).rejects.toThrow(
          'Ubuntu 20.04 has no Scaleway image label'
        );
      });

      it('declares scaleway_zone without a null default', async () => {
        const { variables } = await generateScaleway();
        expect(variables).toMatch(/variable "scaleway_zone" {[^}]*type\s*=\s*string\s*}/s);
      });
    });

    describe('Unsupported Providers', () => {
      it('should handle unsupported providers gracefully', async () => {
        const mockWriteFile = vi.mocked(fs.writeFile);
        const mockPathExists = vi.mocked(fs.pathExists);

        mockPathExists.mockResolvedValue(true);
        mockOptions.provider = 'aws' as Provider;

        await generator.generateTerraformConfig(mockOptions);

        const mainTfCall = mockWriteFile.mock.calls.find(
          call => call[0] === path.join(testWorkingDir, 'main.tf')
        );
        expect(mainTfCall).toBeDefined();

        const mainTfContent = mainTfCall![1] as string;
        
        // Check that it generates a placeholder template
        expect(mainTfContent).toContain('AWS Infrastructure for test-project (dev)');
        expect(mainTfContent).toContain('AWS template not yet implemented');
      });
    });
  });

  describe('Variables Generation', () => {
    it('should generate correct variables.tf content', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      const variablesTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'variables.tf')
      );
      expect(variablesTfCall).toBeDefined();

      const variablesTfContent = variablesTfCall![1] as string;
      
      expect(variablesTfContent).toContain('variable "project_name"');
      expect(variablesTfContent).toContain('variable "environment"');
      expect(variablesTfContent).toContain('variable "cloud_provider"');
      expect(variablesTfContent).toContain('variable "infrastructure"');
      expect(variablesTfContent).toContain('test-project');
      expect(variablesTfContent).toContain('dev');
      expect(variablesTfContent).toContain('vultr');
    });

    it('should include provider-specific variables for Vultr', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      const variablesTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'variables.tf')
      );
      const variablesTfContent = variablesTfCall![1] as string;
      
      expect(variablesTfContent).toContain('variable "vultr_region"');
      expect(variablesTfContent).toContain('variable "vultr_api_key"');
      expect(variablesTfContent).toContain('variable "cloudflare_api_token"');
      expect(variablesTfContent).toContain('variable "cloudflare_zone_id"');
    });

    it('strips CLI-only email block from infrastructure variable default', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      (mockOptions.infrastructureConfig as any).email = {
        provider: 'mailgun',
        options: { manage_ip_allowlist: true, region: 'us' },
      };
      (mockOptions.infrastructureConfig as any).lifecycle = {
        update: { workdir: '/app', steps: [{ run: 'true' }] },
      };

      await generator.generateTerraformConfig(mockOptions);

      const variablesTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'variables.tf')
      );
      const variablesTfContent = variablesTfCall![1] as string;

      expect(variablesTfContent).not.toContain('manage_ip_allowlist');
      expect(variablesTfContent).not.toContain('mailgun');
      expect(variablesTfContent).not.toContain('"email"');
      expect(variablesTfContent).not.toContain('lifecycle');
      expect(variablesTfContent).not.toContain('initialization');
    });

    it('should include provider-specific variables for OCI', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);
      mockOptions.provider = 'oci';

      await generator.generateTerraformConfig(mockOptions);

      const variablesTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'variables.tf')
      );
      const variablesTfContent = variablesTfCall![1] as string;
      
      expect(variablesTfContent).toContain('variable "tenancy_ocid"');
      expect(variablesTfContent).toContain('variable "user_ocid"');
      expect(variablesTfContent).toContain('variable "fingerprint"');
      expect(variablesTfContent).toContain('variable "private_key_path"');
      expect(variablesTfContent).toContain('variable "oci_region"');
    });
  });

  describe('Providers Configuration', () => {
    it('should generate correct providers.tf for Vultr', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      const providersTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'providers.tf')
      );
      expect(providersTfCall).toBeDefined();

      const providersTfContent = providersTfCall![1] as string;
      
      expect(providersTfContent).toContain('provider "vultr"');
      expect(providersTfContent).toContain('provider "cloudflare"');
      expect(providersTfContent).toContain('api_key = var.vultr_api_key');
      expect(providersTfContent).toContain('provider "cloudflare"');
    });

    it('should generate correct providers.tf for OCI', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);
      mockOptions.provider = 'oci';

      await generator.generateTerraformConfig(mockOptions);

      const providersTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'providers.tf')
      );
      const providersTfContent = providersTfCall![1] as string;
      
      expect(providersTfContent).toContain('provider "oci"');
      expect(providersTfContent).toContain('tenancy_ocid = var.tenancy_ocid');
      expect(providersTfContent).toContain('user_ocid    = var.user_ocid');
    });
  });

  describe('Outputs Generation', () => {
    it('should generate correct outputs.tf', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      const outputsTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'outputs.tf')
      );
      expect(outputsTfCall).toBeDefined();

      const outputsTfContent = outputsTfCall![1] as string;
      
      expect(outputsTfContent).toContain('output "public_ip"');
      expect(outputsTfContent).toContain('output "instance_id"');
      expect(outputsTfContent).toContain('output "volume_id"');
      expect(outputsTfContent).toContain('vultr_instance.instance.main_ip');
      expect(outputsTfContent).toContain('vultr_instance.instance.id');
      expect(outputsTfContent).toContain('vultr_block_storage.volume[0].id');
    });

    it('should generate correct outputs for OCI', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);
      mockOptions.provider = 'oci';

      await generator.generateTerraformConfig(mockOptions);

      const outputsTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'outputs.tf')
      );
      const outputsTfContent = outputsTfCall![1] as string;
      
      expect(outputsTfContent).toContain('oci_core_instance.instance.public_ip');
      expect(outputsTfContent).toContain('oci_core_instance.instance.id');
      expect(outputsTfContent).toContain('oci_core_volume.volume[0].id');
    });
  });

  describe('Infrastructure Configuration', () => {
    it('should include infrastructure config in variables', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);

      mockPathExists.mockResolvedValue(true);

      await generator.generateTerraformConfig(mockOptions);

      const variablesTfCall = mockWriteFile.mock.calls.find(
        call => call[0] === path.join(testWorkingDir, 'variables.tf')
      );
      const variablesTfContent = variablesTfCall![1] as string;
      
      expect(variablesTfContent).toContain('"ubuntu_version": "24.04"');
      expect(variablesTfContent).toContain('"vcpus": 2');
      expect(variablesTfContent).toContain('"ram_gb": 8');
      expect(variablesTfContent).toContain('"disk_gb": 20');
      expect(variablesTfContent).toContain('"enabled": true');
      expect(variablesTfContent).toContain('"size_gb": 80');
      expect(variablesTfContent).toContain('"mount_directory": "/mnt/data"');
      expect(variablesTfContent).toContain('"api.test.com"');
      expect(variablesTfContent).toContain('"docs.test.com"');
    });
  });

  describe('Hetzner template with object storage', () => {
    it('includes aws_s3_bucket and aliased aws provider when object_storage is enabled', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      const hetznerOpts: TerraformGeneratorOptions = {
        ...mockOptions,
        provider: 'hetzner',
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          storage: {
            ...mockOptions.infrastructureConfig.storage,
            object_storage: { enabled: true, bucket: 'my-test-bucket' }
          }
        }
      };

      await generator.generateTerraformConfig(hetznerOpts);

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).toContain('object_storage_effective_endpoint');
      expect(mainTf).toContain('your-objectstorage.com');
      expect(mainTf).toContain('resource "aws_s3_bucket" "object_storage"');
      expect(mainTf).toContain('provider = aws.object_storage');

      const providersTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'providers.tf')
      )?.[1] as string;
      expect(providersTf).toContain('alias = "object_storage"');
      expect(providersTf).toContain('endpoints');
      expect(providersTf).toContain('local.object_storage_effective_endpoint');

      const outputsTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'outputs.tf')
      )?.[1] as string;
      expect(outputsTf).toContain('object_storage_bucket_id');
      expect(outputsTf).toContain('object_storage_endpoint');
    });

    it('omits S3 resources when object_storage is disabled', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      const hetznerOpts: TerraformGeneratorOptions = {
        ...mockOptions,
        provider: 'hetzner',
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          storage: {
            ...mockOptions.infrastructureConfig.storage,
            object_storage: { enabled: false }
          }
        }
      };

      await generator.generateTerraformConfig(hetznerOpts);

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).not.toContain('aws_s3_bucket');

      const providersTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'providers.tf')
      )?.[1] as string;
      expect(providersTf).not.toContain('object_storage');
    });

    it('uses ubuntu image slug on hcloud_server (not data.hcloud_image.ubuntu.id)', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      const hetznerOpts: TerraformGeneratorOptions = {
        ...mockOptions,
        provider: 'hetzner'
      };

      await generator.generateTerraformConfig(hetznerOpts);

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).toContain('image       = "ubuntu-24.04"');
      expect(mainTf).not.toContain('data.hcloud_image.ubuntu.id');
    });

    it.each([
      ['hetzner', undefined, 'keep_disk   = true'],
      ['hetzner', true, 'keep_disk   = false'],
      ['digitalocean', undefined, 'resize_disk = false'],
      ['digitalocean', true, 'resize_disk = true']
    ] as const)('%s with grow_disk=%s writes %s', async (provider, growDisk, expected) => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      vi.mocked(fs.pathExists).mockResolvedValue(true);

      await generator.generateTerraformConfig({
        ...mockOptions,
        provider,
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          compute: { ...mockOptions.infrastructureConfig.compute, grow_disk: growDisk }
        }
      });

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).toContain(expected);
    });

    it('adds lifecycle ignore_changes when compute.ignore_import_drift is true', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      const hetznerOpts: TerraformGeneratorOptions = {
        ...mockOptions,
        provider: 'hetzner',
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          compute: {
            ...mockOptions.infrastructureConfig.compute,
            ignore_import_drift: true
          }
        }
      };

      await generator.generateTerraformConfig(hetznerOpts);

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).toContain('ignore_changes = [image, ssh_keys, user_data]');
      expect(mainTf).toContain('ignore_changes = [format]');
    });

    it('does not add import lifecycle blocks when ignore_import_drift is false', async () => {
      const mockWriteFile = vi.mocked(fs.writeFile);
      const mockPathExists = vi.mocked(fs.pathExists);
      mockPathExists.mockResolvedValue(true);

      const hetznerOpts: TerraformGeneratorOptions = {
        ...mockOptions,
        provider: 'hetzner',
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          compute: {
            ...mockOptions.infrastructureConfig.compute,
            ignore_import_drift: false
          }
        }
      };

      await generator.generateTerraformConfig(hetznerOpts);

      const mainTf = mockWriteFile.mock.calls.find(
        (call) => call[0] === path.join(testWorkingDir, 'main.tf')
      )?.[1] as string;
      expect(mainTf).not.toContain('ignore_changes = [image, ssh_keys, user_data]');
    });
  });

  describe('Instance preservation lifecycle', () => {
    const generateMainTf = async (
      provider: TerraformGeneratorOptions['provider'],
      computeOverrides: Record<string, unknown>
    ): Promise<string> => {
      vi.mocked(fs.pathExists).mockResolvedValue(true);
      await generator.generateTerraformConfig({
        ...mockOptions,
        provider,
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          compute: { ...mockOptions.infrastructureConfig.compute, ...computeOverrides }
        }
      });
      return vi
        .mocked(fs.writeFile)
        .mock.calls.find((call) => call[0] === path.join(testWorkingDir, 'main.tf'))?.[1] as string;
    };

    const cases: Array<[TerraformGeneratorOptions['provider'], string, string]> = [
      ['vultr', 'vultr_instance', 'ignore_changes = [user_data, os_id, ssh_key_ids]'],
      ['digitalocean', 'digitalocean_droplet', 'ignore_changes = [user_data, image, ssh_keys]'],
      ['hetzner', 'hcloud_server', 'ignore_changes = [image, ssh_keys, user_data]']
    ];

    for (const [provider, resourceType, ignoreLine] of cases) {
      it(`${provider}: preserve_instance adds ignore_changes to ${resourceType}`, async () => {
        const mainTf = await generateMainTf(provider, { preserve_instance: true });
        const instanceBlock = mainTf.slice(mainTf.indexOf(`resource "${resourceType}" "instance"`));
        expect(instanceBlock.slice(0, instanceBlock.indexOf('\n}\n'))).toContain(ignoreLine);
      });

      it(`${provider}: legacy ignore_import_drift adds the same ignore_changes`, async () => {
        const mainTf = await generateMainTf(provider, { ignore_import_drift: true });
        expect(mainTf).toContain(ignoreLine);
      });

      it(`${provider}: no lifecycle ignore_changes on the instance by default`, async () => {
        const mainTf = await generateMainTf(provider, {});
        expect(mainTf).not.toContain(ignoreLine);
      });
    }

    it('declares preserve_instance in the variables.tf compute object', async () => {
      await generateMainTf('vultr', { preserve_instance: true });
      const variablesTf = vi
        .mocked(fs.writeFile)
        .mock.calls.find((call) => call[0] === path.join(testWorkingDir, 'variables.tf'))?.[1] as string;
      expect(variablesTf).toContain('preserve_instance      = optional(bool)');
    });
  });

  // A droplet and volume imported from another Terraform project keep their own settings; these
  // fields let infra.json describe them so the plan after import-state doesn't replace either.
  describe('DigitalOcean settings for an imported droplet and volume', () => {
    const generateDoMainTf = async (
      compute: Record<string, unknown>,
      volume: Record<string, unknown>
    ): Promise<string> => {
      vi.mocked(fs.pathExists).mockResolvedValue(true);
      await generator.generateTerraformConfig({
        ...mockOptions,
        provider: 'digitalocean',
        infrastructureConfig: {
          ...mockOptions.infrastructureConfig,
          compute: { ...mockOptions.infrastructureConfig.compute, ...compute },
          storage: {
            external_volume: { ...mockOptions.infrastructureConfig.storage.external_volume, ...volume }
          }
        }
      });
      return vi
        .mocked(fs.writeFile)
        .mock.calls.find((call) => call[0] === path.join(testWorkingDir, 'main.tf'))?.[1] as string;
    };
    const block = (mainTf: string, header: string): string => {
      const start = mainTf.indexOf(header);
      expect(start).toBeGreaterThanOrEqual(0);
      return mainTf.slice(start, mainTf.indexOf('\n}\n', start));
    };

    it('sets ipv6 and monitoring on the droplet when compute asks for them', async () => {
      const droplet = block(
        await generateDoMainTf({ ipv6: true, monitoring: true }, {}),
        'resource "digitalocean_droplet" "instance"'
      );
      expect(droplet).toContain('ipv6       = true');
      expect(droplet).toContain('monitoring = true');
    });

    it('leaves ipv6 and monitoring out by default, so existing plans are unchanged', async () => {
      const droplet = block(await generateDoMainTf({}, {}), 'resource "digitalocean_droplet" "instance"');
      expect(droplet).not.toContain('ipv6');
      expect(droplet).not.toContain('monitoring');
    });

    it('uses the configured volume name and description', async () => {
      const volume = block(
        await generateDoMainTf({}, { name: 'karakeep-data-production', description: 'Karakeep "persistent" data' }),
        'resource "digitalocean_volume" "volume"'
      );
      expect(volume).toContain('name        = "karakeep-data-production"');
      expect(volume).toContain('description = "Karakeep \\"persistent\\" data"');
    });

    it('keeps the generated volume name and description by default', async () => {
      const volume = block(await generateDoMainTf({}, {}), 'resource "digitalocean_volume" "volume"');
      expect(volume).toContain('name        = replace(replace("test-project-dev-volume", ".", ""), "-", "")');
      expect(volume).toContain('description = "Volume for test-project-dev"');
    });

    it('refuses a volume name DigitalOcean would reject', async () => {
      await expect(generateDoMainTf({}, { name: 'Karakeep_Data' })).rejects.toThrow(/external_volume\.name/);
    });

    it('ignores the create-only filesystem fields on the volume with preserve_instance', async () => {
      const volume = block(
        await generateDoMainTf({ preserve_instance: true }, {}),
        'resource "digitalocean_volume" "volume"'
      );
      expect(volume).toContain('ignore_changes = [initial_filesystem_type, initial_filesystem_label]');
    });

    it('declares the new fields in variables.tf', async () => {
      await generateDoMainTf({}, {});
      const variablesTf = vi
        .mocked(fs.writeFile)
        .mock.calls.find((call) => call[0] === path.join(testWorkingDir, 'variables.tf'))?.[1] as string;
      expect(variablesTf).toContain('ipv6                   = optional(bool)');
      expect(variablesTf).toContain('monitoring             = optional(bool)');
      expect(variablesTf).toContain('name            = optional(string)');
      expect(variablesTf).toContain('description     = optional(string)');
    });
  });

  describe('Vultr SSH key', () => {
    const generateVultrMainTf = async (
      vultrSshKeyId: string | null | undefined,
      domains: string[] = []
    ): Promise<string> => {
      vi.mocked(fs.pathExists).mockResolvedValue(true);
      await generator.generateTerraformConfig({
        ...mockOptions,
        infrastructureConfig: { ...mockOptions.infrastructureConfig, networking: { domains } },
        ...(vultrSshKeyId !== undefined ? { vultrSshKeyId } : {})
      });
      return vi
        .mocked(fs.writeFile)
        .mock.calls.find((call) => call[0] === path.join(testWorkingDir, 'main.tf'))?.[1] as string;
    };

    it('creates the key without a data source lookup when the account has none', async () => {
      const mainTf = await generateVultrMainTf(null);
      expect(mainTf).not.toContain('data "vultr_ssh_key"');
      expect(mainTf).toContain('resource "vultr_ssh_key" "main" {\n  count = 1');
      expect(mainTf).toContain('ssh_key_id = vultr_ssh_key.main[0].id');
      expect(mainTf).toContain('ssh_key_ids = [local.ssh_key_id]');
    });

    it('uses the existing key id as-is, so ssh_key_ids on a deployed instance is unchanged', async () => {
      const mainTf = await generateVultrMainTf('44444444-aaaa-4bbb-8ccc-000000000003');
      expect(mainTf).not.toContain('data "vultr_ssh_key"');
      expect(mainTf).not.toContain('resource "vultr_ssh_key"');
      expect(mainTf).toContain('ssh_key_id = "44444444-aaaa-4bbb-8ccc-000000000003"');
      expect(mainTf).toContain('ssh_key_ids = [local.ssh_key_id]');
    });

    it('falls back to the data source lookup when the key was not resolved', async () => {
      const mainTf = await generateVultrMainTf(undefined);
      expect(mainTf).toContain('data "vultr_ssh_key" "existing"');
      expect(mainTf).toContain('ssh_key_id = data.vultr_ssh_key.existing.id');
      expect(mainTf).not.toContain('resource "vultr_ssh_key"');
    });

    it('never compares the singular data source id to null', async () => {
      for (const id of [null, 'abc', undefined]) {
        expect(await generateVultrMainTf(id)).not.toContain('existing.id == null');
      }
    });
  });

  describe('Cloudflare without domains', () => {
    const providers: Provider[] = ['vultr', 'oci', 'scaleway', 'hetzner', 'digitalocean'];
    const readFile = (name: string): string =>
      vi.mocked(fs.writeFile).mock.calls.find((call) => call[0] === path.join(testWorkingDir, name))?.[1] as string;

    for (const provider of providers) {
      it(`${provider}: passes the token only when there are domains or it is 40 characters`, async () => {
        vi.mocked(fs.pathExists).mockResolvedValue(true);
        await generator.generateTerraformConfig({
          ...mockOptions,
          provider,
          infrastructureConfig: { ...mockOptions.infrastructureConfig, networking: { domains: [] } }
        });
        expect(readFile('providers.tf')).toContain(
          'api_token = length(var.infrastructure.networking.domains) > 0 || length(var.cloudflare_api_token) == 40 ? var.cloudflare_api_token : null'
        );
        expect(readFile('providers.tf')).not.toMatch(/api_token = var\.cloudflare_api_token\n/);
      });

      it(`${provider}: Cloudflare variables are optional`, async () => {
        vi.mocked(fs.pathExists).mockResolvedValue(true);
        await generator.generateTerraformConfig({ ...mockOptions, provider });
        const variablesTf = readFile('variables.tf');
        for (const name of ['cloudflare_api_token', 'cloudflare_zone_id']) {
          const block = variablesTf.slice(variablesTf.indexOf(`variable "${name}"`));
          expect(block.slice(0, block.indexOf('\n}'))).toContain('default     = ""');
        }
      });
    }
  });

  describe('Error Handling', () => {
    it('should copy bundled versions.tf when available', async () => {
      const mockCopy = vi.mocked(fs.copy);

      await generator.generateTerraformConfig(mockOptions);

      expect(mockCopy).toHaveBeenCalled();
      const copiedToVersions = mockCopy.mock.calls.some(
        (call) => String(call[1]).endsWith('versions.tf')
      );
      expect(copiedToVersions).toBe(true);
    });

    it('should handle fs-extra errors', async () => {
      const mockEnsureDir = vi.mocked(fs.ensureDir);
      mockEnsureDir.mockRejectedValue(new Error('Permission denied'));

      await expect(generator.generateTerraformConfig(mockOptions))
        .rejects
        .toThrow('Permission denied');
    });
  });
}); 