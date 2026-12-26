import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import fs from 'fs-extra';
import path from 'path';
import { spawn, exec } from 'child_process';
import { promisify } from 'util';
import { db } from '../db/connection';
import { deployments, projects, environments } from '../db/schema';
import { findOrCreateEnvironmentId } from '../db/environment-records';
import { logger } from '../utils/logger';
import { generateId } from '../utils/id';
import type { Provider, EnvironmentType, DNSProvider, ConflictResolutionStrategy, ReservedIP, IPAllocationOptions } from '../types/index';
import { eq, and } from 'drizzle-orm';
import { ProjectsManager } from './projects';
import { getTerraformEnv, getHetznerToken, getHetznerLocation } from '../utils/env';
import { TerraformGenerator } from '../utils/terraform-generator';
import { findVultrSshKeyId } from '../utils/vultr-ssh-key';
import { findScalewaySshKeyId, stateManagesScalewaySshKey } from '../utils/scaleway-ssh-key';
import { checkScalewayAccess, resolveScalewayZone, scalewayImageLabelAvailable, scalewayZoneForTfvars } from '../utils/scaleway-api';
import { scalewayImageLabel } from '../utils/terraform-generator';
import { vultrBlockSizeProblem, vultrBlockType, vultrBlockTypeProblem, vultrRegionBlockTypes } from '../utils/vultr-block-storage';
import { PreflightManager } from './preflight';
import { VultrIPProvider } from '../providers/vultr-ip';
import {
  resolveRunnableProvider,
  formatProviderHelpList,
  SUPPORTED_PROVIDERS,
  EXPERIMENTAL_PROVIDERS
} from '../utils/provider-aliases';
// @ts-ignore
import fetch from 'node-fetch';
import type { DeploymentInfo, StatusOptions } from '../utils/tools';
import { mergeDeploymentInfo, discoverFilesystemDeployments } from '../utils/tools';
import { getInfrastructureWorkspaceRoot, getDeploymentWorkingDir, inferProjectName, getBoundaryDir, getBoundaryDbPath } from '../utils/paths';
import { resolveShippedSha, shaInputsFromConfig, type ResolvedSha } from '../utils/deploy-sha';
import { startDeployRecord, type DeployRecorder } from '../utils/deploy-recorder';
import { TemplateValidator } from '../utils/template-validation';
import { syncMailgunIpAllowlist } from '../services/email-allowlist-manager';
import { buildUserCandidates, resolveIdentity, resolvePublicIp } from '../utils/ssh-target';
import { findInfrastructureConfig } from '../utils/config-loader';
import { assertWorkspaceNotAttached } from '../utils/attach';
import { applyScriptTemplates } from '../utils/config-template';
import { assertObjectStorageForProvider } from '../utils/object-storage-capabilities';
import { loadUserDataEnvVars, substituteUserDataVariables, resolveUserDataTemplate } from '../utils/user-data-substitution';
import type { ResolvedSyncFile } from '../utils/user-data-files';
import { applyInitializationFiles, waitAndDeliverBootFiles } from '../utils/boot-files';
import { findSecretsInUserData, formatUserDataSecretWarning } from '../utils/user-data-secrets';
import {
  extractUserDataSpecFromConfig,
  resolveGithubCloneAppDir,
} from '../utils/user-data-assembler';
import { extractResourceIdsFromTerraformShowJson } from '../utils/terraform-show-parser';
import {
  findDestructiveChanges,
  classifyMigration,
  createsInstance,
  resizeBlocker,
  type DestructiveChange,
  type MigrationClassification
} from '../utils/terraform-plan-parser';
import { extractLifecycleMigrateFromConfig } from '../utils/lifecycle-update';
import { assertNoActiveMigration } from '../db/migration-records';
import { replaceTerraformRemoteIds } from '../db/terraform-remote-ids';
import { recordStateInLedger } from '../cost/ledger-hooks';
import { childStdout } from '../utils/json-output';
import { trackChild } from '../utils/run-signals';
import { detectConflicts } from '../services/dns-changes';
import {
  collectSiblingDomainClaims,
  collectStateDnsRecords,
  findDomainOverlaps,
  findForeignRecords,
  type DeployedEnvironment,
  type ForeignDnsRecord,
  type LiveDnsRecord,
} from '../utils/domain-ownership';

const execAsync = promisify(exec);

/** User declined apply after `terraform plan`; no infrastructure changes were made. */
export class DeploymentCancelledError extends Error {
  constructor(message = 'Deployment cancelled by user after terraform plan') {
    super(message);
    this.name = 'DeploymentCancelledError';
  }
}

export interface DeployOptions {
  project: string;
  provider: Provider;
  environment: EnvironmentType;
  userDataScript?: string;
  dryRun?: boolean;
  /** Write Terraform under .boundary/<env>/<provider>/ and skip init/plan/apply (no cloud changes). */
  generateOnly?: boolean;
  force?: boolean;
  /** Permit applying a plan that replaces or destroys a compute instance or volume (required even with --force). */
  allowReplace?: boolean;
  /** Deploy even when this environment's domains are served by another deployment (no --force bypass). */
  allowSharedDomains?: boolean;
  skipPostflight?: boolean;
  skipDnsChecks?: boolean;
  skipPreflight?: boolean;
  workingDir?: string;
  allocateReservedIP?: boolean;
  region?: string;
  /** Write a deploy record to boundary.db (default true). restore writes its own and passes false. */
  recordDeploy?: boolean;
}

