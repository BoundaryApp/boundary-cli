import { Command } from 'commander';
import chalk from 'chalk';
import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path, { join } from 'path';
import { logger } from '../utils/logger';
import type { Provider, EnvironmentType } from '../types/index';
import { getTerraformEnv } from '../utils/env';
import { CredentialValidator } from '../utils/credentials';
import { ToolChecker } from '../utils/tools';
import { ProviderValidator } from '../utils/provider-validation';
import { ShellCompatibility } from '../utils/shell-compatibility';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import * as fs from 'fs-extra';
import { getInfrastructureWorkspaceRoot, getDeploymentWorkingDir, inferProjectName, getBundledVersionsTfPath } from '../utils/paths';
import { TemplateValidator } from '../utils/template-validation';
import { findInfrastructureConfig } from '../utils/config-loader';
import { substituteUserDataVariables, resolveUserDataTemplate } from '../utils/user-data-substitution';
import { applyScriptTemplates } from '../utils/config-template';
import { validateUserDataFiles } from '../utils/user-data-files';
import { applyInitializationFiles, resolveFilesDelivery, type FilesDelivery } from '../utils/boot-files';
import { findSecretsInUserData, formatUserDataSecretWarning } from '../utils/user-data-secrets';
import {
  extractUserDataSpecFromConfig,
  resolveGithubCloneAppDir,
} from '../utils/user-data-assembler';
import { assertObjectStorageForProvider } from '../utils/object-storage-capabilities';
import { vultrPlanFor } from '../utils/vultr-plans';
import { scalewayServerType } from '../utils/instance-types';
import { vultrBlockSizeProblem, vultrBlockType, vultrBlockTypeLabel } from '../utils/vultr-block-storage';

interface PreflightOptions {
  provider: Provider;
  environment: EnvironmentType;
  project?: string;
  skipProvider?: boolean;
  skipTerraformValidation?: boolean;
  verbose?: boolean;
  interactive?: boolean;
}

interface CheckResult {
  name: string;
  passed: boolean;
  message: string;
  details?: string;
}

