import { execSync } from 'child_process';
import chalk from 'chalk';
import type { Provider } from '../types/index';
import fs from 'fs-extra';
import path from 'path';
import { db } from '../db/connection';
import { deployments } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import {
  getBoundaryDir,
  getDeploymentWorkingDir,
  getInfrastructureWorkspaceRoot,
  inferProjectName
} from './paths';
import { isObjectStorageBucketInState, supportsObjectStorage } from './object-storage-capabilities';
import { findInfrastructureConfig } from './config-loader';

/** Non-deployment directories under `.boundary/` that discovery should skip. */
const BOUNDARY_SKIP_DIRS = new Set(['logs']);

export interface ToolCheckResult {
  name: string;
  available: boolean;
  version?: string;
  error?: string;
}

export interface FilesystemDeployment {
  project: string;
  environment: string;
  provider: string;
  status: string;
  hasTerraformState: boolean;
  hasConfigFiles: boolean;
  deploymentPath: string;
}

export interface DeploymentInfo {
  project: string;
  environment: string;
  provider: string;
  status: string;
  ipAddress?: string;
  region?: string;
  lastUpdated?: string;
  source: 'database' | 'filesystem' | 'both' | 'none';
  hasTerraformState: boolean;
  hasConfigFiles: boolean;
  /** Set when reconciling infra.json object_storage vs Terraform state */
  deploymentPath?: string;
  objectStorage?: {
    desired: boolean;
    status: 'not_requested' | 'pending' | 'provisioned' | 'unsupported';
  };
}

export interface StatusOptions {
  project?: string;
  provider?: string;
  environment?: string;
  conflictsOnly?: boolean;
  detailed?: boolean;
  all?: boolean;
}

