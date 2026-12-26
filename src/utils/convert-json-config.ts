import fs from 'fs-extra';
import path from 'path';
import type { UpdateStep, LifecycleMigrate } from './lifecycle-update';

export interface InfrastructureConfig {
  infrastructure: {
    compute: {
      ubuntu_version: string;
      vcpus: number;
      ram_gb: number;
      disk_gb: number;
      oci_shape?: string;
      /** Legacy name for preserve_instance (Hetzner also ignores volume format drift after import). */
      ignore_import_drift?: boolean;
      /** When true, user_data / image / SSH key changes do not force replacement of the compute instance. */
      preserve_instance?: boolean;
      /** Let a resize also grow the root disk (Hetzner, DigitalOcean). One-way; default false. */
      grow_disk?: boolean;
    };
    storage?: {
      external_volume: {
        enabled: boolean;
        size_gb: number;
        mount_directory: string;
        /** Vultr only: "storage_opt" (HDD, default) or "high_perf" (NVMe). */
        block_type?: string;
      };
      /** S3-compatible object storage (provider-specific; see docs). No secrets here. */
      object_storage?: {
        enabled: boolean;
        /** Optional explicit bucket name; omit for Terraform default naming. */
        bucket?: string;
      };
    };
    access: {
      ssh_public_key: string;
    };
    networking: {
      domains: string[];
    };
    initialization: {
      startup_script: string;
      /** Local files embedded into user_data.sh at deploy (not Terraform vars). */
      files?: Array<{
        source: string;
        destination: string;
        relative_to?: 'github-clone';
        mode?: string;
        owner?: string;
      }>;
      /** Scaffold-only user-data module spec; stripped before Terraform. */
      user_data?: Record<string, unknown>;
    };
    /** CLI-only app update recipe (`boundary-cli update`); stripped before Terraform. */
    lifecycle?: {
      update?: {
        workdir: string | { relative_to: 'github-clone' };
        steps: UpdateStep[];
      };
      /** `boundary-cli migrate` settings; see docs/MIGRATE_COMMAND.md. */
      migrate?: LifecycleMigrate;
    };
    /**
     * CLI-only email / SaaS integration (e.g. Mailgun IP allowlist).
     * Stripped before Terraform — see docs/EMAIL_MAILGUN.md.
     */
    email?: {
      provider: 'mailgun';
      options?: {
        manage_ip_allowlist?: boolean;
        remove_on_destroy?: boolean;
        region?: 'us' | 'eu';
        description?: string;
      };
    };
  };
}