export interface InfrastructureConfig {
  infrastructure: {
    compute: {
      ubuntu_version: string;
      vcpus: number;
      ram_gb: number;
      disk_gb: number;
      /** Legacy name for preserve_instance; also set after import-state (Hetzner: ignores volume format drift too). */
      ignore_import_drift?: boolean;
      /** Do not replace the compute instance when user_data / image / SSH keys change (user_data only runs on first boot). */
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
      object_storage?: {
        enabled: boolean;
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

export interface DeploymentDNSConflict {
  domain: string;
  recordType: string;
  unique_ips: string[];
  record_count: number;
}

export interface DNSCheckResult {
  conflict_count: number;
  conflicts: DeploymentDNSConflict[];
}

export function deployCommand(program: Command) {
  const providerList = formatProviderHelpList();

  const deploy = program
    .command('deploy')
    .description('Deploy the current workspace project to a cloud provider')
    .argument('<environment>', 'Environment (dev, staging, production)')
    .argument('[provider]', `Cloud provider. Optional, defaults to vultr. ${providerList}`)
    .option('-u, --user-data <script>', 'User data script to use')
    .option(
      '--dry-run',
      'Run terraform init/plan under .boundary/<env>/<provider> (uses existing state); no apply'
    )
    .option(
      '--generate-only',
      'Write Terraform files to .boundary/<env>/<provider>/ only; skip terraform init/plan/apply (no infrastructure changes). Incompatible with --dry-run'
    )
    .option('-f, --force', 'Skip the post-plan confirmation and apply immediately after terraform plan')
    .option(
      '--allow-replace',
      'Allow applying a plan that replaces or destroys a compute instance or volume (required even with --force)'
    )
    .option(
      '--allow-shared-domains',
      "Deploy even if this environment's domains are served by another environment or deployment (not implied by --force or --skip-dns-checks)"
    )
    .option('--skip-postflight', 'Skip post-flight monitoring')
    .option('--skip-dns-checks', 'Skip DNS conflict checks')
    .option('--skip-preflight', 'Skip comprehensive preflight checks')
    .option('--allocate-reserved-ip', 'Allocate a reserved IP for this deployment')
    .option('--region <region>', 'Region for IP allocation and deployment')
    .action(async (environment, provider, options) => {
      try {
        const project = inferProjectName();
        // Default provider if not supplied
        const selectedProvider = provider || 'vultr';
        
        // Resolve provider alias to canonical name
        const resolvedProvider = resolveRunnableProvider(selectedProvider);
        
        if (options.dryRun && options.generateOnly) {
          console.error(chalk.red('❌ Cannot use --dry-run and --generate-only together'));
          process.exit(1);
        }

        const workingDir = getDeploymentWorkingDir(environment, resolvedProvider);

        if (!options.dryRun && !options.generateOnly) {
          await assertNoActiveMigration(
            { project, environment, provider: resolvedProvider },
            'deploy'
          );
        }

        const deployManager = new DeployManager();
        const deployOptions: DeployOptions = {
          project,
          provider: resolvedProvider,
          environment,
          userDataScript: options.userData,
          dryRun: options.dryRun,
          generateOnly: options.generateOnly,
          force: options.force,
          allowReplace: options.allowReplace,
          allowSharedDomains: options.allowSharedDomains,
          skipPostflight: options.skipPostflight,
          skipDnsChecks: options.skipDnsChecks,
          skipPreflight: options.skipPreflight,
          workingDir,
          allocateReservedIP: options.allocateReservedIp,
          region: options.region
        };
        await deployManager.deploy(deployOptions);
        if (deployManager.handedToMigrate) {
          // Imported here: migrate imports DeployManager from this module.
          const { runMigrate } = await import('./migrate');
          await runMigrate({ environment, provider: resolvedProvider });
        }
      } catch (error) {
        console.error(chalk.red('❌ Deployment failed:'), error);
        logger.error('Deployment failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
}

export class DeployManager {
  private readonly validProviders: Provider[] = [
    ...SUPPORTED_PROVIDERS,
    ...EXPERIMENTAL_PROVIDERS
  ];
  private readonly defaultWorkingDir = 'src';
  private readonly defaultEnvironment = 'dev';
  /** The user chose to run this plan's resize through `boundary-cli migrate`; nothing was applied. */
  handedToMigrate = false;
  /** initialization.files the new server's user_data waits for (files_delivery "ssh"). */
  private bootFiles: ResolvedSyncFile[] = [];

  /**
   * Whether this run's Terraform plan creates the compute instance; null until a plan is read.
   * Only a new server clones the app, so only then does the deploy record keep its row.
   */
  private planCreatesServer: boolean | null = null;

  async deploy(options: DeployOptions): Promise<void> {
    this.planCreatesServer = null;
    await assertWorkspaceNotAttached(getInfrastructureWorkspaceRoot(), options.environment, 'deploy');

    // --- AUTO-DISCOVER AND REGISTER CURRENT WORKSPACE PROJECT ---
    const projectsManager = new ProjectsManager();
    try {
      const discovered = await projectsManager.discoverProjects();
      for (const projectInfo of discovered) {
        await projectsManager.storeProjectInDatabase(projectInfo.name, projectInfo);
      }
    } catch (error) {
      logger.warn('Could not sync project to database (continuing)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    console.log(chalk.blue.bold(`🚀 Deploying ${options.project} to ${options.provider} in ${options.environment} environment`));
    
    // Set default working directory if not provided
    if (!options.workingDir) {
      options.workingDir = this.defaultWorkingDir;
    }

    // Validate inputs
    await this.validateDeployment(options);
    
    // Check prerequisites
    await this.checkPrerequisites();
    
    // Show deployment options
    this.showDeploymentOptions(options);
    
    // Source credentials
    await this.sourceCredentials(options);
    
    // Preflight checks
    await this.preflightCheck(options);
    
    // Template variable validation
    await this.validateTemplateVariables(options);
    
    // Allocate reserved IP if requested (skip for generate-only — would create cloud resources)
    let allocatedIP: ReservedIP | null = null;
    if (options.allocateReservedIP && !options.generateOnly) {
      allocatedIP = await this.allocateReservedIP(options);
    } else if (options.allocateReservedIP && options.generateOnly) {
      console.log(chalk.yellow('⚠️  Skipping --allocate-reserved-ip with --generate-only (no cloud changes)'));
    }

    // Convert configuration
    await this.convertConfig(options);

    // Refuse to claim domains another environment serves (not skippable by --force / --skip-dns-checks)
    await this.enforceDomainOwnership(options);
    
    // Check DNS records (unless skipped)
    let dnsConflictsFound = false;
    if (!options.skipDnsChecks) {
      dnsConflictsFound = await this.checkDnsRecords(options);
    } else {
      console.log(chalk.yellow('⚠️  Skipping DNS checks (--skip-dns-checks flag)'));
    }

    // Create deployment record (skip for dry runs and generate-only)
    let deploymentId: string | null = null;
    let deployRecord: DeployRecorder | undefined;
    if (!options.dryRun && !options.generateOnly) {
      deploymentId = await this.createDeploymentRecord(options);
      if (options.recordDeploy !== false) {
        deployRecord = await this.startDeployRecord(options);
      }
    }
    
    try {
      // Execute deployment
      await this.executeDeployment(options, deploymentId);

      // First boot waits for initialization.files, so this runs even with --skip-postflight.
      if (!options.dryRun && !options.generateOnly) {
        await this.deliverBootFiles(options);
      }
      
      // Update DNS records if conflicts were found
      if (dnsConflictsFound && !options.dryRun && !options.generateOnly) {
        await this.updateDnsRecords(options);
      }

      // Sync Mailgun IP allowlist when infrastructure.email.manage_ip_allowlist is enabled
      if (!options.dryRun && !options.generateOnly && options.workingDir) {
        await this.syncEmailAllowlist(options, deploymentId);
      }

      // Post-flight checks (skip if dryRun, generate-only, or skipPostflight)
      if (!options.dryRun && !options.generateOnly && !options.skipPostflight) {
        await this.runPostflightChecks(options, deploymentId!);
      } else if (options.dryRun) {
        console.log(chalk.yellow('⚠️  Skipping post-flight checks (dry run mode)'));
      } else if (options.generateOnly) {
        console.log(chalk.yellow('⚠️  Skipping post-flight checks (--generate-only)'));
      } else if (options.skipPostflight) {
        console.log(chalk.yellow('⚠️  Skipping post-flight checks (--skip-postflight flag)'));
      }

      this.endDeployRecord(deployRecord, 'success');
      if (options.generateOnly) {
        console.log(chalk.green.bold('✅ Generate-only finished — no terraform apply was run.'));
      } else {
        console.log(chalk.green.bold('✅ Deployment completed successfully!'));
      }
    } catch (error) {
      if (error instanceof DeploymentCancelledError) {
        // Nothing shipped, so the record goes rather than staying as a failure.
        deployRecord?.discard();
        return;
      }
      this.endDeployRecord(deployRecord, 'failure');
      if (deploymentId) {
        await this.updateDeploymentStatus(deploymentId, 'failed');
      }

      if (!options.dryRun && options.workingDir) {
        try {
          console.log(chalk.blue('🧹 Cleaning up failed deployment artifacts...'));
          await this.cleanupFailedDeployment(options.workingDir);
        } catch (cleanupError) {
          console.log(chalk.yellow(`⚠️  Failed to clean up deployment artifacts: ${cleanupError}`));
        }
      }

      throw error;
    }
  }

  private async validateDeployment(options: DeployOptions): Promise<void> {
    console.log(chalk.blue('🔍 Validating deployment configuration...'));
    
    // Validate project
    if (!await this.isValidProject(options.project)) {
      throw new Error(`Invalid project: ${options.project}`);
    }
    
    // Validate provider (already resolved to canonical name)
    if (!this.validProviders.includes(options.provider)) {
      throw new Error(`Invalid provider: ${options.provider}. ${formatProviderHelpList()}`);
    }
    
    // Validate environment (any non-empty string is valid for user-defined environments)
    if (!options.environment || options.environment.trim() === '') {
      throw new Error('Environment name cannot be empty');
    }
    
    // Check for existing deployments for this project/environment combination
    await this.checkExistingDeployments(options);

    const { config: infraWrapper } = await findInfrastructureConfig({
      projectRoot: getInfrastructureWorkspaceRoot(),
      environment: options.environment,
    });
    assertObjectStorageForProvider(options.provider, infraWrapper.infrastructure);
    
    console.log(chalk.green('✅ Validation passed'));
  }

  private async checkPrerequisites(): Promise<void> {
    console.log(chalk.blue('🔧 Checking prerequisites...'));
    
    // Check if terraform is installed
    try {
      const { stdout } = await execAsync('terraform version -json');
      const version = JSON.parse(stdout);
      console.log(chalk.green(`✅ Terraform version: ${version.terraform_version}`));
    } catch (error) {
      throw new Error('Terraform is not installed. Please install Terraform first.');
    }
    
    // Require flat root infrastructure config
    try {
      await findInfrastructureConfig({ projectRoot: getInfrastructureWorkspaceRoot() });
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? error.message
          : 'No infrastructure-config.json (or infra.json) found at workspace root.'
      );
    }
    
    console.log(chalk.green('✅ Prerequisites check passed'));
  }

  private showDeploymentOptions(options: DeployOptions): void {
    console.log(chalk.blue.bold('\n📋 Deployment Configuration:'));
    console.log(`  Project: ${chalk.cyan(options.project)}`);
    console.log(`  Provider: ${chalk.cyan(options.provider)}`);
    console.log(`  Environment: ${chalk.cyan(options.environment)}`);
    
    if (options.userDataScript) {
      console.log(`  User Data Script: ${chalk.cyan(options.userDataScript)}`);
    } else {
      console.log(`  User Data Script: ${chalk.cyan('user_data (default)')}`);
    }
    
    console.log(`  Working Directory: ${chalk.cyan(options.workingDir)}`);
    console.log(
      chalk.gray(
        `  Infrastructure root: ${getInfrastructureWorkspaceRoot()} (process.cwd(); override with BOUNDARY_WORKSPACE_ROOT / --workspace-root)`
      )
    );

    if (options.dryRun) {
      console.log(chalk.yellow('  Mode: DRY RUN - terraform plan only (no apply); uses state in this directory'));
    }

    if (options.generateOnly) {
      console.log(chalk.green('  Mode: GENERATE ONLY — writes .boundary/<env>/<provider>/; no terraform init/plan/apply'));
    }

    if (options.skipPostflight) {
      console.log(chalk.yellow('  Post-flight monitoring: DISABLED'));
    }
    
    if (options.skipDnsChecks) {
      console.log(chalk.yellow('  DNS conflict checks: DISABLED'));
    }
  }

  private async sourceCredentials(options: DeployOptions): Promise<void> {
    console.log(chalk.blue('🔑 Sourcing credentials...'));
    const path = await import('path');
    
    const projectRoot = getInfrastructureWorkspaceRoot();
    const envConfig = getTerraformEnv(projectRoot, options.environment, options.provider);
    
    const { loadEnvFile, mergeEnvConfigs, applyMergedEnvToProcess, loadMailgunEnv } = await import('../utils/env');
    const rootCloudflareEnv = loadEnvFile(path.join(projectRoot, '.env.cloudflare'));
    const envCloudflareEnv = options.environment
      ? loadEnvFile(path.join(projectRoot, `.env.cloudflare.${options.environment}`))
      : {};
    const cloudflareEnv = mergeEnvConfigs(rootCloudflareEnv, envCloudflareEnv);
    applyMergedEnvToProcess(envConfig, cloudflareEnv);
    loadMailgunEnv(projectRoot, options.environment);
    
    if (Object.keys(envConfig).length > 0) {
      console.log(chalk.green(`✅ Loaded ${Object.keys(envConfig).length} environment variables from .env files`));
      
      // Log some key variables (masked for security)
      const keyVars = ['TF_VAR_cloudflare_api_token', 'TF_VAR_vultr_api_key', 'TF_VAR_oci_private_key_path'];
      for (const varName of keyVars) {
        if (process.env[varName]) {
          const value = process.env[varName]!;
          const maskedValue = value.length > 8 ? `${value.substring(0, 4)}...${value.substring(value.length - 4)}` : '***';
          console.log(chalk.blue(`  ${varName} = ${maskedValue}`));
        }
      }
    } else {
      console.log(chalk.yellow('⚠️  No .env files found for this environment/provider combination'));
    }
  }



  private async preflightCheck(options: DeployOptions): Promise<void> {
    if (options.skipPreflight) {
      console.log(chalk.yellow('⚠️  Skipping comprehensive preflight checks (--skip-preflight flag)'));
      return;
    }

    console.log(chalk.blue('🔍 Performing comprehensive preflight checks...'));
    
    const preflightManager = new PreflightManager();
    const preflightOptions = {
      provider: options.provider,
      environment: options.environment,
      project: options.project,
      skipProvider: false,
      skipTerraformValidation: options.dryRun || true, // Skip Terraform validation for deployments since files are generated later
      verbose: false,
      interactive: true // Enable interactive mode for credential prompting
    };

    const allChecksPassed = await preflightManager.runPreflight(preflightOptions);
    
    if (!allChecksPassed) {
      throw new Error('Preflight checks failed. Please fix the issues above before proceeding with deployment.');
    }
    
    console.log(chalk.green('✅ Comprehensive preflight checks passed'));

    // Vultr-specific checks
    if (options.provider === 'vultr') {
      const apiKey = process.env['TF_VAR_vultr_api_key'];
      if (!apiKey || apiKey.includes('example')) {
        throw new Error('Missing or invalid Vultr API key (TF_VAR_vultr_api_key). Please set a valid key in your .env file or environment.');
      }
      
      // Validate Vultr region
      const region = process.env['TF_VAR_vultr_region'];
      if (!region) {
        console.log(chalk.yellow('⚠️  No Vultr region configured. This will be handled by the provider validation.'));
      } else {
        console.log(chalk.green(`✅ Vultr region configured: ${region}`));
      }
      
      // Get ubuntu_version from flat root config
      const projectRoot = getInfrastructureWorkspaceRoot();
      const { config } = await findInfrastructureConfig({
        projectRoot,
        environment: options.environment,
      });
      const ubuntuVersion = config?.infrastructure?.compute?.ubuntu_version;
      if (!ubuntuVersion) {
        throw new Error('Missing ubuntu_version in infrastructure config.');
      }
      const vultrResult = await validateVultrUbuntuVersion(apiKey, ubuntuVersion);
      if (!vultrResult.valid) {
        throw new Error(
          `Ubuntu version ${ubuntuVersion} is not available on Vultr.\nAvailable Ubuntu versions: ${vultrResult.allUbuntuVersions.join(', ')}`
        );
      }
      console.log(chalk.green(`✅ Ubuntu version ${ubuntuVersion} is available on Vultr.`));
    }

    // Hetzner-specific checks
    if (options.provider === 'hetzner') {
      const token = getHetznerToken();
      if (!token || token.includes('example')) {
        throw new Error('Missing or invalid Hetzner API token (TF_VAR_hcloud_token or TF_VAR_hetzner_token). Please set a valid token in your .env file or environment.');
      }
      const location = getHetznerLocation();
      if (!location) {
        console.log(chalk.yellow('⚠️  No Hetzner location configured. This will be handled by the provider validation.'));
      } else {
        console.log(chalk.green(`✅ Hetzner location configured: ${location}`));
      }
    }

    // Scaleway-specific checks: zone, API access, image label, project SSH keys
    if (options.provider === 'scaleway') {
      await checkScalewayPreflight(options.environment);
    }
  }

  /**
   * @deprecated This method is deprecated. Use the comprehensive preflight check instead.
   * The comprehensive preflight check provides more thorough validation including tool availability,
   * project structure, credentials, provider versions, and Terraform configuration.
   */
  private async checkProviderCredentials(options: DeployOptions): Promise<void> {
    const requiredVars = this.getRequiredProviderVars(options.provider);
    const missing: string[] = [];
    
    for (const [varName, description] of Object.entries(requiredVars)) {
      let envVar: string | undefined;
      if (options.provider === 'hetzner') {
        if (varName === 'TF_VAR_hcloud_token') envVar = getHetznerToken();
        else if (varName === 'TF_VAR_hetzner_location') envVar = getHetznerLocation();
        else envVar = process.env[String(varName)];
      } else {
        envVar = process.env[String(varName)];
      }
      if (!envVar) {
        missing.push(`${varName} (${description})`);
      }
    }
    
    if (missing.length > 0) {
      throw new Error(`Missing required ${options.provider} credentials: ${missing.join(', ')}`);
    }
  }

  private getRequiredProviderVars(provider: Provider): Record<string, string> {
    switch (provider) {
      case 'oci':
        return {
          'TF_VAR_tenancy_ocid': 'OCI Tenancy OCID',
          'TF_VAR_user_ocid': 'OCI User OCID',
          'TF_VAR_fingerprint': 'OCI Fingerprint',
          'TF_VAR_private_key_path': 'OCI Private Key Path',
          'TF_VAR_region': 'OCI Region'
        };
      case 'scaleway':
        return {
          'TF_VAR_scaleway_access_key': 'Scaleway Access Key',
          'TF_VAR_scaleway_secret_key': 'Scaleway Secret Key',
          'TF_VAR_scaleway_organization_id': 'Scaleway Organization ID',
          'TF_VAR_scaleway_project_id': 'Scaleway Project ID',
          'TF_VAR_scaleway_region': 'Scaleway Region'
        };
      case 'vultr':
        return {
          'TF_VAR_vultr_api_key': 'Vultr API Key',
          'TF_VAR_vultr_region': 'Vultr Region'
        };
      case 'hetzner':
        return {
          'TF_VAR_hcloud_token': 'Hetzner API Token (or TF_VAR_hetzner_token)',
          'TF_VAR_hetzner_location': 'Hetzner Location (or TF_VAR_hcloud_location)'
        };
      default:
        return {};
    }
  }

  /**
   * @deprecated This method is deprecated. Use the comprehensive preflight check instead.
   * The comprehensive preflight check provides more thorough validation including DNS provider credentials.
   */
  private async checkDnsProviderCredentials(): Promise<void> {
    if (!process.env['TF_VAR_cloudflare_api_token']) {
      throw new Error('TF_VAR_cloudflare_api_token is required for Cloudflare DNS');
    }
    
    if (!process.env['TF_VAR_cloudflare_zone_id']) {
      throw new Error('TF_VAR_cloudflare_zone_id is required for Cloudflare DNS');
    }
  }



  private async convertConfig(options: DeployOptions): Promise<void> {
    console.log(chalk.blue('📝 Generating Terraform configuration...'));
    console.log(chalk.blue(`  Working directory: ${options.workingDir}`));
    
    // Create working directory if it doesn't exist
    await fs.ensureDir(options.workingDir!);
    
    // Load infrastructure configuration using the flat config loader
    const projectRoot = getInfrastructureWorkspaceRoot();
    const { filePath: configFile, overridePath, config: infrastructureConfig } = await findInfrastructureConfig({
      projectRoot,
      environment: options.environment,
    });
    
    console.log(chalk.blue(`  Loaded configuration from: ${path.relative(projectRoot, configFile)}`));
    if (overridePath) {
      console.log(chalk.blue(`  Applied environment override: ${path.relative(projectRoot, overridePath)}`));
    }    
    // Load infrastructure configuration
    try {

      // --- Inject user_data.tftpl as startup_script if needed ---
      let startupScript = options.userDataScript;
      
      // If not provided via CLI, check config
      if (!startupScript) {
        startupScript = infrastructureConfig.infrastructure?.initialization?.startup_script;
      }
      
      // If startup_script is a filename (like "user_data"), try to load the actual file
      if (startupScript && !startupScript.startsWith('#!/bin/bash') && !startupScript.includes('\n')) {
        const userDataPath = await resolveUserDataTemplate(projectRoot, startupScript);
        if (userDataPath) {
          startupScript = await fs.readFile(userDataPath, 'utf-8');
          console.log(chalk.blue(`  Loaded ${path.basename(userDataPath)} as startup_script for project '${options.project}'`));
        }
      }
      
      // If still not set, look for user_data.tftpl as final fallback
      if (!startupScript) {
        const userDataPath = await resolveUserDataTemplate(projectRoot);
        if (userDataPath) {
          startupScript = await fs.readFile(userDataPath, 'utf-8');
          console.log(chalk.blue(`  Injected user_data.tftpl as startup_script for project '${options.project}'`));
        }
      }
      
      // If we found a startup script, inject it into the config
      if (startupScript) {
        const workspaceRoot = getInfrastructureWorkspaceRoot();
        // {{vars.*}}, {{environment}}, {{project}} from infra config, before ${...} from .env.user_data
        startupScript = applyScriptTemplates(startupScript, {
          project: options.project,
          environment: options.environment,
          vars: infrastructureConfig.vars,
        });
        // Load user data environment variables and substitute them
        const { script, variableCount, envVars } = await substituteUserDataVariables(
          startupScript,
          options.project,
          options.environment,
          options.provider,
          workspaceRoot
        );
        startupScript = script;
        if (variableCount > 0) {
          console.log(chalk.blue(`  Substituted ${variableCount} variables in user data script`));
        }

        const files = infrastructureConfig.infrastructure?.initialization?.files;
        if (files && Array.isArray(files) && files.length > 0) {
          const userDataSpec = extractUserDataSpecFromConfig(infrastructureConfig);
          const githubClonePath = userDataSpec
            ? resolveGithubCloneAppDir(userDataSpec.options)
            : undefined;
          const filesResult = await applyInitializationFiles({
            script: startupScript,
            config: infrastructureConfig,
            files,
            workspaceRoot,
            envVars,
            githubClonePath,
            provider: options.provider,
            environment: options.environment,
          });
          startupScript = filesResult.script;
          this.bootFiles = filesResult.bootFiles;
          console.log(
            chalk.blue(
              filesResult.delivery === 'ssh'
                ? `  ${filesResult.fileCount} local file(s) (${filesResult.totalBytes} bytes) will be pushed over SSH at first boot; user_data waits for them`
                : `  Embedded ${filesResult.fileCount} local file(s) into user_data (${filesResult.totalBytes} bytes)`
            )
          );
          for (const dest of filesResult.destinations) {
            console.log(chalk.gray(`    → ${dest}`));
          }
          for (const warning of filesResult.warnings) {
            console.log(chalk.yellow(`  Warning: ${warning}`));
          }
        }
        
        for (const finding of findSecretsInUserData(startupScript, envVars)) {
          console.log(chalk.yellow(`  Warning: ${formatUserDataSecretWarning(finding)}`));
        }

        if (!infrastructureConfig.infrastructure) infrastructureConfig.infrastructure = {};
        if (!infrastructureConfig.infrastructure.initialization) infrastructureConfig.infrastructure.initialization = {};
        infrastructureConfig.infrastructure.initialization.startup_script = startupScript;
      }
      
      // Clear any existing Terraform files to ensure clean generation
      const terraformFiles = ['main.tf', 'variables.tf', 'providers.tf', 'outputs.tf'];
      for (const file of terraformFiles) {
        const filePath = path.join(options.workingDir!, file);
        if (await fs.pathExists(filePath)) {
          await fs.remove(filePath);
        }
      }
      
      const vultrSshKeyId =
        options.provider === 'vultr'
          ? await resolveVultrSshKeyId(infrastructureConfig.infrastructure?.access?.ssh_public_key)
          : undefined;
      const scalewaySshKeyId =
        options.provider === 'scaleway'
          ? await resolveScalewaySshKeyId(infrastructureConfig.infrastructure?.access?.ssh_public_key, options.workingDir!)
          : undefined;
      await checkVolumeBlockType(options.provider, infrastructureConfig);

      // Generate Terraform configuration using the new generator
      const terraformGenerator = new TerraformGenerator();
      await terraformGenerator.generateTerraformConfig({
        project: options.project,
        provider: options.provider,
        environment: options.environment,
        workingDir: options.workingDir!,
        infrastructureConfig: infrastructureConfig.infrastructure,
        userDataScript: options.userDataScript || undefined,
        dryRun: Boolean(options.dryRun) && !options.generateOnly,
        ...(vultrSshKeyId !== undefined ? { vultrSshKeyId } : {}),
        ...(scalewaySshKeyId !== undefined ? { scalewaySshKeyId } : {})
      });
      
      // Generate terraform.tfvars with provider-specific variables
      await this.updateTerraformVars(options, path.join(options.workingDir!, 'terraform.tfvars'));
      
      console.log(chalk.green('✅ Terraform configuration generated successfully'));
    } catch (error) {
      throw new Error(`Failed to generate Terraform configuration: ${error}`);
    }
  }

  private async updateTerraformVars(options: DeployOptions, tfvarsPath: string): Promise<void> {
    // Generate terraform.tfvars with provider-specific variables
    const tfvarsContent = this.generateTerraformVars(options);
    await fs.writeFile(tfvarsPath, tfvarsContent);
  }

  private generateTerraformVars(options: DeployOptions): string {
    const vars: string[] = [];
    
    // Basic variables
    vars.push(`project_name = "${options.project}"`);
    vars.push(`environment = "${options.environment}"`);
    vars.push(`cloud_provider = "${options.provider}"`);
    
    // Add provider-specific variables
    const providerVars = this.getProviderSpecificVars(
      options,
      Boolean(options.dryRun) && !options.generateOnly
    );
    vars.push(...providerVars);
    
    return vars.join('\n');
  }

  private getProviderSpecificVars(options: DeployOptions, dryRun: boolean): string[] {
    const vars: string[] = [];

    // The Cloudflare provider rejects an empty token, so dry runs without one get a placeholder.
    // Any token that is set is passed through: newer Cloudflare tokens are longer than 40 chars.
    const cloudflareToken = process.env['TF_VAR_cloudflare_api_token'] ?? '';
    const cloudflareZoneId = process.env['TF_VAR_cloudflare_zone_id'] ?? '';
    const usePlaceholder = dryRun && cloudflareToken.trim() === '';
    const cloudflareTokenValue = usePlaceholder ? '0'.repeat(40) : cloudflareToken;
    if (usePlaceholder) {
      console.log(chalk.yellow('⚠️  Using placeholder Cloudflare token for dry run (set TF_VAR_cloudflare_api_token for real deploys)'));
    }
    
    switch (options.provider) {
      case 'oci':
        vars.push(
          `tenancy_ocid = "${process.env['TF_VAR_tenancy_ocid']}"`,
          `user_ocid = "${process.env['TF_VAR_user_ocid']}"`,
          `fingerprint = "${process.env['TF_VAR_fingerprint']}"`,
          `private_key_path = "${process.env['TF_VAR_private_key_path']}"`,
          `oci_region = "${process.env['TF_VAR_region']}"`,
          `oci_compartment_id = "${process.env['TF_VAR_oci_compartment_id']}"`,
          `oci_availability_domain = "${process.env['TF_VAR_oci_availability_domain']}"`,
          `oci_subnet_id = "${process.env['TF_VAR_oci_subnet_id']}"`,
          `oci_vcn_id = "${process.env['TF_VAR_oci_vcn_id']}"`,
          `oci_security_list_id = "${process.env['TF_VAR_oci_security_list_id']}"`,
          `cloudflare_api_token = "${cloudflareTokenValue}"`,
          `cloudflare_zone_id = "${cloudflareZoneId}"`
        );
        break;
      case 'scaleway':
        vars.push(
          `scaleway_region = "${process.env['TF_VAR_scaleway_region']}"`,
          `scaleway_project_id = "${process.env['TF_VAR_scaleway_project_id']}"`,
          `scaleway_access_key = "${process.env['TF_VAR_scaleway_access_key']}"`,
          `scaleway_secret_key = "${process.env['TF_VAR_scaleway_secret_key']}"`,
          `scaleway_organization_id = "${process.env['TF_VAR_scaleway_organization_id']}"`,
          `scaleway_zone = "${scalewayZoneForTfvars(process.env['TF_VAR_scaleway_region'], process.env['TF_VAR_scaleway_zone'])}"`,
          `cloudflare_api_token = "${cloudflareTokenValue}"`,
          `cloudflare_zone_id = "${cloudflareZoneId}"`
        );
        break;
      case 'vultr':
        vars.push(
          `vultr_region = "${process.env['TF_VAR_vultr_region']}"`,
          `vultr_api_key = "${process.env['TF_VAR_vultr_api_key']}"`,
          `cloudflare_api_token = "${cloudflareTokenValue}"`,
          `cloudflare_zone_id = "${cloudflareZoneId}"`
        );
        break;
      case 'digitalocean':
        vars.push(
          `digitalocean_token = "${process.env['TF_VAR_digitalocean_token']}"`,
          `digitalocean_region = "${process.env['TF_VAR_digitalocean_region']}"`,
          `cloudflare_api_token = "${cloudflareTokenValue}"`,
          `cloudflare_zone_id = "${cloudflareZoneId}"`
        );
        break;
      case 'hetzner': {
        /** Hetzner Cloud / Object Storage location slugs (e.g. fsn1, hel1) — not valid AWS region names for the Terraform AWS provider. */
        const hetznerObjectStorageLocationSlug = /^[a-z]{3}\d$/;
        let objectStorageLocation = (process.env['TF_VAR_object_storage_location'] ?? '').trim();
        let resolvedObjectStorageRegion =
          process.env['TF_VAR_object_storage_region']?.trim() || 'eu-central-1';

        if (hetznerObjectStorageLocationSlug.test(resolvedObjectStorageRegion)) {
          const mistakenSlug = resolvedObjectStorageRegion;
          if (!objectStorageLocation) {
            objectStorageLocation = mistakenSlug;
          }
          resolvedObjectStorageRegion = 'eu-central-1';
          console.log(
            chalk.yellow(
              `⚠️  TF_VAR_object_storage_region was "${mistakenSlug}" (a Hetzner location, not an AWS region). ` +
                `Using object_storage_region=${resolvedObjectStorageRegion} for the S3-compatible AWS provider` +
                (objectStorageLocation ? ` and object_storage_location=${objectStorageLocation}.` : '.') +
                ` Set TF_VAR_object_storage_location for the bucket endpoint and TF_VAR_object_storage_region=eu-central-1 (see env.hetzner.example).`
            )
          );
        }

        vars.push(
          `hcloud_token = "${getHetznerToken() ?? ''}"`,
          `hetzner_location = "${getHetznerLocation() ?? ''}"`,
          `object_storage_s3_endpoint = "${process.env['TF_VAR_object_storage_s3_endpoint'] ?? ''}"`,
          `object_storage_location = "${objectStorageLocation}"`,
          `object_storage_region = "${resolvedObjectStorageRegion}"`,
          `object_storage_access_key = "${process.env['TF_VAR_object_storage_access_key'] ?? ''}"`,
          `object_storage_secret_key = "${process.env['TF_VAR_object_storage_secret_key'] ?? ''}"`,
          `cloudflare_api_token = "${cloudflareTokenValue}"`,
          `cloudflare_zone_id = "${cloudflareZoneId}"`
        );
        break;
      }
    }
    
    return vars;
  }





  /**
   * Refuse when this environment's domains are served by another deployed environment of the
   * project (local Terraform state, deployment records, or their resolved config) or by live DNS
   * records this environment's state does not manage. Only --allow-shared-domains bypasses it.
   */
  private async enforceDomainOwnership(options: DeployOptions): Promise<void> {
    const workspaceRoot = getInfrastructureWorkspaceRoot();
    const { config } = await findInfrastructureConfig({
      projectRoot: workspaceRoot,
      environment: options.environment,
    });
    const configured: unknown = config?.infrastructure?.networking?.domains;
    const domains = Array.isArray(configured)
      ? configured.filter((d): d is string => typeof d === 'string' && d.trim() !== '')
      : [];
    this.deployDomains = domains;
    if (domains.length === 0) {
      return;
    }

    console.log(chalk.blue('🔒 Checking domain ownership across environments...'));
    const stateRecords = await collectStateDnsRecords(getBoundaryDir());

    const claims = await collectSiblingDomainClaims({
      workspaceRoot,
      environment: options.environment,
      stateRecords,
      deployedEnvironments: await this.getDeployedEnvironments(options.project),
      onConfigError: (env, error) =>
        console.log(
          chalk.yellow(
            `⚠️  Could not resolve config for environment '${env}': ${error instanceof Error ? error.message : String(error)}`
          )
        ),
    });
    const overlaps = findDomainOverlaps(domains, claims);

    let foreign: ForeignDnsRecord[] = [];
    if (!options.generateOnly) {
      foreign = await this.findForeignLiveRecords(options, domains, stateRecords);
    }

    if (overlaps.length === 0 && foreign.length === 0) {
      console.log(chalk.green('✅ No other environment serves these domains'));
      return;
    }

    const color = options.allowSharedDomains ? chalk.yellow : chalk.red;
    console.log('');
    console.log(color.bold('────────────────────────────────────────────────────────────'));
    console.log(color.bold(`⚠️  Domains for '${options.environment}' are already served elsewhere:`));
    for (const o of overlaps) {
      console.log(color(`   • ${o.domain} — environment '${o.environment}' (${o.source})`));
    }
    for (const r of foreign) {
      const owner = r.ownerEnvironment
        ? `environment '${r.ownerEnvironment}'`
        : 'a record no local Terraform state manages (another machine, or created outside boundary-cli)';
      console.log(color(`   • ${r.domain} → ${r.value} — ${owner}`));
    }
    console.log(
      color(
        '   Deploying would add a second A record, splitting traffic between both servers.'
      )
    );

    if (!options.allowSharedDomains) {
      const override = `infra.${options.environment}.json`;
      console.log(
        chalk.yellow(
          `   Give '${options.environment}' its own domains in ${override}, e.g. a "vars" override used by\n` +
            '   "domains": ["api.{{vars.domain}}"] in infra.json.'
        )
      );
      console.log(
        chalk.yellow('   To share the domains intentionally, re-run with --allow-shared-domains.')
      );
      console.log(color.bold('────────────────────────────────────────────────────────────'));
      throw new Error(
        `Refusing to deploy '${options.environment}': its domains overlap another deployment (use --allow-shared-domains to override)`
      );
    }

    console.log(
      chalk.yellow('   --allow-shared-domains: continuing. Existing records will not be modified or removed.')
    );
    console.log(color.bold('────────────────────────────────────────────────────────────'));
    this.sharedDnsRecords = foreign;
  }

  /** Environments of this project with a `deployed` row, plus the domains recorded on it. */
  private async getDeployedEnvironments(project: string): Promise<DeployedEnvironment[]> {
    try {
      const rows = await db
        .select({ environment: environments.name, deploymentConfig: deployments.deploymentConfig })
        .from(deployments)
        .innerJoin(projects, eq(deployments.projectId, projects.id))
        .innerJoin(environments, eq(deployments.environmentId, environments.id))
        .where(and(eq(projects.name, project), eq(deployments.status, 'deployed')));

      return rows.map((row) => {
        let cfg: unknown = row.deploymentConfig;
        if (typeof cfg === 'string') {
          try {
            cfg = JSON.parse(cfg);
          } catch {
            cfg = undefined;
          }
        }
        const domains = (cfg as { domains?: unknown } | undefined)?.domains;
        return {
          environment: row.environment,
          domains: Array.isArray(domains) ? domains.filter((d): d is string => typeof d === 'string') : undefined,
        };
      });
    } catch (error) {
      logger.warn('Could not read deployments for domain ownership check', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Live Cloudflare A records for `domains` that this environment's Terraform state does not
   * manage. Fails closed for real deploys: if ownership cannot be verified, the deploy stops.
   */
  private async findForeignLiveRecords(
    options: DeployOptions,
    domains: string[],
    stateRecords: Awaited<ReturnType<typeof collectStateDnsRecords>>
  ): Promise<ForeignDnsRecord[]> {
    const live: LiveDnsRecord[] = [];
    try {
      const { CloudflareDNSProvider } = await import('../providers/cloudflare');
      const provider = new CloudflareDNSProvider(process.env['TF_VAR_cloudflare_zone_id']);
      for (const domain of domains) {
        for (const record of await provider.getRecords(domain)) {
          live.push({ id: record.id, domain: record.domain, value: record.value });
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (options.dryRun) {
        console.log(chalk.yellow(`⚠️  Skipping live DNS ownership check (dry run): ${msg}`));
        return [];
      }
      if (options.allowSharedDomains) {
        console.log(chalk.yellow(`⚠️  Could not check live DNS ownership: ${msg}`));
        return [];
      }
      throw new Error(
        `Could not verify that ${domains.join(', ')} are not served by another deployment: ${msg}. ` +
          'Fix Cloudflare credentials, or re-run with --allow-shared-domains to skip this check.'
      );
    }
    return findForeignRecords(live, options.environment, stateRecords);
  }

  private async checkDnsRecords(options: DeployOptions): Promise<boolean> {
    console.log(chalk.blue('🌐 Checking DNS records for deployment...'));

    // Resolved from infra config by enforceDomainOwnership, which runs first.
    const domains = this.deployDomains;
    if (domains.length === 0) {
      console.log(chalk.yellow('⚠️  No domains configured, skipping DNS checks'));
      return false;
    }
    const dnsProvider = 'cloudflare';

    console.log(chalk.blue(`ℹ️  Checking DNS records for domains: ${domains.join(', ')}`));

    try {
      const dnsCheckResult = await this.performDnsCheck(dnsProvider, domains, options.environment);
      
      if (dnsCheckResult.conflict_count > 0 && this.sharedDnsRecords.length > 0) {
        // remove_all / update_all would delete or repoint the other deployment's records.
        console.log(
          chalk.yellow(
            `⚠️  Found ${dnsCheckResult.conflict_count} DNS conflicts involving records owned by other deployments — leaving them unchanged`
          )
        );
        return false;
      }

      if (dnsCheckResult.conflict_count > 0) {
        console.log(chalk.yellow(`⚠️  Found ${dnsCheckResult.conflict_count} DNS conflicts`));
        
        // Display conflicts
        console.log(chalk.blue('\n📋 DNS Conflicts Found:'));
        for (const conflict of dnsCheckResult.conflicts) {
          console.log(`  Domain: ${conflict.domain} | IPs: ${conflict.unique_ips.join(', ')} | Records: ${conflict.record_count}`);
        }

        if (options.dryRun || options.generateOnly) {
          console.log(chalk.yellow('   Not resolving in a dry run; a real deploy asks how to resolve these.'));
          return false;
        }
        if (!process.stdin.isTTY) {
          console.log(
            chalk.yellow('   Not a terminal: leaving these records unchanged. Use `boundary-cli dns resolve-conflicts` to fix them.')
          );
          return false;
        }
        
        // Ask user how to handle conflicts
        const strategy = await this.promptDnsConflictResolution();
        if (strategy === 'exit') {
          console.log(chalk.yellow('Exiting due to DNS conflicts'));
          process.exit(0);
        }
        
        // Store DNS information for post-deployment
        this.dnsConflictInfo = {
          provider: dnsProvider,
          domains: domains.join(','),
          strategy,
          conflictsFound: true
        };
        
        return true;
      } else {
        console.log(chalk.green('✅ No DNS conflicts found'));
        return false;
      }
    } catch (error) {
      console.log(chalk.yellow(`⚠️  Failed to check DNS records: ${error}`));
      console.log(chalk.yellow('Continuing with deployment...'));
      return false;
    }
  }

  private async performDnsCheck(provider: string, domains: string[], environment: string): Promise<DNSCheckResult> {
    const { DNSManager } = await import('../services/dns-manager');

    const dnsManager = new DNSManager({
      provider: provider as any,
      domains,
      zoneId: process.env['TF_VAR_cloudflare_zone_id'],
      environment,
      workspaceRoot: getInfrastructureWorkspaceRoot()
    });

    // Errors reach checkDnsRecords, which reports them instead of "No DNS conflicts found".
    return dnsManager.checkDNSRecords();
  }

  private async promptDnsConflictResolution(): Promise<ConflictResolutionStrategy | 'exit'> {
    const { choice } = await inquirer.prompt([
      {
        type: 'list',
        name: 'choice',
        message: 'Choose DNS conflict resolution strategy:',
        choices: [
          { name: 'Remove all existing A records', value: 'remove_all' },
          { name: 'Replace all with new deployment IP (after deployment)', value: 'replace_all' },
          { name: 'Keep first record, remove others', value: 'keep_first' },
          { name: 'Update all records to new deployment IP (after deployment)', value: 'update_all' },
          { name: 'Exit without changes', value: 'exit' }
        ]
      }
    ]);
    
    if (choice !== 'exit') {
      console.log(chalk.blue(`ℹ️  Selected: ${choice}`));
    }
    
    return choice;
  }

  /**
   * Shown after `terraform plan` so the user can review proposed changes before apply.
   * `--force` skips this prompt (apply runs immediately after plan).
   */
  private async confirmApplyAfterPlan(options: DeployOptions): Promise<boolean> {
    console.log('');
    console.log(chalk.cyan.bold('────────────────────────────────────────────────────────────'));
    console.log(
      chalk.cyan(
        'The output above is the Terraform plan: what would change to match your generated config.'
      )
    );
    console.log(
      chalk.cyan(
        'That usually adds or updates resources; it can also replace or destroy resources if the plan says so.'
      )
    );
    console.log(
      chalk.cyan(
        `Saying yes runs: terraform apply on the saved plan in ${path.resolve(options.workingDir ?? '.')}`
      )
    );
    console.log(chalk.cyan.bold('────────────────────────────────────────────────────────────'));
    console.log('');

    const { confirm } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: `Apply this plan to ${options.project} on ${options.provider} (${options.environment})?`,
        default: false
      }
    ]);

    return confirm;
  }

  /**
   * Find compute instances / volumes the saved plan would replace or destroy.
   * Throws if the plan cannot be read, so an unreadable plan never bypasses the guard.
   */
  private async inspectPlan(
    workingDir: string
  ): Promise<{ destructiveChanges: DestructiveChange[]; migration: MigrationClassification; createsServer: boolean }> {
    let stdout: string;
    try {
      ({ stdout } = await execAsync('terraform show -json tfplan', {
        cwd: workingDir,
        env: process.env,
        maxBuffer: 50 * 1024 * 1024
      }));
    } catch (error) {
      throw new Error(
        `Could not inspect terraform plan for destructive changes: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const plan = JSON.parse(stdout) as unknown;
    return {
      destructiveChanges: findDestructiveChanges(plan),
      migration: classifyMigration(plan),
      createsServer: createsInstance(plan),
    };
  }

  /**
   * Warn about in-place resizes (reboot, one-way disk growth), and refuse changes that would leave
   * data behind when `lifecycle.migrate` says where it lives: those go through `boundary-cli migrate`.
   * Returns true when the user chose to run a resize through `boundary-cli migrate` instead.
   */
  private async checkMigrationNeeds(migration: MigrationClassification, options: DeployOptions): Promise<boolean> {
    if (migration.resize) {
      const r = migration.resize;
      const blocker = resizeBlocker(r);
      if (blocker) {
        throw new Error(blocker);
      }
      console.log('');
      console.log(chalk.yellow.bold(`⚠️  This plan resizes ${r.address}: ${r.attribute} ${r.from} → ${r.to}`));
      console.log(chalk.yellow('   The provider powers the server off and on to resize it; expect downtime.'));
      if (r.type === 'vultr_instance') {
        console.log(chalk.yellow('   Vultr plans can only be upgraded, so this cannot be reversed later.'));
      } else {
        console.log(
          chalk.yellow(
            '   The root disk keeps its size unless compute.grow_disk is true; a grown disk blocks moving back to a smaller size.'
          )
        );
      }
      console.log(chalk.yellow(`   \`boundary-cli migrate ${options.environment} ${options.provider}\` snapshots first and stops/starts your app around it.`));
      console.log('');
    }

    const { config } = await findInfrastructureConfig({
      projectRoot: getInfrastructureWorkspaceRoot(),
      environment: options.environment,
    });
    const migrate = extractLifecycleMigrateFromConfig(config);
    if (await this.offerMigrate(migration, migrate.move_to_volume, options)) return true;

    if (options.allowReplace) return false;
    const needsMigrate =
      (migration.kind === 'add-volume' && migrate.move_to_volume.length > 0) ||
      (migration.kind === 'replace-instance' && migrate.data_paths.length > 0);
    if (needsMigrate) {
      throw new Error(
        `This plan is a ${migration.kind} change and lifecycle.migrate lists data to move. ` +
          `Run \`boundary-cli migrate ${options.environment} ${options.provider}\` instead, ` +
          'or pass --allow-replace to apply it without moving data.'
      );
    }
    return false;
  }

  /**
   * For a plan whose only server changes are a resize or a new volume, ask whether to run it
   * through migrate. Only at a terminal, and not with --force, --dry-run or --generate-only.
   */
  private async offerMigrate(
    migration: MigrationClassification,
    moveToVolume: string[],
    options: DeployOptions
  ): Promise<boolean> {
    const migratable = (migration.kind === 'resize' || migration.kind === 'add-volume') && migration.unplaced.length === 0;
    if (!migratable || options.dryRun || options.generateOnly || options.force || !process.stdin.isTTY) {
      return false;
    }
    if (!['vultr', 'hetzner', 'digitalocean', 'scaleway'].includes(options.provider)) return false;
    const what =
      migration.kind === 'resize'
        ? 'Run this resize through `boundary-cli migrate` instead? It snapshots the server, stops the app, resizes, then starts the app and checks it.'
        : `Add this volume through \`boundary-cli migrate\` instead? It snapshots the server${migration.resize ? ', resizes it first' : ''}, ` +
          `creates, attaches and mounts the volume${moveToVolume.length > 0 ? `, and moves ${moveToVolume.join(', ')} onto it` : ''}, ` +
          'stopping and checking the app around each step that needs it.';
    const { useMigrate } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'useMigrate',
        message: `${what} Other changes in this plan are left for a deploy afterwards.`,
        default: true,
      },
    ]);
    return useMigrate === true;
  }

  private printDestructiveChangesWarning(changes: DestructiveChange[], options: DeployOptions): void {
    console.log('');
    console.log(chalk.red.bold('────────────────────────────────────────────────────────────'));
    console.log(chalk.red.bold('⚠️  This plan DESTROYS stateful infrastructure:'));
    for (const c of changes) {
      const verb = c.kind === 'replace' ? 'REPLACE (destroy + recreate)' : 'DESTROY';
      const why = c.replaceAttributes.length > 0 ? ` — forced by: ${c.replaceAttributes.join(', ')}` : '';
      console.log(chalk.red(`   • ${c.address}: ${verb}${why}`));
    }
    console.log(chalk.red('   The server gets a new IP and its local disk / volume data is lost.'));
    const bootTimeDrift = changes.some((c) =>
      c.replaceAttributes.some((a) => /^(user_data|os_id|image|ssh_keys|ssh_key_ids)\b/.test(a))
    );
    if (bootTimeDrift) {
      console.log(
        chalk.yellow(
          '   user_data only runs on first boot. To keep the existing instance, set "preserve_instance": true under infrastructure.compute.'
        )
      );
    }
    if (!options.allowReplace && !options.dryRun) {
      console.log(chalk.yellow('   Re-run with --allow-replace to apply this intentionally.'));
    }
    console.log(chalk.red.bold('────────────────────────────────────────────────────────────'));
    console.log('');
  }

  /** Interactive guard for destructive plans: the user must type the environment name. */
  private async confirmDestructiveApply(options: DeployOptions): Promise<boolean> {
    const { typed } = await inquirer.prompt([
      {
        type: 'input',
        name: 'typed',
        message: `Type the environment name (${options.environment}) to replace/destroy these resources, or anything else to cancel:`
      }
    ]);
    return typeof typed === 'string' && typed.trim() === options.environment;
  }

  /**
   * A deploy that didn't create a server shipped no code: the server keeps what it cloned at its
   * first boot. Its record goes, so it can't stand in for the commit the server really runs.
   */
  private endDeployRecord(record: DeployRecorder | undefined, outcome: 'success' | 'failure'): void {
    if (this.planCreatesServer === true) record?.finish(outcome);
    else record?.discard();
  }

  /**
   * Starts this deploy's record in boundary.db with the github-clone branch head as its commit.
   * Never throws: a config or git problem records no commit, and a write problem only warns.
   */
  private async startDeployRecord(options: DeployOptions): Promise<DeployRecorder> {
    const workspaceRoot = getInfrastructureWorkspaceRoot();
    let resolved: ResolvedSha;
    try {
      const { config } = await findInfrastructureConfig({ projectRoot: workspaceRoot, environment: options.environment });
      resolved = await resolveShippedSha(shaInputsFromConfig(config, 'deploy'), workspaceRoot);
    } catch (error) {
      resolved = { sha: null, ref: null, shaSource: null, onRemote: null, repo: null, warnings: [] };
      resolved.warnings.push(`could not resolve the deployed commit: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const warning of resolved.warnings) {
      console.log(chalk.yellow(`  Warning: ${warning}`));
    }
    return startDeployRecord({
      dbPath: getBoundaryDbPath(),
      project: options.project,
      environment: options.environment,
      provider: options.provider,
      command: 'deploy',
      resolved,
    });
  }

  private async createDeploymentRecord(options: DeployOptions): Promise<string> {
    const deploymentId = generateId();
    
    // Get project ID
    const projectRow = await db.select().from(projects).where(eq(projects.name, options.project));
    if (projectRow.length === 0) {
      throw new Error(`Project '${options.project}' not found in database`);
    }
    const projectId = projectRow[0]?.id;
    if (!projectId) {
      throw new Error(`Project '${options.project}' has no valid ID in database`);
    }
    
    const environmentId = await findOrCreateEnvironmentId(projectId, options.environment);
    
    await db.insert(deployments).values({
      id: deploymentId,
      projectId: projectId,
      environmentId: environmentId,
      provider: options.provider,
      status: 'pending',
      deploymentConfig: JSON.stringify({ ...options, domains: this.deployDomains }),
      startedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date()
    });
    
    logger.info(`Created deployment record: ${deploymentId}`);
    return deploymentId;
  }

  private async executeDeployment(options: DeployOptions, deploymentId: string | null): Promise<void> {
    if (options.generateOnly) {
      const abs = path.resolve(options.workingDir!);
      console.log(chalk.green.bold('\n✅ Terraform configuration generated (--generate-only).'));
      console.log(chalk.blue(`   Output: ${abs}`));
      console.log(
        chalk.gray('   Skipped terraform init/plan/apply. Run import-state or terraform there when ready.')
      );
      return;
    }

    console.log(chalk.blue.bold('\n🔧 Executing deployment...'));

    // Update status to deploying (only if deployment record exists)
    if (deploymentId) {
      await this.updateDeploymentStatus(deploymentId, 'deploying');
    }

    const workingDir = options.workingDir!;
    let preInitStateResourceCount = 0;

    try {
      try {
        const stPath = path.join(workingDir, 'terraform.tfstate');
        const stateExists = await fs.pathExists(stPath);
        if (stateExists) {
          const raw = await fs.readFile(stPath, 'utf8');
          const parsed = JSON.parse(raw) as { resources?: unknown[] };
          preInitStateResourceCount = Array.isArray(parsed.resources) ? parsed.resources.length : 0;
        }
      } catch {
        /* ignore */
      }

      // Initialize Terraform (-reconfigure: pick up backend changes, e.g. after removing legacy backend.tf)
      console.log(chalk.blue('  📝 Initializing Terraform...'));
      await this.runTerraformCommand(workingDir, ['init', '-reconfigure', '-upgrade', '-input=false']);

      const rootStatePath = path.join(workingDir, 'terraform.tfstate');
      const backendMetaPath = path.join(workingDir, '.terraform', 'terraform.tfstate');
      if (!(await fs.pathExists(rootStatePath)) && (await fs.pathExists(backendMetaPath))) {
        console.log(
          chalk.yellow(
            '  ℹ️  No resource state file yet: `./terraform.tfstate` in this directory is missing.\n' +
              '     `terraform state list` reads that file (see `backend.tf` path). The JSON under `.terraform/terraform.tfstate` is only **backend metadata**, not resource instances.\n' +
              '     To track existing cloud resources, run `boundary-cli import-state …` from the repo root; otherwise the plan will show all resources as new.'
          )
        );
      }

      let stateListCount = 0;
      try {
        const { stdout } = await execAsync('terraform state list', {
          cwd: workingDir,
          env: process.env,
          maxBuffer: 10 * 1024 * 1024
        });
        const lines = stdout.trim() ? stdout.trim().split('\n').filter(Boolean) : [];
        stateListCount = lines.length;
      } catch {
        /* ignore (no state yet) */
      }

      if (stateListCount === 0 && preInitStateResourceCount > 0) {
        console.log(
          chalk.red.bold(
            '  ⚠️  terraform.tfstate on disk lists resources but `terraform state list` is empty — backend metadata may be wrong.'
          )
        );
        console.log(
          chalk.yellow(
            `  Fix: cd ${workingDir} && rm -rf .terraform && terraform init -reconfigure -upgrade`
          )
        );
      }
      
      // Plan Terraform deployment (output shown so user can review before confirming apply)
      console.log(chalk.blue('  🔍 Planning Terraform deployment...'));
      await this.runTerraformCommand(workingDir, ['plan', '-out=tfplan']);

      const { destructiveChanges, migration, createsServer } = await this.inspectPlan(workingDir);
      this.planCreatesServer = createsServer;
      if (destructiveChanges.length > 0) {
        this.printDestructiveChangesWarning(destructiveChanges, options);
      }
      if (await this.checkMigrationNeeds(migration, options)) {
        this.handedToMigrate = true;
        if (deploymentId) {
          await this.updateDeploymentStatus(deploymentId, 'failed');
        }
        throw new DeploymentCancelledError('Handed to boundary-cli migrate');
      }

      if (options.dryRun) {
        console.log(chalk.yellow('  ⚠️  DRY RUN - Skipping apply and confirmation'));
        console.log(chalk.blue('  ℹ️  To apply later: cd', workingDir, '&& terraform apply tfplan'));
        return;
      }

      let replaceConfirmed = false;
      if (destructiveChanges.length > 0 && !options.allowReplace) {
        if (options.force || !process.stdin.isTTY) {
          throw new Error(
            'Plan replaces or destroys a compute instance or volume. Refusing to apply without --allow-replace.'
          );
        }
        replaceConfirmed = await this.confirmDestructiveApply(options);
        if (!replaceConfirmed) {
          console.log(chalk.yellow('⚠️  Apply cancelled — no infrastructure changes were made.'));
          if (deploymentId) {
            await this.updateDeploymentStatus(deploymentId, 'failed');
          }
          throw new DeploymentCancelledError();
        }
      }

      if (!options.force && !replaceConfirmed) {
        const confirmed = await this.confirmApplyAfterPlan(options);
        if (!confirmed) {
          console.log(chalk.yellow('⚠️  Apply cancelled — no infrastructure changes were made. The tfplan file is kept; run terraform apply tfplan in the deployment directory when ready.'));
          if (deploymentId) {
            await this.updateDeploymentStatus(deploymentId, 'failed');
          }
          throw new DeploymentCancelledError();
        }
      }

      // Apply Terraform configuration
      console.log(chalk.blue('  🚀 Applying Terraform configuration...'));
      await this.runTerraformCommand(workingDir, ['apply', 'tfplan']);

      await this.persistTerraformRemoteIdsFromState(options);
      
      // Show outputs
      console.log(chalk.blue('  📊 Deployment outputs:'));
      await this.runTerraformCommand(workingDir, ['output']);
      
      console.log(chalk.green('  ✅ Infrastructure deployed successfully'));
      
      // Update status to deployed after successful Terraform execution
      if (deploymentId) {
        let ipAddress: string | undefined;
        try {
          ipAddress = await resolvePublicIp(workingDir);
        } catch {
          // IP may be unavailable briefly; status still marks deployed
        }
        await this.updateDeploymentStatus(deploymentId, 'deployed', ipAddress);
      }
      
    } catch (error) {
      const userCancelled = error instanceof DeploymentCancelledError;
      if (deploymentId && !userCancelled) {
        await this.updateDeploymentStatus(deploymentId, 'failed');
      }

      if (!options.dryRun && options.workingDir && !userCancelled) {
        try {
          console.log(chalk.blue('🧹 Cleaning up failed deployment artifacts...'));
          await this.cleanupFailedDeployment(options.workingDir);
        } catch (cleanupError) {
          console.log(chalk.yellow(`⚠️  Failed to clean up deployment artifacts: ${cleanupError}`));
        }
      }

      throw error;
    }
  }

  /** Persist terraform address → remote id from `terraform show -json` for import recovery. */
  private async persistTerraformRemoteIdsFromState(options: DeployOptions): Promise<void> {
    if (process.env['SKIP_DB_INIT']) {
      return;
    }
    try {
      const workingDir = options.workingDir!;
      const { stdout } = await execAsync('terraform show -json', {
        cwd: workingDir,
        env: process.env,
        maxBuffer: 50 * 1024 * 1024
      });
      const json = JSON.parse(stdout) as unknown;
      await recordStateInLedger(
        { project: options.project, environment: options.environment, provider: options.provider },
        json
      );
      const ids = extractResourceIdsFromTerraformShowJson(json);
      if (ids.length === 0) {
        return;
      }
      await replaceTerraformRemoteIds(
        options.project,
        options.environment,
        options.provider,
        ids.map(({ address, id }) => ({
          terraformAddress: address,
          remoteId: id,
          source: 'state' as const
        }))
      );
      console.log(chalk.blue(`  💾 Stored ${ids.length} Terraform resource ID(s) in database`));
    } catch (error) {
      console.log(
        chalk.yellow(
          `  ⚠️  Could not persist Terraform resource IDs to database: ${error instanceof Error ? error.message : String(error)}`
        )
      );
    }
  }

  private async runTerraformCommand(workingDir: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('terraform', args, {
        cwd: workingDir,
        stdio: ['inherit', childStdout(), 'inherit'],
        env: process.env
      });
      trackChild(child);
      
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Terraform command failed with exit code ${code}`));
        }
      });
      
      child.on('error', (error) => {
        reject(new Error(`Failed to start Terraform command: ${error.message}`));
      });
    });
  }



  private async updateDnsRecords(options: DeployOptions): Promise<void> {
    if (!this.dnsConflictInfo?.conflictsFound) {
      console.log(chalk.blue('ℹ️  No DNS conflicts to resolve'));
      return;
    }
    
    console.log(chalk.blue('🌐 Updating DNS records to point to new deployment...'));
    
    try {
      // Get the public IP from Terraform output
      const workingDir = options.workingDir!;
      const { stdout } = await execAsync('terraform output -raw public_ip', {
        cwd: workingDir,
        env: process.env
      });
      
      const publicIp = stdout.trim();
      if (!publicIp) {
        throw new Error('Could not retrieve public IP for DNS update');
      }
      
      // Update DNS records using DNS manager
      const { DNSManager } = await import('../services/dns-manager');
      
      const dnsManager = new DNSManager({
        provider: this.dnsConflictInfo.provider as any,
        domains: this.dnsConflictInfo.domains.split(','),
        zoneId: process.env['TF_VAR_cloudflare_zone_id'],
        environment: options.environment,
        workspaceRoot: getInfrastructureWorkspaceRoot()
      });
      
      // Get the actual DNS records and conflicts for resolution
      const dnsCheckResult = await dnsManager.checkDNSRecords();
      
      if (dnsCheckResult.conflict_count > 0) {
        const conflicts = detectConflicts(await dnsManager.getRecords());
        await dnsManager.resolveConflicts(conflicts, this.dnsConflictInfo.strategy, publicIp);
      } else {
        // Just update the records to the new IP
        await dnsManager.updateDNSRecords(publicIp);
      }
      
      console.log(chalk.green('✅ Successfully updated DNS records'));
      
    } catch (error) {
      console.log(chalk.red(`❌ Failed to update DNS records: ${error}`));
    }
  }

  /**
   * Push initialization.files to a new server's staging directory once its user_data gate asks
   * for them. The gate holds back BOUNDARY-CUSTOM until then, so this must run before cloud-init
   * monitoring.
   */
  private async deliverBootFiles(options: DeployOptions): Promise<void> {
    if (this.bootFiles.length === 0) {
      return;
    }
    console.log(chalk.blue.bold(`\n📦 Delivering ${this.bootFiles.length} local file(s) over SSH...`));
    const publicIp = await resolvePublicIp(options.workingDir!);
    const { envVars } = await loadUserDataEnvVars(
      options.project,
      options.environment,
      options.provider,
      getInfrastructureWorkspaceRoot()
    );
    const candidates = buildUserCandidates(undefined, envVars);
    const { outcome, user } = await waitAndDeliverBootFiles({
      files: this.bootFiles,
      host: publicIp,
      candidates,
      environment: options.environment,
      opts: {
        identity: resolveIdentity(undefined),
        batchMode: true,
        connectTimeout: 10,
        // Same as postflight: a replaced server often reuses an IP with a different host key.
        extraOptions: ['StrictHostKeyChecking=no'],
      },
      log: (message) => console.log(chalk.blue(`  ⏳ ${message}`)),
    });
    if (outcome === 'delivered') {
      console.log(chalk.green(`  ✅ Files staged as ${user}; the server installs them and continues booting`));
    } else if (outcome === 'already-delivered') {
      console.log(chalk.green('  ✅ The server already has its files'));
    } else {
      console.log(
        chalk.yellow(
          `  ⚠️  ${publicIp} isn't waiting for files (this apply didn't create it); nothing pushed. ` +
            `To update files on it, run: boundary-cli sync-files ${options.environment} ${options.provider}`
        )
      );
    }
  }

  private async runPostflightChecks(options: DeployOptions, deploymentId: string | null): Promise<void> {
    console.log(chalk.blue.bold('\n🔍 Running post-flight checks...'));
    
    try {
      const publicIp = await resolvePublicIp(options.workingDir!);
      console.log(chalk.blue(`ℹ️  Server public IP: ${publicIp}`));

      // Key auth only: the ssh-keys module turns password logins off, including root's.
      // sudo_username first, as update and sync-files do, then root and ubuntu.
      const { envVars } = await loadUserDataEnvVars(
        options.project,
        options.environment,
        options.provider,
        getInfrastructureWorkspaceRoot()
      );
      const usernames = buildUserCandidates(undefined, envVars);
      let connectedUsername: string | null = null;

      for (const username of usernames) {
        try {
          console.log(chalk.blue(`  🔌 Trying SSH connection as ${username}...`));
          await this.waitForSsh(publicIp, username);
          connectedUsername = username;
          console.log(chalk.green(`  ✅ SSH connection established as ${username}`));
          break;
        } catch (error) {
          console.log(chalk.yellow(`  ⚠️  SSH connection failed as ${username}: ${error}`));
        }
      }

      if (!connectedUsername) {
        throw new Error(`SSH connection failed for all usernames: ${usernames.join(', ')}`);
      }

      console.log(chalk.blue('  📊 Monitoring cloud-init process...'));
      await this.monitorCloudInit(publicIp, connectedUsername);

      console.log(chalk.green('  ✅ All post-flight checks passed'));
    } catch (error) {
      console.log(chalk.red(`❌ Post-flight checks failed: ${error}`));
      throw error;
    }
  }

  private async waitForSsh(ip: string, username: string): Promise<void> {
    const timeout = 300; // 5 minutes
    const interval = 10; // Check every 10 seconds
    const maxAttempts = timeout / interval;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await execAsync(`ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=no -o BatchMode=yes ${username}@${ip} "echo 'SSH connection test'"`);
        console.log(chalk.green('  ✅ SSH connection established'));
        return;
      } catch {
        if (attempt < maxAttempts) {
          console.log(chalk.blue(`  ⏳ SSH not ready yet (attempt ${attempt}/${maxAttempts}). Waiting ${interval} seconds...`));
          await this.delay(interval * 1000);
        } else {
          throw new Error(`SSH connection failed after ${timeout} seconds`);
        }
      }
    }
  }