export class ToolChecker {
  /**
   * Check if a tool is available and get its version
   */
  async checkTool(toolName: string, versionCommand: string): Promise<ToolCheckResult> {
    try {
      const output = execSync(versionCommand, { 
        stdio: 'pipe',
        encoding: 'utf8'
      });
      
      const version = output.trim().split('\n')[0]; // Get first line for version
      return {
        name: toolName,
        available: true,
        ...(version && { version })
      };
    } catch (error) {
      return {
        name: toolName,
        available: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Check all required tools for a provider
   */
  async checkRequiredTools(provider: Provider): Promise<ToolCheckResult[]> {
    const results: ToolCheckResult[] = [];

    // Check common tools
    results.push(await this.checkTool('terraform', 'terraform version'));

    // Check provider-specific tools
    switch (provider) {
      case 'aws':
        results.push(await this.checkTool('aws-cli', 'aws --version'));
        break;
      case 'gcp':
        results.push(await this.checkTool('gcloud', 'gcloud --version'));
        break;
      case 'azure':
        results.push(await this.checkTool('azure-cli', 'az version'));
        break;
      case 'oci':
        results.push(await this.checkTool('oci-cli', 'oci --version'));
        break;
      case 'scaleway':
        // Scaleway checks go through the REST API, not the scw CLI
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
      case 'vultr':
        // Vultr doesn't have a CLI tool, but we can check for curl for API calls
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
      case 'hetzner':
        // Hetzner uses API only, check for curl for validation
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
    }

    return results;
  }

  /**
   * Enhanced tool checking with detailed validation
   */
  async checkToolWithValidation(toolName: string, versionCommand: string, validationCommand?: string): Promise<ToolCheckResult> {
    const basicCheck = await this.checkTool(toolName, versionCommand);
    
    if (!basicCheck.available) {
      return basicCheck;
    }

    // Additional validation if provided
    if (validationCommand) {
      try {
        execSync(validationCommand, { stdio: 'pipe' });
        return {
          ...basicCheck,
          available: true
        };
      } catch (error) {
        return {
          name: toolName,
          available: false,
          error: `Tool found but validation failed: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    }

    return basicCheck;
  }

  /**
   * Check provider-specific tool availability with validation
   */
  async checkProviderTools(provider: Provider): Promise<ToolCheckResult[]> {
    const results: ToolCheckResult[] = [];

    // Common tools
    results.push(await this.checkTool('terraform', 'terraform version'));

    // Provider-specific tools with validation
    switch (provider) {
      case 'aws':
        results.push(await this.checkToolWithValidation('aws-cli', 'aws --version', 'aws sts get-caller-identity --output text --query AccountId'));
        break;
      case 'gcp':
        results.push(await this.checkToolWithValidation('gcloud', 'gcloud --version', 'gcloud auth list --filter=status:ACTIVE --format="value(account)"'));
        break;
      case 'azure':
        results.push(await this.checkToolWithValidation('azure-cli', 'az version', 'az account show'));
        break;
      case 'oci':
        // OCI uses environment variables for authentication, no CLI validation needed
        break;
      case 'scaleway':
        // Scaleway uses the REST API, check for curl
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
      case 'vultr':
        // Vultr uses API calls, so we just check for curl
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
      case 'hetzner':
        // Hetzner uses API only, check for curl
        results.push(await this.checkTool('curl', 'curl --version'));
        break;
    }

    return results;
  }

  /**
   * Get missing tools for a provider
   */
  async getMissingTools(provider: Provider): Promise<string[]> {
    const results = await this.checkRequiredTools(provider);
    return results
      .filter(result => !result.available)
      .map(result => result.name);
  }

  /**
   * Check if all required tools are available for a provider
   */
  async allToolsAvailable(provider: Provider): Promise<boolean> {
    const missingTools = await this.getMissingTools(provider);
    return missingTools.length === 0;
  }

  /**
   * Enhanced installation instructions for missing tools
   */
  getInstallationInstructions(provider: Provider): Record<string, string> {
    const instructions: Record<string, string> = {
      terraform: 'Visit https://www.terraform.io/downloads.html or run: brew install terraform (macOS) / curl -fsSL https://apt.releases.hashicorp.com/gpg | sudo apt-key add - && sudo apt-add-repository "deb [arch=amd64] https://apt.releases.hashicorp.com $(lsb_release -cs) main" && sudo apt-get update && sudo apt-get install terraform (Ubuntu)',

      'aws-cli': 'Run: curl "https://awscli.amazonaws.com/install.sh" -o "awscliv2.sh" && chmod +x awscliv2.sh && ./awscliv2.sh or visit https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
      gcloud: 'Visit https://cloud.google.com/sdk/docs/install or run: curl https://sdk.cloud.google.com | bash && exec -l $SHELL',
      'azure-cli': 'Run: curl -sL https://aka.ms/InstallAzureCLIDeb | bash (Ubuntu) or visit https://docs.microsoft.com/en-us/cli/azure/install-azure-cli',
      'oci-cli': 'Run: bash -c "$(curl -L https://raw.githubusercontent.com/oracle/oci-cli/master/scripts/install/install.sh)" or visit https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm',
      curl: 'Usually pre-installed on most systems. For installation: https://curl.se/download.html or run: brew install curl (macOS) / sudo apt-get install curl (Ubuntu)'
    };

    return instructions;
  }

  /**
   * Get detailed installation instructions for a specific tool
   */
  getDetailedInstallationInstructions(toolName: string, provider: Provider): string {
    const instructions = this.getInstallationInstructions(provider);
    const instruction = instructions[toolName];
    
    if (!instruction) {
      return `Installation instructions for ${toolName} not available. Please check the official documentation.`;
    }

    return instruction;
  }

  /**
   * Check if a tool is properly configured for a provider
   */
  async isToolConfigured(toolName: string, provider: Provider): Promise<boolean> {
    try {
      switch (toolName) {
        case 'terraform':
        case 'curl':
          // Common tools don't need provider-specific configuration
          return true;
        case 'aws-cli':
          if (provider === 'aws') {
            execSync('aws sts get-caller-identity', { stdio: 'pipe' });
            return true;
          }
          break;
        case 'gcloud':
          if (provider === 'gcp') {
            execSync('gcloud auth list --filter=status:ACTIVE --format="value(account)"', { stdio: 'pipe' });
            return true;
          }
          break;
        case 'azure-cli':
          if (provider === 'azure') {
            execSync('az account show', { stdio: 'pipe' });
            return true;
          }
          break;
        case 'oci-cli':
          // OCI uses environment variables for authentication, no CLI validation needed
          return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Print comprehensive tool status for a provider
   */
  async printToolStatus(provider: Provider): Promise<void> {
    console.log(chalk.blue(`\n🔧 Checking tools for ${provider}...`));
    
    const results = await this.checkProviderTools(provider);
    const missingTools: string[] = [];
    
    for (const result of results) {
      if (result.available) {
        console.log(chalk.green(`✅ ${result.name}: ${result.version || 'Available'}`));
        
        // Check if tool is configured
        const isConfigured = await this.isToolConfigured(result.name, provider);
        if (isConfigured) {
          console.log(chalk.green(`   └─ Configured and working`));
        } else {
          console.log(chalk.yellow(`   └─ Installed but not configured for ${provider}`));
        }
      } else {
        console.log(chalk.red(`❌ ${result.name}: Not found`));
        missingTools.push(result.name);
      }
    }
    
    if (missingTools.length > 0) {
      console.log(chalk.yellow(`\n⚠️  Missing tools: ${missingTools.join(', ')}`));
      console.log(chalk.blue('\nInstallation instructions:'));
      
      for (const tool of missingTools) {
        const instruction = this.getDetailedInstallationInstructions(tool, provider);
        console.log(chalk.blue(`  ${tool}: ${instruction}`));
      }
    } else {
      console.log(chalk.green(`\n✅ All required tools are available for ${provider}`));
    }
  }
}

/**
 * Extract IP address from Terraform state file
 */
export async function extractIpAddressFromState(deploymentPath: string): Promise<string | null> {
  try {
    const stateFile = path.join(deploymentPath, 'terraform.tfstate');
    if (!await fs.pathExists(stateFile)) {
      return null;
    }
    
    const stateContent = await fs.readFile(stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    
    // Check if we have outputs that contain IP address
    if (state.outputs && state.outputs.public_ip) {
      return state.outputs.public_ip.value;
    }
    
    // Fallback: try to extract from resources
    if (state.resources) {
      for (const resource of state.resources) {
        if (resource.instances && resource.instances.length > 0) {
          const instance = resource.instances[0];
          if (instance.attributes && instance.attributes.public_ip) {
            return instance.attributes.public_ip;
          }
        }
      }
    }
    
    return null;
  } catch (error) {
    // Silently fail and return null
    return null;
  }
}

/**
 * Extract region from Terraform state file
 */
export async function extractRegionFromState(deploymentPath: string): Promise<string | null> {
  try {
    const stateFile = path.join(deploymentPath, 'terraform.tfstate');
    if (!await fs.pathExists(stateFile)) {
      return null;
    }
    
    const stateContent = await fs.readFile(stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    
    // Check if we have outputs that contain region
    if (state.outputs && state.outputs.region) {
      return state.outputs.region.value;
    }
    
    // Fallback: try to extract from resources
    if (state.resources) {
      for (const resource of state.resources) {
        if (resource.instances && resource.instances.length > 0) {
          const instance = resource.instances[0];
          if (instance.attributes && instance.attributes.region) {
            return instance.attributes.region;
          }
        }
      }
    }
    
    return null;
  } catch (error) {
    // Silently fail and return null
    return null;
  }
}

/**
 * Discover deployments under `.boundary/<environment>/<provider>/`.
 * `boundaryDir` is typically from getBoundaryDir(); project name comes from filter or inferProjectName().
 */
export async function discoverFilesystemDeployments(
  boundaryDir: string,
  filter?: { project?: string; environment?: string; provider?: string }
): Promise<FilesystemDeployment[]> {
  const fsDeployments: FilesystemDeployment[] = [];
  const projectName = filter?.project ?? inferProjectName();

  if (!await fs.pathExists(boundaryDir)) {
    return fsDeployments;
  }

  try {
    const envDirs = await fs.readdir(boundaryDir);

    for (const envDir of envDirs) {
      // Hidden directories are never environments (e.g. a stray .boundary/.boundary/).
      if (BOUNDARY_SKIP_DIRS.has(envDir) || envDir.startsWith('.')) {
        continue;
      }
      if (filter?.environment && envDir !== filter.environment) {
        continue;
      }

      const envPath = path.join(boundaryDir, envDir);
      const envStats = await fs.stat(envPath);
      if (!envStats.isDirectory()) {
        continue;
      }

      const providerDirs = await fs.readdir(envPath);

      for (const providerDir of providerDirs) {
        if (filter?.provider && providerDir !== filter.provider) {
          continue;
        }

        const providerPath = path.join(envPath, providerDir);
        const providerStats = await fs.stat(providerPath);
        if (!providerStats.isDirectory()) {
          continue;
        }

        const hasConfigFilesResult = await hasConfigFiles(providerPath);
        const hasTerraformStateResult = await hasTerraformState(providerPath);
        const hasPlanFileResult = await hasPlanFile(providerPath);
        const hasStateFileResult = await hasStateFile(providerPath);
        const hasRunningInfrastructureResult = await hasRunningInfrastructure(providerPath);

        // Skip empty env child dirs that are not deployments
        if (!hasConfigFilesResult && !hasTerraformStateResult && !hasPlanFileResult && !hasStateFileResult) {
          continue;
        }

        let status = 'configured';
        if (hasRunningInfrastructureResult && hasConfigFilesResult) {
          status = 'deployed';
        } else if (hasStateFileResult && hasConfigFilesResult) {
          status = 'configured';
        } else if (hasPlanFileResult) {
          status = 'planned';
        } else if (hasTerraformStateResult) {
          status = 'initialized';
        }

        fsDeployments.push({
          project: projectName,
          environment: envDir,
          provider: providerDir,
          status,
          hasTerraformState: hasTerraformStateResult,
          hasConfigFiles: hasConfigFilesResult,
          deploymentPath: providerPath
        });
      }
    }
  } catch {
    // Optionally log error
  }

  return fsDeployments;
}

export async function hasConfigFiles(deploymentPath: string): Promise<boolean> {
  try {
    const requiredFiles = ['main.tf', 'variables.tf', 'providers.tf'];
    for (const file of requiredFiles) {
      if (!await fs.pathExists(path.join(deploymentPath, file))) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function hasTerraformState(deploymentPath: string): Promise<boolean> {
  try {
    const terraformDir = path.join(deploymentPath, '.terraform');
    if (!await fs.pathExists(terraformDir)) {
      return false;
    }
    const terraformContents = await fs.readdir(terraformDir);
    return terraformContents.length > 0;
  } catch {
    return false;
  }
}

export async function hasPlanFile(deploymentPath: string): Promise<boolean> {
  try {
    const files = await fs.readdir(deploymentPath);
    return files.some(file => file.includes('.tfplan'));
  } catch {
    return false;
  }
}

export async function hasStateFile(deploymentPath: string): Promise<boolean> {
  try {
    const files = await fs.readdir(deploymentPath);
    // Only consider actual terraform.tfstate files, not backup files
    return files.some(file => file === 'terraform.tfstate');
  } catch {
    return false;
  }
} 

/**
 * True if terraform state contains the managed object storage bucket resource.
 */
export async function getObjectStorageProvisioned(deploymentPath: string): Promise<boolean> {
  try {
    const stateFile = path.join(deploymentPath, 'terraform.tfstate');
    if (!(await fs.pathExists(stateFile))) {
      return false;
    }
    const stateContent = await fs.readFile(stateFile, 'utf-8');
    const state = JSON.parse(stateContent) as { resources?: Array<{ type: string; name: string; mode?: string }> };
    return isObjectStorageBucketInState(state);
  } catch {
    return false;
  }
}

export async function hasRunningInfrastructure(deploymentPath: string): Promise<boolean> {
  try {
    // Check if terraform.tfstate exists and has outputs
    const stateFile = path.join(deploymentPath, 'terraform.tfstate');
    if (!await fs.pathExists(stateFile)) {
      return false;
    }
    
    const stateContent = await fs.readFile(stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    
    // Check if we have outputs that indicate running infrastructure
    if (state.outputs && Object.keys(state.outputs).length > 0) {
      // Check for common output keys that indicate successful deployment
      const outputKeys = Object.keys(state.outputs);
      const hasInfrastructureOutputs = outputKeys.some(key => 
        key.includes('public_ip') || 
        key.includes('instance_id') || 
        key.includes('infrastructure_summary')
      );
      return hasInfrastructureOutputs;
    }
    
    return false;
  } catch {
    return false;
  }
}

/**
 * Get active deployments for a given project/environment/provider by merging DB and filesystem sources.
 * Returns a deduplicated list of deployments with status 'deploying', 'deployed', or 'pending'.
 */
export async function getActiveDeploymentsForEnv({
  project,
  environment,
  provider
}: {
  project: string;
  environment: string;
  provider?: string;
}): Promise<FilesystemDeployment[]> {
  // 1. Get DB deployments
  const dbConditions = [eq(deployments.projectId, project), eq(deployments.environmentId, environment)];
  if (provider) dbConditions.push(eq(deployments.provider, provider));
  const dbDeployments = await db.select().from(deployments).where(and(...dbConditions));

  // 2. Get filesystem deployments under .boundary/<env>/<provider>
  const boundaryDir = getBoundaryDir();
  const fsFilter: { project?: string; environment?: string; provider?: string } = { project, environment };
  if (provider) fsFilter.provider = provider;
  const fsDeployments = await discoverFilesystemDeployments(boundaryDir, fsFilter);

  // 3. Merge and deduplicate by project/environment/provider
  const merged: { [key: string]: FilesystemDeployment } = {};
  for (const d of fsDeployments) {
    const key = `${d.project}::${d.environment}::${d.provider}`;
    merged[key] = d;
  }
  for (const d of dbDeployments) {
    const key = `${d.projectId ?? ''}::${d.environmentId ?? ''}::${d.provider}`;
    if (!merged[key]) {
      merged[key] = {
        project: d.projectId ?? '',
        environment: d.environmentId ?? '',
        provider: d.provider,
        status: d.status,
        hasTerraformState: false,
        hasConfigFiles: false,
        deploymentPath: ''
      };
    }
  }

  // 4. Filter for active statuses
  const activeStatuses = ['deploying', 'deployed', 'pending'];
  return Object.values(merged).filter(d => activeStatuses.includes(d.status));
}

/**
 * Compare infra.json object_storage intent with Terraform state under each deployment directory.
 */
export async function enrichDeploymentsWithObjectStorage(
  projectRoot: string,
  deployments: DeploymentInfo[]
): Promise<void> {
  for (const d of deployments) {
    if (!d.deploymentPath) {
      const guessed = path.join(projectRoot, '.boundary', d.environment, d.provider);
      if (await fs.pathExists(guessed)) {
        d.deploymentPath = guessed;
      } else {
        const fromHelper = getDeploymentWorkingDir(d.environment, d.provider);
        if (await fs.pathExists(fromHelper)) {
          d.deploymentPath = fromHelper;
        }
      }
    }
    if (!d.deploymentPath) {
      continue;
    }
    let desired = false;
    try {
      const { config } = await findInfrastructureConfig({
        projectRoot: projectRoot || getInfrastructureWorkspaceRoot(),
        environment: d.environment,
      });
      desired = config?.infrastructure?.storage?.object_storage?.enabled === true;
    } catch {
      d.objectStorage = { desired: false, status: 'not_requested' };
      continue;
    }

    if (!desired) {
      d.objectStorage = { desired: false, status: 'not_requested' };
      continue;
    }

    const prov = d.provider as Provider;
    if (!supportsObjectStorage(prov)) {
      d.objectStorage = { desired: true, status: 'unsupported' };
      continue;
    }

    const provisioned = await getObjectStorageProvisioned(d.deploymentPath);
    d.objectStorage = {
      desired: true,
      status: provisioned ? 'provisioned' : 'pending'
    };
  }
}

/**
 * Merge DB and filesystem deployments into a deduplicated list, with filtering and 'Not Deployed' logic.
 */
export function mergeDeploymentInfo(
  allProjects: any[],
  dbDeployments: any[],
  fsDeployments: DeploymentInfo[],
  options: StatusOptions
): DeploymentInfo[] {
  const merged: DeploymentInfo[] = [];
  const deploymentMap = new Map<string, DeploymentInfo>();

  // Add database deployments
  for (const dbDeployment of dbDeployments) {
    const key = `${dbDeployment.projectId}-${dbDeployment.environmentId}-${dbDeployment.provider}`;
    const deploymentInfo: DeploymentInfo = {
      project: dbDeployment.projectId,
      environment: dbDeployment.environmentId,
      provider: dbDeployment.provider,
      status: dbDeployment.status,
      source: 'database',
      hasTerraformState: false,
      hasConfigFiles: false
    };
    if (dbDeployment.ipAddress) deploymentInfo.ipAddress = dbDeployment.ipAddress;
    if (dbDeployment.region) deploymentInfo.region = dbDeployment.region;
    if (dbDeployment.updatedAt) deploymentInfo.lastUpdated = new Date(dbDeployment.updatedAt).toLocaleDateString();
    deploymentMap.set(key, deploymentInfo);
  }

  // Add or merge filesystem deployments
  for (const fsDeployment of fsDeployments) {
    const key = `${fsDeployment.project}-${fsDeployment.environment}-${fsDeployment.provider}`;
    if (deploymentMap.has(key)) {
      // Merge with existing database entry
      const existing = deploymentMap.get(key)!;
      existing.source = 'both';
      existing.hasTerraformState = fsDeployment.hasTerraformState;
      existing.hasConfigFiles = fsDeployment.hasConfigFiles;
      if (fsDeployment.deploymentPath) {
        existing.deploymentPath = fsDeployment.deploymentPath;
      }
    } else {
      deploymentMap.set(key, fsDeployment);
    }
  }

  // Always include all filesystem deployments first
  for (const fsDeployment of fsDeployments) {
    if (options.project && fsDeployment.project !== options.project) continue;
    if (options.environment && fsDeployment.environment !== options.environment) continue;
    if (options.provider && fsDeployment.provider !== options.provider) continue;
    merged.push(fsDeployment);
  }

  // Then include database deployments that aren't already covered by filesystem
  for (const dbDeployment of dbDeployments) {
    if (options.project && dbDeployment.projectId !== options.project) continue;
    if (options.environment && dbDeployment.environmentId !== options.environment) continue;
    if (options.provider && dbDeployment.provider !== options.provider) continue;
    const alreadyExists = merged.some(d =>
      d.project === dbDeployment.projectId &&
      d.environment === dbDeployment.environmentId &&
      d.provider === dbDeployment.provider
    );
    if (!alreadyExists) {
      const deploymentInfo: DeploymentInfo = {
        project: dbDeployment.projectId,
        environment: dbDeployment.environmentId,
        provider: dbDeployment.provider,
        status: dbDeployment.status,
        source: 'database',
        hasTerraformState: false,
        hasConfigFiles: false
      };
      if (dbDeployment.ipAddress) deploymentInfo.ipAddress = dbDeployment.ipAddress;
      if (dbDeployment.region) deploymentInfo.region = dbDeployment.region;
      if (dbDeployment.updatedAt) deploymentInfo.lastUpdated = new Date(dbDeployment.updatedAt).toLocaleDateString();
      merged.push(deploymentInfo);
    }
  }

  // Add "Not Deployed" entries only when specifically filtering
  if (options.all || options.project || options.environment || options.provider) {
    for (const project of allProjects) {
      for (const environment of project.environments) {
        if (options.project && project.name !== options.project) continue;
        if (options.environment && environment !== options.environment) continue;
        if (options.provider) {
          const exists = merged.some(d =>
            d.project === project.name &&
            d.environment === environment &&
            d.provider === options.provider
          );
          if (!exists) {
            merged.push({
              project: project.name,
              environment,
              provider: options.provider,
              status: 'Not Deployed',
              source: 'none',
              hasTerraformState: false,
              hasConfigFiles: false
            });
          }
        } else {
          const exists = merged.some(d =>
            d.project === project.name &&
            d.environment === environment
          );
          if (!exists) {
            merged.push({
              project: project.name,
              environment,
              provider: 'Not Deployed',
              status: 'Not Deployed',
              source: 'none',
              hasTerraformState: false,
              hasConfigFiles: false
            });
          }
        }
      }
    }
  }

  return merged;
} 