export function convertJsonToTfvars(jsonFile: string): string {
  try {
    // Read and parse the JSON file
    const configContent = fs.readFileSync(jsonFile, 'utf-8');
    const config: InfrastructureConfig = JSON.parse(configContent);
    
    // Extract values from the JSON structure
    const infra = config.infrastructure || {};
    const compute = infra.compute || {};
    const storage: Partial<NonNullable<InfrastructureConfig['infrastructure']['storage']>> = infra.storage ?? {};
    const access = infra.access || {};
    const networking = infra.networking || {};
    const initialization = infra.initialization || {};
    
    // Generate terraform.tfvars content
    const tfvars: string[] = [];
    
    // Infrastructure object
    tfvars.push('infrastructure = {');
    
    // Compute section
    tfvars.push('  compute = {');
    tfvars.push(`    ubuntu_version = "${compute.ubuntu_version || "24.04"}"`);
    tfvars.push(`    vcpus = ${compute.vcpus || 1}`);
    tfvars.push(`    ram_gb = ${compute.ram_gb || 2}`);
    tfvars.push(`    disk_gb = ${compute.disk_gb || 20}`);
    if (compute.oci_shape) {
      tfvars.push(`    oci_shape = "${compute.oci_shape}"`);
    }
    if (compute.ignore_import_drift === true) {
      tfvars.push(`    ignore_import_drift = true`);
    }
    if (compute.preserve_instance === true) {
      tfvars.push(`    preserve_instance = true`);
    }
    if (compute.grow_disk === true) {
      tfvars.push(`    grow_disk = true`);
    }
    tfvars.push('  }');
    
    // Storage section (optional)
    if (storage && (storage.external_volume || storage.object_storage)) {
      tfvars.push('  storage = {');
      if (storage.external_volume) {
        const externalVolume = storage.external_volume;
        tfvars.push('    external_volume = {');
        tfvars.push(`      enabled = ${String(externalVolume.enabled || false).toLowerCase()}`);
        tfvars.push(`      size_gb = ${externalVolume.size_gb || 50}`);
        tfvars.push(`      mount_directory = "${externalVolume.mount_directory || "/mnt/data"}"`);
        if (externalVolume.block_type) {
          tfvars.push(`      block_type = "${externalVolume.block_type}"`);
        }
        tfvars.push('    }');
      }
      if (storage.object_storage) {
        const os = storage.object_storage;
        tfvars.push('    object_storage = {');
        tfvars.push(`      enabled = ${String(os.enabled ?? false).toLowerCase()}`);
        if (os.bucket !== undefined && os.bucket !== '') {
          tfvars.push(`      bucket = "${os.bucket}"`);
        }
        tfvars.push('    }');
      }
      tfvars.push('  }');
    }
    
    // Access section
    tfvars.push('  access = {');
    tfvars.push(`    ssh_public_key = "${access.ssh_public_key || ""}"`);
    tfvars.push('  }');
    
    // Networking section
    const domains = networking.domains || [];
    tfvars.push('  networking = {');
    tfvars.push(`    domains = ${JSON.stringify(domains)}`);
    tfvars.push('  }');
    
    // Initialization section
    const startupScript = initialization.startup_script || "";
    tfvars.push('  initialization = {');
    if (startupScript) {
      // Use Terraform heredoc syntax for multi-line strings
      tfvars.push('    startup_script = <<-EOT');
      // Replace literal \n with actual newlines
      const startupScriptLines = startupScript.replace(/\\n/g, '\n').split('\n');
      for (const line of startupScriptLines) {
        tfvars.push(`      ${line}`);
      }
      tfvars.push('    EOT');
    } else {
      tfvars.push('    startup_script = ""');
    }
    tfvars.push('  }');
    
    tfvars.push('}');
    
    // Provider (will be overridden by deploy script)
    tfvars.push('cloud_provider = "aws"');
    
    // OCI-specific variables (these should come from environment variables, not terraform.tfvars)
    // tfvars.push('oci_region = "us-ashburn-1"');
    // tfvars.push('oci_compartment_id = ""');
    // tfvars.push('oci_availability_domain = ""');
    // tfvars.push('oci_shape = "VM.Standard.E2.1"');
    // tfvars.push('oci_subnet_id = ""');
    
    // Return the terraform.tfvars content
    return tfvars.join('\n');
    
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes('ENOENT')) {
        throw new Error(`File ${jsonFile} not found`);
      } else if (error instanceof SyntaxError) {
        throw new Error(`Invalid JSON in ${jsonFile}: ${error.message}`);
      } else {
        throw new Error(`Error: ${error.message}`);
      }
    }
    throw new Error(`Unknown error: ${String(error)}`);
  }
}

// CLI interface for direct execution
export function runConvertJsonConfig(): void {
  const args = process.argv.slice(2);
  
  if (args.length !== 1) {
    console.error("Usage: tsx convert-json-config.ts <json_file>");
    process.exit(1);
  }
  
  const jsonFile = args[0]!;
  
  try {
    const tfvarsContent = convertJsonToTfvars(jsonFile);
    console.log(tfvarsContent);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

// Auto-execute if this file is run directly
if (import.meta.url === `file://${process.argv[1]}`) {
  runConvertJsonConfig();
}

// Export for use as a module
export default convertJsonToTfvars; 