  private async monitorCloudInit(ip: string, username: string): Promise<void> {
    const timeout = 1800; // 30 minutes
    const interval = 30; // Check every 30 seconds
    const maxAttempts = timeout / interval;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const sshCommand = `ssh -o ConnectTimeout=10 -o StrictHostKeyChecking=no -o BatchMode=yes ${username}@${ip}`;

        const execStart = Date.now();
        const { stdout } = await execAsync(`${sshCommand} "cloud-init status"`);
        const execDuration = Date.now() - execStart;
        const status = stdout.trim();

        console.log(chalk.blue(`  📊 Cloud-init status: ${status} (attempt ${attempt}/${maxAttempts})`));
        
        if (status === 'status: done') {
          // Check for completion message
          const { stdout: completionCheck } = await execAsync(
            `${sshCommand} "grep -i 'completed successfully\|user data script completed\|deployment completed' /var/log/cloud-init-output.log /var/log/startup.log 2>/dev/null | tail -1"`
          );
          
          if (completionCheck.trim()) {
            console.log(chalk.green('  ✅ Cloud-init completed successfully'));
            console.log(chalk.blue(`  📝 Completion message: ${completionCheck.trim()}`));
            return;
          }
          
          // Check for errors
          const { stdout: errorCheck } = await execAsync(
            `${sshCommand} "grep -i 'error\|failed\|fatal' /var/log/cloud-init-output.log /var/log/startup.log 2>/dev/null | tail -5"`
          );
          
          if (errorCheck.trim()) {
            throw new Error(`Cloud-init completed but with errors: ${errorCheck.trim()}`);
          }
          
          console.log(chalk.green('  ✅ Cloud-init completed successfully'));
          return;
        } else if (status === 'status: error') {
          throw new Error('Cloud-init failed with status: error');
        }
        
        if (attempt < maxAttempts) {
          await this.delay(interval * 1000);
        } else {
          throw new Error(`Post-flight checks timed out after ${timeout} seconds`);
        }
      } catch (error) {
        if (attempt === maxAttempts) {
          throw error;
        }
        await this.delay(interval * 1000);
      }
    }
  }

  private async updateDeploymentStatus(
    deploymentId: string,
    status: string,
    ipAddress?: string
  ): Promise<void> {
    const updateData: Record<string, unknown> = { 
      status,
      updatedAt: new Date()
    };
    
    if (status === 'deployed' || status === 'failed') {
      updateData['completedAt'] = new Date();
    }

    if (ipAddress) {
      updateData['ipAddress'] = ipAddress;
    }
    
    await db.update(deployments)
      .set(updateData)
      .where(eq(deployments.id, deploymentId));
    
    logger.info(`Updated deployment ${deploymentId} status to ${status}`);
  }

  /**
   * Non-fatal Mailgun allowlist sync. Failures are logged; use `boundary-cli email sync` to repair.
   */
  private async syncEmailAllowlist(
    options: DeployOptions,
    deploymentId: string | null
  ): Promise<void> {
    try {
      console.log(chalk.blue('📧 Syncing Mailgun IP allowlist (if configured)...'));
      const result = await syncMailgunIpAllowlist({
        project: options.project,
        environment: options.environment,
        cloudProvider: options.provider,
        workingDir: options.workingDir!,
      });
      if (result.skipped) {
        logger.info('Mailgun allowlist sync skipped', { reason: result.reason });
        return;
      }
      if (deploymentId && result.currentIp) {
        await this.updateDeploymentStatus(deploymentId, 'deployed', result.currentIp);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        chalk.yellow(
          `⚠️  Mailgun allowlist sync failed (infrastructure is up): ${message}`
        )
      );
      console.log(
        chalk.yellow(
          '   Repair with: boundary-cli email sync <environment> [provider]'
        )
      );
      logger.warn('Mailgun allowlist sync failed', { error: message });
    }
  }

  private async checkExistingDeployments(options: DeployOptions): Promise<void> {
    console.log(chalk.blue('🔍 Checking for existing deployments...'));

    try {
      // Get project ID
      const projectRow = await db.select().from(projects).where(eq(projects.name, options.project));
      if (projectRow.length === 0) {
        // Project not found, no existing deployments to check
        return;
      }
      const projectId = projectRow[0]?.id;
      if (!projectId) {
        return;
      }

      // Get environment ID
      const environmentRow = await db.select()
        .from(environments)
        .where(and(eq(environments.name, options.environment), eq(environments.projectId, projectId)));
      if (environmentRow.length === 0) {
        // Environment not found, no existing deployments to check
        return;
      }
      const environmentId = environmentRow[0]?.id;
      if (!environmentId) {
        return;
      }

      // Get all projects (for mergeDeploymentInfo)
      const projectsManager = new ProjectsManager();
      const allProjects = await projectsManager.discoverProjects();

      // Get DB deployments for this env
      const dbDeployments = await db.select()
        .from(deployments)
        .where(and(
          eq(deployments.projectId, projectId),
          eq(deployments.environmentId, environmentId)
        ));

      // Get filesystem deployments for this env
      const boundaryDir = getBoundaryDir();
      const rawFsDeployments = await discoverFilesystemDeployments(boundaryDir, { project: options.project, environment: options.environment, provider: options.provider });
      // Map FilesystemDeployment to DeploymentInfo
      const fsDeployments: DeploymentInfo[] = rawFsDeployments.map(d => ({
        ...d,
        source: 'filesystem',
        ipAddress: 'N/A',
        region: 'N/A',
        lastUpdated: 'N/A'
      }));
      // Merge using shared utility
      const merged = mergeDeploymentInfo(
        allProjects,
        dbDeployments,
        fsDeployments,
        { project: options.project, environment: options.environment, provider: options.provider }
      );

      // Filter for active statuses
      const activeDeployments = merged.filter(d => ['deploying', 'deployed', 'pending'].includes(d.status));

      if (activeDeployments.length === 0) {
        console.log(chalk.green('✅ No active deployments found for this project/environment combination'));
        return;
      }

      // In-place update: all active deployments are for this exact project/environment/provider (same stack)
      const matchingThisDeploy = activeDeployments.filter(
        (d) =>
          d.project === options.project &&
          d.environment === options.environment &&
          d.provider === options.provider
      );
      if (
        matchingThisDeploy.length === activeDeployments.length &&
        matchingThisDeploy.length >= 1
      ) {
        console.log(
          chalk.green(
            `✅ Updating existing ${options.provider} deployment for '${options.project}' (${options.environment})`
          )
        );
        return;
      }

      await this.handleDeploymentConflict(options, activeDeployments);
    } catch (error) {
      logger.warn('Skipping existing-deployment DB check', {
        error: error instanceof Error ? error.message : String(error),
      });
      console.log(chalk.yellow('⚠️  Could not check existing deployments in DB; continuing'));
    }
  }

  private async handleDeploymentConflict(options: DeployOptions, existingDeployments: any[]): Promise<void> {
    console.log(chalk.yellow('⚠️  Found existing active deployments for this project/environment combination:'));
    
    // Display existing deployments
    for (const deployment of existingDeployments) {
      const status = deployment.status === 'deployed' ? chalk.green(deployment.status) : 
                    deployment.status === 'deploying' ? chalk.yellow(deployment.status) : 
                    chalk.blue(deployment.status);
      
      console.log(`  • ${deployment.provider} (${status})`);
      if (deployment.ipAddress) {
        console.log(`    IP: ${deployment.ipAddress}`);
      }
      if (deployment.region) {
        console.log(`    Region: ${deployment.region}`);
      }
    }
    
    // Ask user what to do
    const { action } = await inquirer.prompt([
      {
        type: 'list',
        name: 'action',
        message: `There are active deployments for '${options.project}' in '${options.environment}' that conflict with deploying to ${options.provider} (e.g. another provider or overlapping records). What would you like to do?`,
        choices: [
          {
            name: `Replace the current environment with a new one on ${options.provider} (destroy existing deployments)`,
            value: 'move'
          },
          {
            name: 'Exit without changes',
            value: 'exit'
          }
        ]
      }
    ]);
    
    if (action === 'exit') {
      console.log(chalk.yellow('Deployment cancelled'));
      process.exit(0);
    }
    
    if (action === 'move') {
      console.log(chalk.blue(`🔄 Moving environment to ${options.provider}...`));
      
      // Confirm the destructive action
      const { confirm } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'confirm',
          message: `This will destroy all existing deployments for '${options.project}' in '${options.environment}' environment. Are you sure?`,
          default: false
        }
      ]);
      
      if (!confirm) {
        console.log(chalk.yellow('Deployment cancelled'));
        process.exit(0);
      }
      
      // Destroy existing deployments
      await this.destroyExistingDeployments(existingDeployments);
      
      console.log(chalk.green('✅ Existing deployments destroyed. Proceeding with new deployment.'));
    }
  }

  private async destroyExistingDeployments(existingDeployments: any[]): Promise<void> {
    console.log(chalk.blue('🗑️  Destroying existing deployments...'));
    
    for (const deployment of existingDeployments) {
      try {
        console.log(chalk.blue(`  Destroying ${deployment.provider} deployment...`));
        
        // Update status to destroyed
        await db.update(deployments)
          .set({
            status: 'destroyed',
            updatedAt: new Date(),
            completedAt: new Date()
          })
          .where(eq(deployments.id, deployment.id));
        
        // TODO: Add actual Terraform destroy logic here if needed
        // For now, we just mark them as destroyed in the database
        
        console.log(chalk.green(`  ✅ ${deployment.provider} deployment marked as destroyed`));
      } catch (error) {
        console.log(chalk.red(`  ❌ Failed to destroy ${deployment.provider} deployment: ${error}`));
        // Continue with other deployments even if one fails
      }
    }
  }

  private async isValidProject(project: string): Promise<boolean> {
    // First check if project exists in database (best-effort; DB may be unavailable)
    try {
      const projectRow = await db.select().from(projects).where(eq(projects.name, project));
      if (projectRow.length > 0) {
        return true;
      }
    } catch (error) {
      logger.warn('Database unavailable during project validation; falling back to workspace discovery', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    
    // If not in database, check if project matches current workspace
    const projectsManager = new ProjectsManager();
    const discoveredProjects = await projectsManager.discoverProjects();
    const projectExists = discoveredProjects.some(p => p.name === project);
    
    if (projectExists) {
      // Auto-register the project in database when possible
      const projectInfo = discoveredProjects.find(p => p.name === project);
      if (projectInfo) {
        try {
          await projectsManager.storeProjectInDatabase(project, projectInfo);
          console.log(chalk.blue(`ℹ️  Auto-discovered and registered project: ${project}`));
        } catch {
          // Non-fatal when DB is unavailable
        }
      }
      return true;
    }
    
    return false;
  }



  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async validateTemplateVariables(options: DeployOptions): Promise<void> {
    console.log(chalk.blue('🔍 Validating template variables...'));
    
    try {
      const templateValidator = new TemplateValidator();
      const result = await templateValidator.validateUserDataTemplate(
        options.project,
        options.environment,
        options.provider,
        options.userDataScript
      );

      if (!result.isValid) {
        console.log(chalk.red('❌ Template variable validation failed:'));
        templateValidator.printValidationResults(result, options.project, options.environment);
        throw new Error(`Template validation failed: ${result.errors.join(', ')}`);
      }

      if (result.warnings.length > 0) {
        console.log(chalk.yellow('⚠️  Template variable warnings:'));
        result.warnings.forEach(warning => {
          console.log(chalk.yellow(`  - ${warning}`));
        });
      }

      console.log(chalk.green(`✅ Template validation passed (${result.variables.length} variables validated)`));
      
    } catch (error) {
      console.log(chalk.red(`❌ Template validation failed: ${error instanceof Error ? error.message : String(error)}`));
      throw error;
    }
  }

  private dnsConflictInfo?: {
    provider: string;
    domains: string;
    strategy: ConflictResolutionStrategy;
    conflictsFound: boolean;
  };

  /** Domains this deploy claims (resolved config), recorded on the deployment row. */
  private deployDomains: string[] = [];

  /** Live DNS records for our domains owned by something else; set only with --allow-shared-domains. */
  private sharedDnsRecords: ForeignDnsRecord[] = [];

  private async allocateReservedIP(options: DeployOptions): Promise<ReservedIP> {
    console.log(chalk.blue('🌐 Allocating reserved IP...'));
    
    if (!options.region) {
      throw new Error('Region is required for IP allocation');
    }

    try {
      let ipProvider: any;
      
      switch (options.provider) {
        case 'vultr':
          ipProvider = new VultrIPProvider();
          break;
        case 'aws':
          throw new Error('AWS IP allocation not yet implemented');
        case 'gcp':
          throw new Error('GCP IP allocation not yet implemented');
        case 'azure':
          throw new Error('Azure IP allocation not yet implemented');
        case 'oci':
          throw new Error('OCI IP allocation not yet implemented');
        case 'scaleway':
          throw new Error('Scaleway IP allocation not yet implemented');
        default:
          throw new Error(`Unsupported provider for IP allocation: ${options.provider}`);
      }

      const allocationOptions: IPAllocationOptions = {
        provider: options.provider,
        region: options.region,
        project: options.project,
        environment: options.environment
      };

      const reservedIP = await ipProvider.allocateReservedIP(allocationOptions);
      
      console.log(chalk.green(`✅ Successfully allocated reserved IP: ${reservedIP.ip}`));
      console.log(chalk.blue(`   ID: ${reservedIP.id}`));
      console.log(chalk.blue(`   Region: ${reservedIP.region}`));
      
      return reservedIP;

    } catch (error) {
      console.error(chalk.red('❌ Failed to allocate reserved IP:'), error);
      logger.error('Failed to allocate reserved IP', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async cleanupFailedDeployment(workingDir: string): Promise<void> {
    console.log(chalk.blue(`Attempting to clean up failed deployment artifacts from: ${workingDir}`));

    // If apply already wrote managed resources, keep .tf config so destroy/repair can run.
    // (Postflight SSH failures used to wipe providers.tf while leaving terraform.tfstate.)
    const statePath = path.join(workingDir, 'terraform.tfstate');
    let hasManagedResources = false;
    if (await fs.pathExists(statePath)) {
      try {
        const state = await fs.readJson(statePath);
        hasManagedResources =
          Array.isArray(state?.resources) && state.resources.length > 0;
      } catch {
        hasManagedResources = true; // be conservative if state is unreadable
      }
    }

    const tfplanPath = path.join(workingDir, 'tfplan');
    if (await fs.pathExists(tfplanPath)) {
      console.log(chalk.blue(`Removing ${tfplanPath}`));
      await fs.remove(tfplanPath);
    }

    if (hasManagedResources) {
      console.log(
        chalk.yellow(
          '⚠️  Terraform state still has resources — preserving .tf config and credentials for destroy/repair'
        )
      );
      console.log(chalk.green('✅ Cleanup of failed deployment artifacts complete.'));
      return;
    }

    // Attempt to remove terraform.tfvars
    const tfvarsPath = path.join(workingDir, 'terraform.tfvars');
    if (await fs.pathExists(tfvarsPath)) {
      console.log(chalk.blue(`Removing ${tfvarsPath}`));
      await fs.remove(tfvarsPath);
    }

    // Attempt to remove any generated Terraform files (main.tf, variables.tf, providers.tf, outputs.tf)
    const terraformFiles = ['main.tf', 'variables.tf', 'providers.tf', 'outputs.tf'];
    for (const file of terraformFiles) {
      const filePath = path.join(workingDir, file);
      if (await fs.pathExists(filePath)) {
        console.log(chalk.blue(`Removing ${filePath}`));
        await fs.remove(filePath);
      }
    }

    // Attempt to remove any .terraform directory
    const terraformDir = path.join(workingDir, '.terraform');
    if (await fs.pathExists(terraformDir)) {
      console.log(chalk.blue(`Removing ${terraformDir}`));
      await fs.remove(terraformDir);
    }

    // Attempt to remove any .terraform.lock.json file
    const terraformLockPath = path.join(workingDir, '.terraform.lock.json');
    if (await fs.pathExists(terraformLockPath)) {
      console.log(chalk.blue(`Removing ${terraformLockPath}`));
      await fs.remove(terraformLockPath);
    }

    console.log(chalk.green('✅ Cleanup of failed deployment artifacts complete.'));
  }
} 

/**
 * Refuse a Vultr volume type the region doesn't offer, or a size Vultr refuses for that type,
 * before Terraform plans it. Changing the
 * type of an existing volume replaces it, which apply refuses without --allow-replace. Other
 * providers have one volume type and ignore the setting.
 */
async function checkVolumeBlockType(provider: string, config: any): Promise<void> {
  const volume = config?.infrastructure?.storage?.external_volume;
  if (provider !== 'vultr') {
    if (volume?.block_type !== undefined) {
      console.log(chalk.yellow(`⚠️  storage.external_volume.block_type applies to Vultr only; ${provider} ignores it`));
    }
    return;
  }
  const type = vultrBlockType(config);
  if (volume?.enabled !== true) return;
  const sizeProblem = vultrBlockSizeProblem(type, volume.size_gb);
  if (sizeProblem) throw new Error(sizeProblem);
  const region = process.env['TF_VAR_vultr_region'];
  const apiKey = process.env['TF_VAR_vultr_api_key'];
  if (!region || !apiKey) return;
  let offered;
  try {
    offered = await vultrRegionBlockTypes(region, apiKey);
  } catch (error) {
    console.log(
      chalk.yellow(
        `⚠️  Couldn't check which block storage types Vultr offers in ${region} ` +
          `(${error instanceof Error ? error.message : String(error)})`
      )
    );
    return;
  }
  const problem = vultrBlockTypeProblem(type, region, offered);
  if (problem) throw new Error(problem);
}

/**
 * Find the Vultr account key for the configured public key, so the generated Terraform uses it
 * or creates it. Undefined (the generator then falls back to the data source lookup) when
 * there is no API key or the API can't be read.
 */
async function resolveVultrSshKeyId(publicKey: string | undefined): Promise<string | null | undefined> {
  const apiKey = process.env['TF_VAR_vultr_api_key'];
  if (!publicKey?.trim() || !apiKey) {
    return undefined;
  }
  try {
    const id = await findVultrSshKeyId(publicKey, apiKey);
    console.log(
      chalk.blue(id ? `  Using existing Vultr SSH key ${id}` : '  SSH key not in the Vultr account; Terraform will create it')
    );
    return id;
  } catch (error) {
    console.log(
      chalk.yellow(
        `⚠️  Couldn't list Vultr SSH keys (${error instanceof Error ? error.message : String(error)}); ` +
          'falling back to a lookup that fails if the key isn\'t already uploaded'
      )
    );
    return undefined;
  }
}

/**
 * Scaleway preflight over the REST API: a valid region/zone pair, a secret key that can read the
 * project's servers, and a Marketplace image for the configured Ubuntu release in the zone.
 * Throws with a message naming what to fix.
 */
async function checkScalewayPreflight(environment: string): Promise<void> {
  const secretKey = process.env['TF_VAR_scaleway_secret_key'];
  const projectId = process.env['TF_VAR_scaleway_project_id'];
  if (!secretKey || !projectId) {
    throw new Error('Missing scaleway_secret_key or scaleway_project_id. Set them in your .env file or environment.');
  }
  const zone = resolveScalewayZone(process.env['TF_VAR_scaleway_region'], process.env['TF_VAR_scaleway_zone']);
  if ('error' in zone) {
    throw new Error(zone.error);
  }
  const access = await checkScalewayAccess({ secretKey, projectId, zone: zone.zone });
  if (!access.ok) {
    throw new Error(access.message);
  }
  console.log(chalk.green(`✅ Scaleway API reachable for project ${projectId} in ${zone.zone}`));
  if (access.sshKeyCount > 1) {
    console.log(
      chalk.yellow(`⚠️  Scaleway installs all ${access.sshKeyCount} enabled SSH keys in project ${projectId} on this server`)
    );
  }

  const { config } = await findInfrastructureConfig({ projectRoot: getInfrastructureWorkspaceRoot(), environment });
  const ubuntuVersion = config?.infrastructure?.compute?.ubuntu_version;
  if (!ubuntuVersion) {
    throw new Error('Missing ubuntu_version in infrastructure config.');
  }
  const label = scalewayImageLabel(String(ubuntuVersion));
  if (!(await scalewayImageLabelAvailable(label, zone.zone))) {
    throw new Error(`Scaleway has no ${label} image (Ubuntu ${ubuntuVersion}) for block-storage servers in ${zone.zone}.`);
  }
  console.log(chalk.green(`✅ Ubuntu ${ubuntuVersion} (${label}) is available in ${zone.zone}`));
}

/**
 * Find the Scaleway project key for the configured public key. Null when the project has none
 * (Terraform creates it). Throws when the API can't be read: Scaleway refuses a duplicate key, so
 * guessing "create" would fail the apply.
 */
async function resolveScalewaySshKeyId(publicKey: string | undefined, workingDir: string): Promise<string | null | undefined> {
  if (await stateManagesScalewaySshKey(workingDir)) {
    console.log(chalk.blue('  Keeping the Scaleway SSH key this deployment created'));
    return null;
  }
  const secretKey = process.env['TF_VAR_scaleway_secret_key'];
  const projectId = process.env['TF_VAR_scaleway_project_id'];
  if (!publicKey?.trim() || !secretKey || !projectId) {
    return undefined;
  }
  try {
    const id = await findScalewaySshKeyId(publicKey, { secretKey, projectId });
    console.log(
      chalk.blue(id ? `  Using existing Scaleway SSH key ${id}` : '  SSH key not in the Scaleway project; Terraform will create it')
    );
    return id;
  } catch (error) {
    throw new Error(
      `Couldn't list Scaleway SSH keys in project ${projectId} (${error instanceof Error ? error.message : String(error)})`
    );
  }
}

// Utility function to validate Vultr Ubuntu version
async function validateVultrUbuntuVersion(apiKey: string, targetVersion: string) {
  const url = 'https://api.vultr.com/v2/os';
  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`Vultr API request failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const osList = data.os || [];
  const ubuntuVersions = osList.filter((os: any) => (os.name || '').toLowerCase().includes('ubuntu'));

  // Find matches
  const exactMatches = ubuntuVersions.filter((os: any) => os.name.includes(targetVersion));
  const ltsMatches = ubuntuVersions.filter((os: any) => os.name.toLowerCase().includes('lts') && os.name.includes(targetVersion));
  const partialMatches = ubuntuVersions.filter((os: any) => os.name.replace(' ', '').includes(targetVersion));

  return {
    valid: exactMatches.length > 0 || ltsMatches.length > 0,
    targetVersion,
    exactMatches,
    ltsMatches,
    partialMatches,
    allUbuntuVersions: ubuntuVersions.map((os: any) => os.name)
  };
} 