export function preflightCommand(program: Command) {
  const providerList = formatProviderHelpList();

  const preflight = program
    .command('preflight')
    .description('Comprehensive pre-flight validation before deployment')
    .argument('<provider>', `Cloud provider. ${providerList}`)
    .option('-p, --project <project>', 'Project name (defaults to workspace directory name)')
    .option('-e, --environment <environment>', 'Environment (dev, staging, production) [default: dev]')
    .option('--skip-provider', 'Skip provider-specific validation')
    .option('-v, --verbose', 'Enable verbose output')
    .option('-i, --interactive', 'Enable interactive credential prompting')
    .action(async (provider, options) => {
      try {
        // Resolve provider alias to canonical name
        const resolvedProvider = resolveRunnableProvider(provider);
        
        const preflightManager = new PreflightManager();
        
        const preflightOptions: PreflightOptions = {
          provider: resolvedProvider,
          environment: options.environment || 'dev',
          project: options.project,
          skipProvider: options.skipProvider,
          verbose: options.verbose,
          interactive: options.interactive
        };

        const allChecksPassed = await preflightManager.runPreflight(preflightOptions);
        
        if (allChecksPassed) {
          console.log(chalk.green.bold('\n🎉 All pre-flight checks passed!'));
          console.log(chalk.green('✅ Ready for deployment'));
          process.exit(0);
        } else {
          console.log(chalk.red.bold('\n❌ Some pre-flight checks failed'));
          console.log(chalk.yellow('Please fix the issues above before proceeding with deployment'));
          process.exit(1);
        }
        
      } catch (error) {
        console.error(chalk.red('❌ Pre-flight check failed:'), error);
        logger.error('Pre-flight check failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
}

export class PreflightManager {
  private projectRoot: string;
  private allChecksPassed = true;
  private results: CheckResult[] = [];

  constructor() {
    // User workspace (cwd walk), not the globally installed CLI package path
    this.projectRoot = getInfrastructureWorkspaceRoot();
  }

  async runPreflight(options: PreflightOptions): Promise<boolean> {
    options.project = options.project || inferProjectName();

    console.log(chalk.magenta.bold(`🚀 Starting Pre-flight Check for ${options.provider} (${options.environment})`));
    console.log(chalk.gray(`Workspace: ${this.projectRoot}`));
    console.log(chalk.gray(`Project: ${options.project}`));
    
    // Check shell compatibility first
    await this.checkShellCompatibility();
    
    // Load flat workspace .env files
    await this.loadEnvironmentFiles(options);

    // Run all checks
    await this.checkToolAvailability(options.provider);
    await this.checkProjectStructure(options);
    await this.checkCredentials(options.provider, options.environment, options.interactive, options.project);
    await this.checkProviderVersions(options);
    
    if (!options.skipProvider) {
      await this.checkProviderSpecificValues(options);
    } else {
      this.printSection('Provider-Specific Value Validation');
      this.printWarning('Skipping provider-specific value validation');
    }
    
    // Check user data script validation
    await this.checkUserDataScript(options);
    
    // Check template variable validation
    await this.checkTemplateVariables(options);
    
    // Skip Terraform validation if requested
    if (!options.skipTerraformValidation) {
      await this.checkTerraformConfiguration(options);
    } else {
      this.printSection('Terraform Configuration Validation');
      this.addResult('Terraform Configuration', true, 'Skipped Terraform validation');
    }
    
    await this.checkPotentialIssues();

    // Print summary
    this.printSection('Pre-flight Check Summary');
    this.printResults();

    return this.allChecksPassed;
  }

  private async checkShellCompatibility(): Promise<void> {
    this.printSection('Shell Compatibility Check');
    this.printStep('Checking shell compatibility...');

    const shellInfo = ShellCompatibility.detectShell();
    const compatibility = ShellCompatibility.checkShellCompatibility();

    this.addResult('Shell Detection', true, `Detected: ${shellInfo.name}${shellInfo.version ? ` (${shellInfo.version})` : ''}`);
    this.addResult('Interactive Mode', ShellCompatibility.isInteractive(), 
      ShellCompatibility.isInteractive() ? 'Running in interactive mode' : 'Running in non-interactive mode');

    if (shellInfo.isFish) {
      this.addResult('Fish Shell Support', true, 'Fish shell detected - environment variables may need manual setup');
      this.printWarning('Fish shell detected. Some environment variable features may require manual setup.');
    }

    if (!compatibility.compatible) {
      this.printWarning('Shell compatibility issues detected:');
      for (const issue of compatibility.issues) {
        console.log(chalk.yellow(`  - ${issue}`));
      }
    } else {
      this.addResult('Shell Compatibility', true, 'Shell is fully compatible');
    }
  }

  private async loadEnvironmentFiles(options: PreflightOptions): Promise<void> {
    console.log(chalk.blue(`📁 Loading .env files from workspace: ${this.projectRoot}`));
    const envConfig = getTerraformEnv(this.projectRoot, options.environment, options.provider);
    
    if (Object.keys(envConfig).length > 0) {
      console.log(chalk.green(`✅ Loaded ${Object.keys(envConfig).length} environment variables from .env files`));
      
      // Log some key variables (masked for security)
      const keyVars = ['TF_VAR_cloudflare_api_token', 'TF_VAR_vultr_api_key', 'TF_VAR_oci_private_key_path'];
      for (const varName of keyVars) {
        if (envConfig[varName]) {
          const value = envConfig[varName];
          const maskedValue = value.length > 8 ? `${value.substring(0, 4)}...${value.substring(value.length - 4)}` : '***';
          console.log(chalk.blue(`  ${varName} = ${maskedValue}`));
        }
      }
    } else {
      console.log(chalk.yellow('⚠️  No .env files found for this environment/provider combination'));
    }
  }

  private async checkToolAvailability(provider: Provider): Promise<void> {
    this.printSection('Tool Availability Check');
    this.printStep('Checking required tools...');

    const toolChecker = new ToolChecker();
    
    // Use enhanced tool checking
    const results = await toolChecker.checkProviderTools(provider);

    let allToolsAvailable = true;
    const missingTools: string[] = [];

    for (const result of results) {
      if (result.available) {
        this.addResult(result.name, true, result.version ? `${result.name} found: ${result.version}` : `${result.name} found`);
        
        // Check if tool is configured
        const isConfigured = await toolChecker.isToolConfigured(result.name, provider);
        if (isConfigured) {
          this.addResult(`${result.name} Configuration`, true, 'Tool is configured and working');
        } else {
          this.addResult(`${result.name} Configuration`, false, `Tool is installed but not configured for ${provider}`);
          allToolsAvailable = false;
        }
      } else {
        missingTools.push(result.name);
        this.addResult(result.name, false, `${result.name} not found`);
        allToolsAvailable = false;
      }
    }

    if (!allToolsAvailable) {
      this.addResult('Required Tools', false, `Missing or misconfigured tools: ${missingTools.join(', ')}`);
      this.allChecksPassed = false;
      
      // Show installation instructions
      console.log(chalk.yellow('\nInstallation instructions for missing tools:'));
      for (const tool of missingTools) {
        const instruction = toolChecker.getDetailedInstallationInstructions(tool, provider);
        console.log(chalk.yellow(`  ${tool}: ${instruction}`));
      }
    } else {
      this.addResult('Required Tools', true, 'All required tools are available and configured');
    }
  }

  private async checkProjectStructure(options: PreflightOptions): Promise<void> {
    this.printSection('Project Structure Check');
    this.printStep('Validating workspace structure...');

    const missingFiles: string[] = [];
    const projectName = options.project || inferProjectName();

    // Flat root config: infra.json or infrastructure-config.json
    try {
      const { filePath: configFile } = await findInfrastructureConfig({
        projectRoot: this.projectRoot,
        environment: options.environment,
      });
      this.addResult(`Workspace Config: ${path.basename(configFile)}`, true, 'Found');
    } catch {
      missingFiles.push('infra.json or infrastructure-config.json');
      this.addResult('Workspace Config', false, 'No infra.json or infrastructure-config.json at workspace root');
    }

    // Deployment directory: .boundary/<environment>/<provider>
    const deploymentPath = getDeploymentWorkingDir(options.environment, options.provider);
    if (existsSync(deploymentPath)) {
      this.addResult(`Deployment Directory: .boundary/${options.environment}/${options.provider}`, true, 'Found');
      
      const deploymentFiles = ['main.tf', 'variables.tf', 'versions.tf', 'providers.tf'];
      const missingDeploymentFiles: string[] = [];
      
      for (const file of deploymentFiles) {
        const filePath = join(deploymentPath, file);
        if (existsSync(filePath)) {
          this.addResult(`Deployment File: ${file}`, true, 'Found');
        } else {
          missingDeploymentFiles.push(file);
          const relativePath = join('.boundary', options.environment, options.provider, file);
          missingFiles.push(relativePath);
          this.addResult(`Deployment File: ${file}`, false, 'Not found');
        }
      }
      
      if (missingDeploymentFiles.length > 0) {
        this.printStep(`Creating missing Terraform files: ${missingDeploymentFiles.join(', ')}...`);
        
        try {
          await this.createEssentialTerraformFiles(deploymentPath, { ...options, project: projectName }, missingDeploymentFiles);
          this.addResult('Project Structure', true, 'Missing Terraform files created successfully');
          
          for (const file of missingDeploymentFiles) {
            const relativePath = join('.boundary', options.environment, options.provider, file);
            const index = missingFiles.indexOf(relativePath);
            if (index > -1) {
              missingFiles.splice(index, 1);
            }
          }
        } catch (error) {
          this.addResult('Project Structure', false, `Failed to create missing files: ${error instanceof Error ? error.message : String(error)}`);
          this.allChecksPassed = false;
        }
      }
    } else {
      this.printStep('Creating deployment directory and essential files...');
      
      try {
        await fs.ensureDir(deploymentPath);
        this.addResult(`Deployment Directory: .boundary/${options.environment}/${options.provider}`, true, 'Created');
        
        await this.createEssentialTerraformFiles(deploymentPath, { ...options, project: projectName });
        
        this.addResult('Project Structure', true, 'Deployment directory and files created successfully');
      } catch (error) {
        const relativePath = join('.boundary', options.environment, options.provider);
        missingFiles.push(relativePath);
        this.addResult(`Deployment Directory: .boundary/${options.environment}/${options.provider}`, false, 'Failed to create');
        this.addResult('Project Structure', false, `Failed to create deployment structure: ${error instanceof Error ? error.message : String(error)}`);
        this.allChecksPassed = false;
      }
    }

    if (missingFiles.length > 0) {
      this.addResult('Project Structure', false, `Missing essential files: ${missingFiles.join(', ')}`);
      this.allChecksPassed = false;
    } else {
      this.addResult('Project Structure', true, 'Workspace structure is valid');
    }
  }

  private async createEssentialTerraformFiles(deploymentPath: string, options: PreflightOptions, specificFiles?: string[]): Promise<void> {
    const filesToCreate = specificFiles || ['versions.tf', 'main.tf', 'variables.tf', 'providers.tf'];
    
    for (const file of filesToCreate) {
      await this.createTerraformFile(deploymentPath, options, file);
    }
  }

  private async createTerraformFile(deploymentPath: string, options: PreflightOptions, filename: string): Promise<void> {
    switch (filename) {
      case 'versions.tf':
        await this.createVersionsTf(deploymentPath, options);
        break;
      case 'main.tf':
        await this.createMainTf(deploymentPath, options);
        break;
      case 'variables.tf':
        await this.createVariablesTf(deploymentPath, options);
        break;
      case 'providers.tf':
        await this.createProvidersTf(deploymentPath, options);
        break;
    }
  }

  private async createVersionsTf(deploymentPath: string, options: PreflightOptions): Promise<void> {
    // Prefer bundled versions.tf (package root or dist/)
    const rootVersionsFile = getBundledVersionsTfPath();
    if (rootVersionsFile) {
      const targetVersionsPath = join(deploymentPath, 'versions.tf');
      await fs.copy(rootVersionsFile, targetVersionsPath);
      this.addResult('Deployment File: versions.tf', true, 'Created from package');
    } else {
      // Create a basic versions.tf if package copy doesn't exist
      const basicVersionsContent = `terraform {
  required_version = ">= 1.12.2"
  
  required_providers {
    ${options.provider} = {
      source  = "${this.getProviderSource(options.provider)}"
      version = "${this.getProviderVersion(options.provider)}"
    }
  }
}`;
      writeFileSync(join(deploymentPath, 'versions.tf'), basicVersionsContent);
      this.addResult('Deployment File: versions.tf', true, 'Created basic version');
    }
  }

  private async createMainTf(deploymentPath: string, options: PreflightOptions): Promise<void> {
    const mainTfContent = `# Main Terraform configuration for ${options.project} (${options.environment}) on ${options.provider}
# This file orchestrates the infrastructure deployment

terraform {
  required_version = ">= 1.12.2"
}

# Variables are defined in variables.tf

# Basic infrastructure resources will be defined here
# This is a placeholder configuration for preflight validation

# Outputs
output "deployment_status" {
  description = "Deployment status"
  value       = "Preflight validation completed"
}
`;
    writeFileSync(join(deploymentPath, 'main.tf'), mainTfContent);
    this.addResult('Deployment File: main.tf', true, 'Created');
  }

  private async createVariablesTf(deploymentPath: string, options: PreflightOptions): Promise<void> {
    const variablesTfContent = `# Variables for ${options.project} (${options.environment}) on ${options.provider}

variable "cloud_provider" {
  description = "Cloud provider to use"
  type        = string
  default     = "${options.provider}"
}

variable "environment" {
  description = "Environment name"
  type        = string
  default     = "${options.environment}"
}

variable "project_name" {
  description = "Project name"
  type        = string
  default     = "${options.project}"
}

variable "ubuntu_version" {
  description = "Ubuntu version to use"
  type        = string
  default     = "24.04"
}

variable "vcpus" {
  description = "Number of vCPUs"
  type        = number
  default     = 2
}

variable "ram_gb" {
  description = "Amount of RAM in GB"
  type        = number
  default     = 8
}

variable "disk_gb" {
  description = "Disk size in GB"
  type        = number
  default     = 20
}

variable "external_volume_enabled" {
  description = "Whether to create an external volume"
  type        = bool
  default     = false
}

variable "external_volume_size_gb" {
  description = "External volume size in GB"
  type        = number
  default     = 80
}

variable "mount_directory" {
  description = "Directory to mount the external volume"
  type        = string
  default     = "/mnt/${options.project}_volume"
}

variable "ssh_public_key" {
  description = "SSH public key for instance access"
  type        = string
  default     = ""
}

variable "domains" {
  description = "List of domains to configure"
  type        = list(string)
  default     = []
}

variable "startup_script" {
  description = "Startup script to run on instance"
  type        = string
  default     = ""
}
`;
    writeFileSync(join(deploymentPath, 'variables.tf'), variablesTfContent);
    this.addResult('Deployment File: variables.tf', true, 'Created');
  }

  private async createProvidersTf(deploymentPath: string, options: PreflightOptions): Promise<void> {
    const providersTfContent = `# Provider configuration for ${options.project} (${options.environment}) on ${options.provider}

# Provider versions are defined in versions.tf

# Configure the ${options.provider} provider
provider "${options.provider}" {
  # Provider configuration will be loaded from environment variables
  # or from provider-specific configuration files
}

# Configure DNS provider (Cloudflare)
provider "cloudflare" {
  # Cloudflare configuration will be loaded from environment variables
  # TF_VAR_cloudflare_api_token
}
`;
    writeFileSync(join(deploymentPath, 'providers.tf'), providersTfContent);
    this.addResult('Deployment File: providers.tf', true, 'Created');
  }

  private getProviderSource(provider: Provider): string {
    const sources: Record<Provider, string> = {
      aws: 'hashicorp/aws',
      gcp: 'hashicorp/google',
      azure: 'hashicorp/azurerm',
      oci: 'oracle/oci',
      scaleway: 'scaleway/scaleway',
      vultr: 'vultr/vultr',
      digitalocean: 'digitalocean/digitalocean',
      hetzner: 'hetznercloud/hcloud'
    };
    return sources[provider] || 'hashicorp/aws';
  }

  private getProviderVersion(provider: Provider): string {
    const versions: Record<Provider, string> = {
      aws: '6.3.0',
      gcp: '6.43.0',
      azure: '4.36.0',
      oci: '7.9.0',
      scaleway: '2.38.0',
      vultr: '2.20.0',
      digitalocean: '2.36.0',
      hetzner: '2.0.0'
    };
    return versions[provider] || '6.3.0';
  }

  private async checkCredentials(provider: Provider, environment: EnvironmentType, interactive?: boolean, project?: string): Promise<void> {
    this.printSection('Credentials Check');
    this.printStep('Checking provider credentials...');

    const credentialValidator = new CredentialValidator(this.projectRoot);
    
    // Load environment variables from flat workspace root
    const envConfig = getTerraformEnv(this.projectRoot, environment, provider);
    
    let result: any;
    
    if (interactive && (provider === 'oci' || provider === 'vultr' || provider === 'hetzner')) {
      // Use interactive validation for OCI, Vultr, and Hetzner
      if (provider === 'oci') {
        result = await credentialValidator.validateOCICredentialsInteractive(envConfig, environment);
      } else if (provider === 'vultr') {
        result = await credentialValidator.validateVultrCredentialsInteractive(envConfig, environment);
      } else if (provider === 'hetzner') {
        result = await credentialValidator.validateHetznerCredentialsInteractive(envConfig, environment);
      }
    } else {
      // Use standard validation
      result = await credentialValidator.validateCredentials(provider, environment, project);
    }

    if (result.isValid) {
      this.addResult(`${provider} Credentials`, true, result.message, result.details);
    } else {
      this.addResult(`${provider} Credentials`, false, result.message, result.details);
      this.allChecksPassed = false;
      
      if (interactive) {
        console.log(chalk.yellow('\nInteractive mode is enabled. You can fix credential issues interactively.'));
      }
    }
  }

  private async checkProviderVersions(options: PreflightOptions): Promise<void> {
    this.printSection('Provider Version Validation');
    this.printStep('Checking provider version consistency...');

    const versionsFile = join(getDeploymentWorkingDir(options.environment, options.provider), 'versions.tf');
    if (existsSync(versionsFile)) {
      try {
        const content = readFileSync(versionsFile, 'utf8');
        // Basic validation - check if it contains terraform and provider blocks
        if (content.includes('terraform') && content.includes('required_providers')) {
          this.addResult('Provider Versions', true, 'Provider versions are consistent');
        } else {
          this.addResult('Provider Versions', false, 'Invalid versions.tf file');
          this.allChecksPassed = false;
        }
      } catch (error) {
        this.addResult('Provider Versions', false, 'Failed to read versions.tf');
        this.allChecksPassed = false;
      }
    } else {
      this.addResult('Provider Versions', false, 'versions.tf file not found in deployment directory');
      this.allChecksPassed = false;
    }
  }

  private async checkProviderSpecificValues(options: PreflightOptions): Promise<void> {
    this.printSection('Provider-Specific Value Validation');
    this.printStep('Validating provider-specific values...');

    try {
      const { filePath: configFile, overridePath, config } = await findInfrastructureConfig({
        projectRoot: this.projectRoot,
        environment: options.environment,
      });
      if (config.infrastructure && config.infrastructure.compute) {
        const overrideNote = overridePath ? ` (+ ${path.basename(overridePath)})` : '';
        this.addResult('Infrastructure Config', true, `${path.basename(configFile)}${overrideNote} is valid`);
        try {
          assertObjectStorageForProvider(options.provider, config.infrastructure);
          this.addResult('Object storage', true, 'Object storage settings are compatible with this provider');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.addResult('Object storage', false, msg);
          this.allChecksPassed = false;
        }
        await this.validateProviderSpecificConfig(options.provider, config);
      } else {
        this.addResult('Infrastructure Config', false, 'Invalid infrastructure config structure');
        this.allChecksPassed = false;
      }
    } catch {
      this.addResult('Infrastructure Config', false, 'No infra.json or infrastructure-config.json found at workspace root');
      this.allChecksPassed = false;
    }

    // Enhanced provider validation with API calls
    await this.validateProviderValues(options);
  }

  private async validateProviderSpecificConfig(provider: Provider, config: any): Promise<void> {
    switch (provider) {
      case 'vultr':
        await this.validateVultrConfig(config);
        break;
      case 'aws':
        await this.validateAWSConfig(config);
        break;
      case 'gcp':
        await this.validateGCPConfig(config);
        break;
      case 'azure':
        await this.validateAzureConfig(config);
        break;
      case 'oci':
        await this.validateOCIConfig(config);
        break;
      case 'scaleway':
        await this.validateScalewayConfig(config);
        break;
      case 'digitalocean':
        await this.validateDigitalOceanConfig(config);
        break;
      case 'hetzner':
        await this.validateHetznerConfig(config);
        break;
    }
  }

  private async validateHetznerConfig(config: any): Promise<void> {
    if (config.infrastructure?.compute?.ubuntu_version) {
      const ubuntuVersion = config.infrastructure.compute.ubuntu_version;
      this.addResult('Hetzner Ubuntu Version', true, `Ubuntu version: ${ubuntuVersion}`);
    } else {
      this.addResult('Hetzner Ubuntu Version', false, 'Ubuntu version not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateVultrConfig(config: any): Promise<void> {
    // Check for Ubuntu version in Vultr config
    if (config.infrastructure?.compute?.ubuntu_version) {
      const ubuntuVersion = config.infrastructure.compute.ubuntu_version;
      this.addResult('Vultr Ubuntu Version', true, `Ubuntu version: ${ubuntuVersion}`);
      
      // TODO: Add actual Vultr API validation if API key is available
      // This would check if the Ubuntu version is available in Vultr
    } else {
      this.addResult('Vultr Ubuntu Version', false, 'Ubuntu version not specified in config');
      this.allChecksPassed = false;
    }

    const compute = config.infrastructure?.compute ?? {};
    try {
      const plan = vultrPlanFor(compute.vcpus, compute.ram_gb);
      const exact = plan.vcpus === compute.vcpus && plan.ramGb === compute.ram_gb;
      this.addResult(
        'Vultr Plan',
        true,
        exact ? `Plan: ${plan.id}` : `Plan: ${plan.id} (${plan.vcpus} vCPUs, ${plan.ramGb} GB; no plan matches ${compute.vcpus} vCPUs / ${compute.ram_gb} GB exactly)`
      );
    } catch (error) {
      this.addResult('Vultr Plan', false, error instanceof Error ? error.message : String(error));
      this.allChecksPassed = false;
    }

    // Check for block storage configuration
    if (config.infrastructure?.storage?.external_volume?.enabled) {
      this.addResult('Vultr Block Storage', true, 'Block storage is enabled in configuration');
      const sizeGb = config.infrastructure.storage.external_volume.size_gb;
      try {
        const type = vultrBlockType(config);
        this.addResult('Vultr Block Storage Type', true, `Block storage type: ${vultrBlockTypeLabel(type)}`);
        const sizeProblem = vultrBlockSizeProblem(type, sizeGb);
        this.addResult('Vultr Block Storage Size', sizeProblem === null, sizeProblem ?? `Block storage size: ${sizeGb} GB`);
        if (sizeProblem) this.allChecksPassed = false;
      } catch (error) {
        this.addResult('Vultr Block Storage Type', false, error instanceof Error ? error.message : String(error));
        this.allChecksPassed = false;
      }
    } else {
      this.addResult('Vultr Block Storage', true, 'Block storage is disabled (optional)');
    }
  }

  private async validateAWSConfig(config: any): Promise<void> {
    // Check for AWS-specific configurations
    if (config.infrastructure?.compute?.instance_type) {
      this.addResult('AWS Instance Type', true, `Instance type: ${config.infrastructure.compute.instance_type}`);
    } else {
      this.addResult('AWS Instance Type', false, 'Instance type not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateGCPConfig(config: any): Promise<void> {
    // Check for GCP-specific configurations
    if (config.infrastructure?.compute?.machine_type) {
      this.addResult('GCP Machine Type', true, `Machine type: ${config.infrastructure.compute.machine_type}`);
    } else {
      this.addResult('GCP Machine Type', false, 'Machine type not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateAzureConfig(config: any): Promise<void> {
    // Check for Azure-specific configurations
    if (config.infrastructure?.compute?.vm_size) {
      this.addResult('Azure VM Size', true, `VM size: ${config.infrastructure.compute.vm_size}`);
    } else {
      this.addResult('Azure VM Size', false, 'VM size not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateOCIConfig(config: any): Promise<void> {
    // Check for OCI-specific configurations
    if (config.infrastructure?.compute?.oci_shape) {
      this.addResult('OCI Shape', true, `Shape: ${config.infrastructure.compute.oci_shape}`);
    } else {
      this.addResult('OCI Shape', false, 'Shape not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateScalewayConfig(config: any): Promise<void> {
    // The server type comes from vcpus and ram_gb, as in the generator
    const vcpus = config.infrastructure?.compute?.vcpus;
    const ramGb = config.infrastructure?.compute?.ram_gb;
    if (vcpus && ramGb) {
      this.addResult('Scaleway Server Type', true, `${vcpus} vCPUs, ${ramGb}GB RAM: ${scalewayServerType(vcpus, ramGb)}`);
    } else {
      this.addResult('Scaleway Server Type', false, 'vcpus and ram_gb not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateDigitalOceanConfig(config: any): Promise<void> {
    // Check for DigitalOcean-specific configurations
    // Note: Droplet size is calculated automatically from vcpus and ram_gb
    if (config.infrastructure?.compute?.vcpus && config.infrastructure?.compute?.ram_gb) {
      this.addResult('DigitalOcean Droplet Size', true, `Will use ${config.infrastructure.compute.vcpus} vCPUs, ${config.infrastructure.compute.ram_gb}GB RAM`);
    } else {
      this.addResult('DigitalOcean Droplet Size', false, 'vCPUs and RAM not specified in config');
      this.allChecksPassed = false;
    }
  }

  private async validateProviderValues(options: PreflightOptions): Promise<void> {
    this.printStep('Validating provider values via API...');
    
    try {
      const providerValidator = new ProviderValidator(this.projectRoot);
      const validationConfig = {
        provider: options.provider,
        environment: options.environment,
        ...(options.project && { project: options.project }),
        refreshCache: false,
        ...(options.verbose && { verbose: options.verbose })
      };

      const result = await providerValidator.validateProviderValues(validationConfig);
      
      if (result.isValid) {
        this.addResult('Provider API Validation', true, result.message);
        if (result.warnings && result.warnings.length > 0) {
          result.warnings.forEach(warning => {
            this.printWarning(`  ${warning}`);
          });
        }
      } else {
        this.addResult('Provider API Validation', false, result.message, result.details);
        this.allChecksPassed = false;
      }
    } catch (error) {
      this.addResult('Provider API Validation', false, 'Provider validation failed', error instanceof Error ? error.message : String(error));
      this.allChecksPassed = false;
    }
  }

  private async checkTerraformConfiguration(options: PreflightOptions): Promise<void> {
    this.printSection('Terraform Configuration Validation');
    this.printStep('Validating Terraform configuration...');

    const deploymentDir = getDeploymentWorkingDir(options.environment, options.provider);
    
    if (!existsSync(deploymentDir)) {
      this.addResult('Deployment Directory', false, `Deployment directory not found: ${deploymentDir}`);
      this.allChecksPassed = false;
      return;
    }

    try {
      // Change to deployment directory
      const originalCwd = process.cwd();
      process.chdir(deploymentDir);

      // Run terraform init (without backend)
      try {
        execSync('terraform init -backend=false', { stdio: 'pipe' });
        this.addResult('Terraform Init', true, 'Terraform initialized successfully');
      } catch (error) {
        this.addResult('Terraform Init', false, 'Failed to initialize Terraform');
        this.allChecksPassed = false;
        process.chdir(originalCwd);
        return;
      }

      // Run terraform validate
      try {
        execSync('terraform validate', { stdio: 'pipe' });
        this.addResult('Terraform Validate', true, 'Terraform configuration is valid');
      } catch (error) {
        this.addResult('Terraform Validate', false, 'Terraform configuration validation failed');
        this.allChecksPassed = false;
      }

      // Return to original directory
      process.chdir(originalCwd);
    } catch (error) {
      this.addResult('Terraform Configuration', false, 'Failed to validate Terraform configuration');
      this.allChecksPassed = false;
    }
  }

  private async checkUserDataScript(options: PreflightOptions): Promise<void> {
    this.printSection('User Data Script Validation');
    this.printStep('Validating user data script...');

    const projectName = options.project || inferProjectName();

    try {
      const { config } = await findInfrastructureConfig({
        projectRoot: this.projectRoot,
        environment: options.environment,
      });

      let startupScript = config?.infrastructure?.initialization?.startup_script || undefined;
      
      // If startup_script is a filename (like "user_data"), resolve via workspace root
      if (startupScript && !startupScript.startsWith('#!/bin/bash') && !startupScript.includes('\n')) {
        const resolved = await resolveUserDataTemplate(this.projectRoot, startupScript);
        if (resolved) {
          startupScript = readFileSync(resolved, 'utf-8');
        } else {
          this.addResult('User Data Script', true, 'No user data script found (using default)');
          return;
        }
      }
      
      // If still not set, look for user_data.tftpl at workspace root
      if (!startupScript) {
        const resolved = await resolveUserDataTemplate(this.projectRoot);
        if (resolved) {
          startupScript = readFileSync(resolved, 'utf-8');
        } else {
          this.addResult('User Data Script', true, 'No user data script found (using default)');
          return;
        }
      }

      if (!startupScript || startupScript.trim() === '') {
        this.addResult('User Data Script', true, 'Empty user data script (using default)');
        return;
      }

      // Substitute variables (validates the actual script that will run)
      const { script: substitutedScript, envVars } = await substituteUserDataVariables(
        applyScriptTemplates(startupScript, {
          project: projectName,
          environment: options.environment,
          vars: config?.vars,
        }),
        projectName,
        options.environment,
        options.provider,
        this.projectRoot
      );

      let scriptForValidation = substitutedScript;
      const files = config?.infrastructure?.initialization?.files;
      if (files && Array.isArray(files) && files.length > 0) {
        const userDataSpec = extractUserDataSpecFromConfig(config);
        const githubClonePath = userDataSpec
          ? resolveGithubCloneAppDir(userDataSpec.options)
          : undefined;

        let delivery: FilesDelivery = 'ssh';
        try {
          delivery = resolveFilesDelivery(config);
        } catch (err) {
          this.addResult('User Data Local Files', false, err instanceof Error ? err.message : String(err));
          this.allChecksPassed = false;
        }
        const fileValidation = await validateUserDataFiles({
          files,
          workspaceRoot: this.projectRoot,
          envVars,
          githubClonePath,
          provider: options.provider,
          embedded: delivery === 'user_data',
        });
        for (const warning of fileValidation.warnings) {
          this.printWarning(warning);
        }
        if (fileValidation.errors.length > 0) {
          this.addResult(
            'User Data Local Files',
            false,
            `initialization.files has ${fileValidation.errors.length} error(s)`
          );
          this.allChecksPassed = false;
          fileValidation.errors.forEach((err) => {
            console.log(chalk.red(`    - ${err}`));
          });
        } else {
          try {
            const filesResult = await applyInitializationFiles({
              script: substitutedScript,
              config,
              files,
              workspaceRoot: this.projectRoot,
              envVars,
              githubClonePath,
              provider: options.provider,
              environment: options.environment,
            });
            scriptForValidation = filesResult.script;
            this.addResult(
              'User Data Local Files',
              true,
              filesResult.delivery === 'ssh'
                ? `${filesResult.fileCount} file(s) (${filesResult.totalBytes} bytes) delivered over SSH at first boot`
                : `Embedded ${filesResult.fileCount} file(s) (${filesResult.totalBytes} bytes) for validation`
            );
            for (const warning of filesResult.warnings) {
              this.printWarning(warning);
            }
          } catch (fileErr) {
            this.addResult(
              'User Data Local Files',
              false,
              'Failed to prepare initialization.files',
              fileErr instanceof Error ? fileErr.message : String(fileErr)
            );
            this.allChecksPassed = false;
          }
        }
      }

      for (const finding of findSecretsInUserData(scriptForValidation, envVars)) {
        this.printWarning(formatUserDataSecretWarning(finding));
      }

      // Validate bash and sh syntax (cloud-init may run with sh/dash)
      const validationResult = await this.validateBashScript(scriptForValidation);
      
      if (validationResult.isValid) {
        this.addResult('User Data Script', true, 'User data script is valid (bash and sh/dash compatible)');
        if (validationResult.warnings.length > 0) {
          this.printWarning('Script warnings detected:');
          validationResult.warnings.forEach(warning => {
            console.log(chalk.yellow(`  - ${warning}`));
          });
        }
      } else {
        this.addResult('User Data Script', false, `User data script has ${validationResult.errors.length} error(s)`);
        this.allChecksPassed = false;
        console.log(chalk.red(`\n  Errors (${validationResult.errors.length}):`));
        validationResult.errors.forEach((err) => {
          console.log(chalk.red(`    - ${err}`));
        });
        if (validationResult.warnings.length > 0) {
          console.log(chalk.yellow(`\n  Warnings (${validationResult.warnings.length}):`));
          validationResult.warnings.forEach((warn) => {
            console.log(chalk.yellow(`    - ${warn}`));
          });
        }
      }

    } catch (error) {
      this.addResult('User Data Script', false, 'Failed to validate user data script', error instanceof Error ? error.message : String(error));
      this.allChecksPassed = false;
    }
  }

  private parseSyntaxErrors(msg: string): string[] {
    const lines = msg.split('\n').filter((l) => l.includes('syntax') || l.includes('unexpected'));
    return lines.length > 0 ? lines.map((l) => l.trim()) : [msg.trim().slice(0, 200)];
  }

  private async validateBashScript(script: string): Promise<{ isValid: boolean; errors: string[]; warnings: string[] }> {
    const errors: string[] = [];
    const warnings: string[] = [];
    const lines = script.split('\n');

    let tempDir: string | null = null;

    try {
      // Create a temporary file with the script
      const os = await import('os');
      const fs = await import('fs/promises');
      const pathModule = await import('path');
      tempDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), 'bash-validation-'));
      const tempFile = pathModule.join(tempDir, 'script.sh');

      await fs.writeFile(tempFile, script);
      await fs.chmod(tempFile, 0o755);

      const { execSync } = await import('child_process');

      // Run bash -n: capture all errors, don't stop
      try {
        execSync(`bash -n "${tempFile}"`, { stdio: 'pipe' });
      } catch (bashError) {
        const msg = bashError instanceof Error ? bashError.message : String(bashError);
        for (const line of this.parseSyntaxErrors(msg)) {
          errors.push(`bash: ${line}`);
        }
      }

      // Run sh -n: capture all errors, don't stop
      try {
        execSync(`sh -n "${tempFile}"`, { stdio: 'pipe' });
      } catch (shError) {
        const msg = shError instanceof Error ? shError.message : String(shError);
        for (const line of this.parseSyntaxErrors(msg)) {
          errors.push(`sh/dash: ${line}`);
        }
      }

      // Static checks: always run regardless of bash/sh failures
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const trimmed = line.trim();
        const lineNumber = i + 1;

        // Skip comments and empty lines for most checks
        if (trimmed.startsWith('#')) continue;

        // Unquoted variables
        if (trimmed.includes('$') && !trimmed.includes('"$') && !trimmed.includes("'$")) {
          const varMatch = trimmed.match(/\$[A-Za-z_][A-Za-z0-9_]*/g);
          if (varMatch) {
            warnings.push(`Line ${lineNumber}: Unquoted variable(s): ${varMatch.join(', ')}`);
          }
        }

        // Backticks - command injection risk
        if (trimmed.includes('`')) {
          warnings.push(`Line ${lineNumber}: Backticks detected - potential command injection risk`);
        }

        // sudo without NOPASSWD
        if (trimmed.includes('sudo ') && !trimmed.includes('NOPASSWD')) {
          warnings.push(`Line ${lineNumber}: sudo command may require password input`);
        }

        // Bashisms that fail in sh/dash
        if (/\b\[\[/.test(trimmed)) {
          warnings.push(`Line ${lineNumber}: [[ is bash-specific; use [ or case for POSIX/sh compatibility`);
        }
        if (/\s=~/.test(trimmed)) {
          warnings.push(`Line ${lineNumber}: =~ is bash-specific; use case or grep for POSIX/sh compatibility`);
        }
        if (/<\(/.test(trimmed)) {
          warnings.push(`Line ${lineNumber}: Process substitution <(...) is bash-specific; use pipe or heredoc for sh`);
        }
        // Parentheses in double-quoted echo can break dash (literal ( not $(command))
        if (/echo\s+"/.test(trimmed) && /(?<!\$)\([^)]*\)/.test(trimmed)) {
          warnings.push(`Line ${lineNumber}: Parentheses in double-quoted echo may fail in sh/dash; use single quotes for literal text`);
        }
      }

      return { isValid: errors.length === 0, errors, warnings };
    } catch (error) {
      if (errors.length === 0) {
        errors.push(error instanceof Error ? error.message : 'Unknown validation error');
      }
      return { isValid: false, errors, warnings };
    } finally {
      if (tempDir) {
        try {
          const fsCleanup = await import('fs/promises');
          await fsCleanup.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  private async checkPotentialIssues(): Promise<void> {
    this.printSection('Potential Issues Check');
    this.printStep('Checking for common issues...');

    const issues: string[] = [];

    // Check for hardcoded credentials in Terraform files
    const hardcodedFiles = await this.findHardcodedCredentials();
    if (hardcodedFiles.length > 0) {
      issues.push(`Potential hardcoded credentials found in: ${hardcodedFiles.join(', ')}`);
    }

    // Check for uncommitted changes
    if (await this.hasUncommittedChanges()) {
      issues.push('Uncommitted changes detected');
    }

    if (issues.length > 0) {
      this.printWarning('Potential issues found:');
      for (const issue of issues) {
        console.log(chalk.yellow(`  - ${issue}`));
      }
      this.addResult('Potential Issues', false, `${issues.length} potential issues found`);
    } else {
      this.addResult('Potential Issues', true, 'No potential issues detected');
    }
  }

  private async findHardcodedCredentials(): Promise<string[]> {
    const hardcodedFiles: string[] = [];
    const patterns = ['AKIA', 'sk_', 'AIza', 'ya29.'];
    
    // This is a simplified check - in a real implementation, you'd want to scan all .tf files
    // For now, we'll check the modules directory for any hardcoded credentials
    const modulesDir = join(this.projectRoot, 'modules');
    
    if (existsSync(modulesDir)) {
      // Recursively find all .tf files in modules directory
      const findTfFiles = (dir: string): string[] => {
        const files: string[] = [];
        try {
          const items = require('fs').readdirSync(dir);
          for (const item of items) {
            const fullPath = join(dir, item);
            const stat = require('fs').statSync(fullPath);
            if (stat.isDirectory()) {
              files.push(...findTfFiles(fullPath));
            } else if (item.endsWith('.tf')) {
              files.push(fullPath);
            }
          }
        } catch {
          // Ignore read errors
        }
        return files;
      };

      const tfFiles = findTfFiles(modulesDir);
      
      for (const file of tfFiles) {
        try {
          const content = readFileSync(file, 'utf8');
          for (const pattern of patterns) {
            if (content.includes(pattern)) {
              hardcodedFiles.push(file);
              break;
            }
          }
        } catch {
          // Ignore read errors
        }
      }
    }

    return hardcodedFiles;
  }

  private async hasUncommittedChanges(): Promise<boolean> {
    try {
      execSync('git diff-index --quiet HEAD --', { stdio: 'pipe' });
      return false;
    } catch (error) {
      // 1 means differences; anything else means no repository, no commits, or no git.
      return (error as { status?: number | null }).status === 1;
    }
  }

  private printSection(title: string): void {
    console.log('');
    console.log(chalk.magenta(`=== ${title} ===`));
    console.log('');
  }

  private printStep(message: string): void {
    console.log(chalk.blue(`🔍 ${message}`));
  }

  private printWarning(message: string): void {
    console.log(chalk.yellow(`⚠️  ${message}`));
  }

  private addResult(name: string, passed: boolean, message: string, details?: string): void {
    const result: CheckResult = {
      name,
      passed,
      message,
      ...(details && { details })
    };
    
    this.results.push(result);
    
    if (passed) {
      console.log(chalk.green(`✅ ${message}`));
    } else {
      console.log(chalk.red(`❌ ${message}`));
      if (details) {
        console.log(chalk.red(`   Details: ${details}`));
      }
    }
  }

  private printResults(): void {
    const passed = this.results.filter(r => r.passed).length;
    const total = this.results.length;
    
    console.log(chalk.blue(`\nResults: ${passed}/${total} checks passed`));
    
    if (this.results.some(r => !r.passed)) {
      console.log(chalk.red('\nFailed checks:'));
      this.results.filter(r => !r.passed).forEach(result => {
        console.log(chalk.red(`  - ${result.name}: ${result.message}`));
      });
    }
  }

  private async checkTemplateVariables(options: PreflightOptions): Promise<void> {
    this.printSection('Template Variable Validation');
    
    const projectName = options.project || inferProjectName();

    try {
      const templateValidator = new TemplateValidator(this.projectRoot);
      const result = await templateValidator.validateUserDataTemplate(
        projectName,
        options.environment,
        options.provider
      );

      if (result.isValid) {
        this.addResult('Template Variables', true, `All ${result.variables.length} template variables are available`);
        
        if (result.warnings.length > 0) {
          this.printWarning('Template variable warnings detected:');
          result.warnings.forEach(warning => {
            console.log(chalk.yellow(`  - ${warning}`));
          });
        }
      } else {
        this.addResult('Template Variables', false, `Missing ${result.missing.length} template variable(s)`, result.errors.join(', '));
        this.allChecksPassed = false;
      }

      // Print detailed results if verbose or if there are issues
      if (options.verbose || !result.isValid || result.warnings.length > 0) {
        templateValidator.printValidationResults(result, projectName, options.environment);
      }

    } catch (error) {
      this.addResult('Template Variables', false, 'Failed to validate template variables', error instanceof Error ? error.message : String(error));
      this.allChecksPassed = false;
    }
  }
} 