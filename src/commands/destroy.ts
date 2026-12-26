import { Command } from 'commander';
import { scalewayZoneForTfvars } from '../utils/scaleway-api';
import chalk from 'chalk';
import os from 'os';
import { logger } from '../utils/logger';
import type { Provider } from '../types/index';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import fs from 'fs-extra';
import path from 'path';
import { spawn } from 'child_process';
import { db } from '../db/connection';
import { deployments, projects, environments } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import {
  getInfrastructureWorkspaceRoot,
  getDeploymentWorkingDir,
  getBoundaryDir,
  inferProjectName
} from '../utils/paths';
import { getTerraformEnv, getHetznerToken, getHetznerLocation, loadEnvFile, mergeEnvConfigs, applyMergedEnvToProcess, loadMailgunEnv } from '../utils/env';
import { findInfrastructureConfig } from '../utils/config-loader';
import { assertWorkspaceNotAttached } from '../utils/attach';
import { extractIpAddressFromState } from '../utils/tools';
import { TerraformGenerator } from '../utils/terraform-generator';
import { removeMailgunIpAllowlist } from '../services/email-allowlist-manager';
import { recordStateInLedger } from '../cost/ledger-hooks';
import { errorMessage } from '../utils/migration-log';
// destroy-pick and archive-pick import archive-host, which imports this module: use these inside functions only.
import { pickMode, environmentExists, type ArchiveMode } from './archive-pick';
import { runPickDestroy } from './destroy-pick';
import { parseSnapshotTimeout } from '../providers/snapshots';

/** Options that only mean something when picking an instance, by commander key. */
const PICK_ONLY = ['instance', 'skipSnapshot', 'snapshotTimeout', 'destroyVolumes', 'confirm', 'json', 'resume', 'cleanup'] as const;

const flag = (key: string) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/**
 * How `destroy <environment> [provider]` reads: a provider name alone picks an instance from the
 * account (see `pickMode`); anything else is the Terraform destroy of an environment.
 */
export function destroyDispatch(args: {
  environment: string;
  provider: string | undefined;
  opts: Record<string, unknown>;
  environmentExists: (name: string) => boolean;
}): ArchiveMode {
  const mode = pickMode({
    command: 'destroy',
    first: args.environment,
    second: args.provider,
    host: false,
    pick: Boolean(args.opts['pick']),
    environmentExists: args.environmentExists,
  });
  const given = (k: string) => args.opts[k] !== undefined && args.opts[k] !== false;
  if (mode.kind === 'pick' && given('force')) {
    return { kind: 'refuse', message: "--force doesn't apply when picking an instance; type the label or pass --confirm <label>." };
  }
  if (mode.kind === 'environment') {
    const extra = PICK_ONLY.find(given);
    if (extra) return { kind: 'refuse', message: `${flag(extra)} only applies when picking an instance (boundary-cli destroy <provider>).` };
  }
  return mode;
}

export function destroyCommand(program: Command) {
  const providerList = formatProviderHelpList();

  program
    .command('destroy')
    .description('Destroy infrastructure for the current workspace project, or delete an instance picked from a provider account')
    .argument('<environment>', 'Environment (dev, staging, production), or a provider to pick an instance from')
    .argument('[provider]', `Cloud provider. Optional, defaults to vultr. ${providerList}`)
    .option('-f, --force', 'Skip confirmations')
    .option('--dry-run', 'Show what would be destroyed without actually destroying')
    .option('--pick', 'Pick an instance from the provider account, even when an environment has the provider\'s name')
    .option('--instance <label or id>', 'When picking: the instance, instead of choosing from the list')
    .option('--skip-snapshot', 'When picking: do not snapshot the instance first')
    .option('--snapshot-timeout <minutes>', 'When picking: how long to wait for the snapshot before stopping (default 30); --resume waits for the same snapshot')
    .option('--destroy-volumes', 'When picking: also delete the block volumes attached to the instance')
    .option('--confirm <label>', 'When picking: the instance label (with --cleanup, the provider name) instead of the prompt')
    .option('--json', 'When picking: with --dry-run, the plan (or without --instance, the list) as JSON; otherwise run events as JSON lines')
    .option('--resume', 'When picking: continue a failed or interrupted delete')
    .option('--cleanup', 'When picking: delete the snapshots finished deletes kept, and abandon a stopped delete that deleted nothing')
    .action(async (environment, provider, options) => {
      let mode: ArchiveMode;
      let snapshotTimeout: number | undefined;
      try {
        mode = destroyDispatch({
          environment,
          provider,
          opts: options,
          environmentExists: (name) => environmentExists(getInfrastructureWorkspaceRoot(), getBoundaryDir(), name),
        });
        snapshotTimeout = options.snapshotTimeout === undefined ? undefined : parseSnapshotTimeout(options.snapshotTimeout);
      } catch (error) {
        console.error(chalk.red(errorMessage(error)));
        process.exit(3);
      }
      if (mode.kind === 'refuse') {
        console.error(chalk.red(mode.message));
        process.exit(3);
      }
      if (mode.kind === 'pick') {
        const outcome = await runPickDestroy({
          provider: mode.provider,
          instance: options.instance,
          skipSnapshot: Boolean(options.skipSnapshot),
          snapshotTimeout,
          destroyVolumes: Boolean(options.destroyVolumes),
          confirm: options.confirm,
          dryRun: Boolean(options.dryRun),
          json: Boolean(options.json),
          resume: Boolean(options.resume),
          cleanup: Boolean(options.cleanup),
        });
        if (outcome.exitCode !== 0) {
          if (outcome.status === 'refused' || outcome.phase === null) console.error(chalk.red(outcome.message));
          process.exit(outcome.exitCode);
        }
        return;
      }
      try {
        const project = inferProjectName();
        // Default provider if not supplied
        const selectedProvider = provider || 'vultr';
        
        // Resolve provider alias to canonical name
        const resolvedProvider = resolveRunnableProvider(selectedProvider);
        
        await assertWorkspaceNotAttached(getInfrastructureWorkspaceRoot(), environment, 'destroy');

        console.log(chalk.blue.bold(`🗑️  Destroying ${project} infrastructure on ${resolvedProvider} in ${environment} environment`));
        
        if (!options.force && !options.dryRun) {
          const inquirer = await import('inquirer');
          const { answer } = await inquirer.default.prompt([
            {
              type: 'confirm',
              name: 'answer',
              message: `Are you sure you want to destroy ${project} infrastructure on ${resolvedProvider} in ${environment}? This action cannot be undone.`,
              default: false
            }
          ]);
          
          if (!answer) {
            console.log(chalk.yellow('Destruction cancelled'));
            return;
          }
        }
        
        // Implement actual destruction logic
        await performDestruction(project, environment, resolvedProvider, options);
        
      } catch (error) {
        console.error(chalk.red('❌ Destruction failed:'), error);
        logger.error('Destruction failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
}

async function performDestruction(project: string, environment: string, provider: string, options: any): Promise<void> {
  // Load environment variables for the workspace/environment/provider
  console.log(chalk.blue('🔑 Loading environment variables...'));
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const envConfig = getTerraformEnv(workspaceRoot, environment, provider);
  
  // Load .env.cloudflare from workspace root and optionally .env.cloudflare.<environment>
  const rootCloudflareEnv = loadEnvFile(path.join(workspaceRoot, '.env.cloudflare'));
  const envCloudflareEnv = environment
    ? loadEnvFile(path.join(workspaceRoot, `.env.cloudflare.${environment}`))
    : {};
  const cloudflareEnv = mergeEnvConfigs(rootCloudflareEnv, envCloudflareEnv);
  const mergedEnv = applyMergedEnvToProcess(envConfig, cloudflareEnv);
  loadMailgunEnv(workspaceRoot, environment);
  
  if (Object.keys(mergedEnv).length > 0) {
    console.log(chalk.green(`✅ Loaded ${Object.keys(mergedEnv).length} environment variables from .env files`));
    
    // Debug: Show what environment variables were loaded (masked for security)
    const keyVars = ['TF_VAR_digitalocean_token', 'TF_VAR_cloudflare_api_token', 'TF_VAR_digitalocean_region'];
    for (const varName of keyVars) {
      if (process.env[varName]) {
        const value = process.env[varName]!;
        const maskedValue = value.length > 8 ? `${value.substring(0, 4)}...${value.substring(value.length - 4)}` : '***';
        console.log(chalk.blue(`  ${varName} = ${maskedValue}`));
      } else {
        console.log(chalk.yellow(`  ⚠️  ${varName} not found`));
      }
    }
  } else {
    console.log(chalk.yellow('⚠️  No .env files found for this environment/provider combination'));
  }
  
  const workingDir = getDeploymentWorkingDir(environment, provider);

  console.log(chalk.blue(`📁 Working directory: ${workingDir}`));
  
  // Check if working directory exists
  if (!await fs.pathExists(workingDir)) {
    console.log(chalk.yellow(`⚠️  Working directory ${workingDir} does not exist. Nothing to destroy.`));
    return;
  }
  
  // Check if Terraform state exists
  const stateFile = path.join(workingDir, 'terraform.tfstate');
  const hasStateFile = await fs.pathExists(stateFile);
  
  if (!hasStateFile) {
    console.log(chalk.yellow(`⚠️  No Terraform state file found at ${stateFile}.`));
    
    // Check if there are any deployment files that should be cleaned up
    const files = await fs.readdir(workingDir);
    const hasDeploymentFiles = files.some(file => 
      file.endsWith('.tf') || 
      file.endsWith('.tfvars') || 
      file === '.terraform.lock.hcl' ||
      file === 'user_data.sh'
    );
    
    if (hasDeploymentFiles) {
      console.log(chalk.blue('🧹 Found partial deployment files. Cleaning up...'));
      if (!options.dryRun) {
        await cleanupWorkingDirectory(workingDir);
        await updateDeploymentRecords(project, environment, provider);
        console.log(chalk.green('✅ Cleanup completed successfully!'));
      } else {
        console.log(chalk.yellow('⚠️  DRY RUN - Would clean up partial deployment files'));
      }
    } else {
      console.log(chalk.yellow('⚠️  No deployment files found. Nothing to destroy.'));
    }
    return;
  }
  
  try {
    // Extract IP and domains BEFORE destroy (state is cleared after)
    const ipAddress = await extractIpAddressFromState(workingDir);
    const domains = await loadDomainsFromConfig(environment);

    // Remove Mailgun allowlist entry before destroy (non-fatal)
    if (!options.dryRun) {
      try {
        console.log(chalk.blue('📧 Updating Mailgun IP allowlist (if configured)...'));
        const result = await removeMailgunIpAllowlist({
          project,
          environment,
          cloudProvider: provider,
          workingDir,
          ipAddress,
        });
        if (result.skipped) {
          logger.info('Mailgun allowlist remove skipped', { reason: result.reason });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(
          chalk.yellow(
            `⚠️  Mailgun allowlist cleanup failed (destroy will continue): ${message}`
          )
        );
        console.log(
          chalk.yellow(
            '   Repair with: boundary-cli email remove <ip>  or  boundary-cli email list'
          )
        );
        logger.warn('Mailgun allowlist remove failed', { error: message });
      }
    } else {
      await removeMailgunIpAllowlist({
        project,
        environment,
        cloudProvider: provider,
        workingDir,
        ipAddress,
        dryRun: true,
      });
    }

    // Postflight/failed-deploy cleanup can leave state without .tf files — regenerate first
    await ensureTerraformConfigForDestroy(project, environment, provider as Provider, workingDir);
    
    // Generate terraform.tfvars file with current credentials
    console.log(chalk.blue('📝 Generating terraform.tfvars...'));
    const tfvarsPath = path.join(workingDir, 'terraform.tfvars');
    const tfvarsContent = generateTerraformVars(project, environment, provider);
    await fs.writeFile(tfvarsPath, tfvarsContent);
    
    // Initialize Terraform if needed
    console.log(chalk.blue('📝 Initializing Terraform...'));
    await runTerraformCommand(workingDir, ['init']);
    
    // Run Terraform destroy
    console.log(chalk.blue('🗑️  Running Terraform destroy...'));
    if (options.dryRun) {
      console.log(chalk.yellow('⚠️  DRY RUN - Would run: terraform destroy'));
      await runTerraformCommand(workingDir, ['plan', '-destroy']);
    } else {
      await runTerraformCommand(workingDir, ['destroy', '-auto-approve']);
      
      // Remove destroyed server from known_hosts (avoids stale fingerprint on re-deploy)
      if (ipAddress || domains.length > 0) {
        console.log(chalk.blue('🔑 Cleaning known_hosts...'));
        if (ipAddress) {
          await removeFromKnownHosts(ipAddress);
        }
        for (const domain of domains) {
          await removeFromKnownHosts(domain);
        }
      }
    }
    
    // Update deployment records in database
    if (!options.dryRun) {
      await updateDeploymentRecords(project, environment, provider);
      // State is empty after `terraform destroy`, which closes every Terraform row.
      await recordStateInLedger({ project, environment, provider }, { values: { root_module: {} } });
    }
    
    // Clean up working directory
    if (!options.dryRun) {
      console.log(chalk.blue('🧹 Cleaning up working directory...'));
      await cleanupWorkingDirectory(workingDir);
    }
    
    console.log(chalk.green('✅ Destruction completed successfully!'));
    
  } catch (error) {
    console.error(chalk.red('❌ Destruction failed:'), error);
    throw error;
  }
}

/**
 * Regenerate main/variables/providers/outputs when missing so destroy can configure
 * Vultr/Cloudflare providers. Prefer existing user_data.sh to avoid re-substitution.
 */
async function ensureTerraformConfigForDestroy(
  project: string,
  environment: string,
  provider: Provider,
  workingDir: string
): Promise<void> {
  const required = ['main.tf', 'variables.tf', 'providers.tf'];
  const missing: string[] = [];
  for (const file of required) {
    if (!(await fs.pathExists(path.join(workingDir, file)))) {
      missing.push(file);
    }
  }
  if (missing.length === 0) {
    return;
  }

  console.log(
    chalk.yellow(
      `⚠️  Missing Terraform config (${missing.join(', ')}). Regenerating before destroy...`
    )
  );

  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const { config } = await findInfrastructureConfig({
    projectRoot: workspaceRoot,
    environment,
  });
  const infrastructureConfig = { ...(config.infrastructure ?? config) };

  const userDataPath = path.join(workingDir, 'user_data.sh');
  if (await fs.pathExists(userDataPath)) {
    const script = await fs.readFile(userDataPath, 'utf8');
    if (!infrastructureConfig.initialization) {
      infrastructureConfig.initialization = {};
    }
    infrastructureConfig.initialization.startup_script = script;
  }

  const generator = new TerraformGenerator();
  await generator.generateTerraformConfig({
    project,
    provider,
    environment,
    workingDir,
    infrastructureConfig,
    // Destroy never creates, so skip the API lookup; a key in state is destroyed either way.
    ...(provider === 'vultr' ? { vultrSshKeyId: null } : {}),
  });

  console.log(chalk.green('✅ Terraform configuration regenerated for destroy'));
}

/**
 * Load domain names from workspace root infrastructure config (users may SSH via domain).
 */
async function loadDomainsFromConfig(environment?: string): Promise<string[]> {
  try {
    const { config } = await findInfrastructureConfig({
      projectRoot: getInfrastructureWorkspaceRoot(),
      ...(environment !== undefined ? { environment } : {}),
    });
    const domains =
      config?.infrastructure?.networking?.domains ??
      config?.networking?.domains;
    return Array.isArray(domains) ? domains : [];
  } catch {
    return [];
  }
}

/**
 * Remove a host from ~/.ssh/known_hosts to avoid stale fingerprint warnings
 * when re-deploying to the same IP. Never fails the caller - errors are logged only.
 */
export async function removeFromKnownHosts(host: string): Promise<void> {
  const knownHosts = path.join(os.homedir(), '.ssh', 'known_hosts');
  if (!await fs.pathExists(knownHosts)) {
    return;
  }
  return new Promise((resolve) => {
    const child = spawn('ssh-keygen', ['-R', host, '-f', knownHosts], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.on('close', (code) => {
      if (code === 0) {
        console.log(chalk.green(`  ✓ Removed ${host} from known_hosts`));
      }
      resolve();
    });
    child.on('error', () => resolve());
  });
}

async function runTerraformCommand(workingDir: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('terraform', args, {
      cwd: workingDir,
      stdio: 'inherit',
      env: process.env
    });
    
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

export async function updateDeploymentRecords(project: string, environment: string, provider: string): Promise<void> {
  try {
    // Get project ID
    const projectRow = await db.select().from(projects).where(eq(projects.name, project));
    if (projectRow.length === 0) {
      console.log(chalk.yellow(`⚠️  Project '${project}' not found in database`));
      return;
    }
    const projectId = projectRow[0]?.id;
    if (!projectId) {
      console.log(chalk.yellow(`⚠️  Project '${project}' has no valid ID in database`));
      return;
    }
    
    // Get environment ID
    const environmentRow = await db.select()
      .from(environments)
      .where(and(eq(environments.name, environment), eq(environments.projectId, projectId)));
    if (environmentRow.length === 0) {
      console.log(chalk.yellow(`⚠️  Environment '${environment}' not found for project '${project}' in database`));
      return;
    }
    const environmentId = environmentRow[0]?.id;
    if (!environmentId) {
      console.log(chalk.yellow(`⚠️  Environment '${environment}' has no valid ID in database`));
      return;
    }
    
    // Update all deployments for this project/environment/provider to destroyed status
    await db.update(deployments)
      .set({
        status: 'destroyed',
        updatedAt: new Date(),
        completedAt: new Date()
      })
      .where(and(
        eq(deployments.projectId, projectId),
        eq(deployments.environmentId, environmentId),
        eq(deployments.provider, provider)
      ));
    
    console.log(chalk.green('✅ Updated deployment records in database'));
    
  } catch (error) {
    console.log(chalk.yellow(`⚠️  Failed to update deployment records: ${error}`));
  }
}

export function generateTerraformVars(project: string, environment: string, provider: string): string {
  const vars: string[] = [];
  
  // Basic variables
  vars.push(`project_name = "${project}"`);
  vars.push(`environment = "${environment}"`);
  vars.push(`cloud_provider = "${provider}"`);
  
  // Add provider-specific variables
  switch (provider) {
    case 'digitalocean':
      vars.push(
        `digitalocean_token = "${process.env['TF_VAR_digitalocean_token']}"`,
        `digitalocean_region = "${process.env['TF_VAR_digitalocean_region']}"`,
        `cloudflare_api_token = "${process.env['TF_VAR_cloudflare_api_token']}"`,
        `cloudflare_zone_id = "${process.env['TF_VAR_cloudflare_zone_id']}"`
      );
      break;
    case 'hetzner':
      vars.push(
        `hcloud_token = "${getHetznerToken() ?? ''}"`,
        `hetzner_location = "${getHetznerLocation() ?? ''}"`,
        `cloudflare_api_token = "${process.env['TF_VAR_cloudflare_api_token']}"`,
        `cloudflare_zone_id = "${process.env['TF_VAR_cloudflare_zone_id']}"`
      );
      break;
    case 'vultr':
      vars.push(
        `vultr_region = "${process.env['TF_VAR_vultr_region']}"`,
        `vultr_api_key = "${process.env['TF_VAR_vultr_api_key']}"`,
        `cloudflare_api_token = "${process.env['TF_VAR_cloudflare_api_token']}"`,
        `cloudflare_zone_id = "${process.env['TF_VAR_cloudflare_zone_id']}"`
      );
      break;
    case 'scaleway':
      vars.push(
        `scaleway_region = "${process.env['TF_VAR_scaleway_region']}"`,
        `scaleway_project_id = "${process.env['TF_VAR_scaleway_project_id']}"`,
        `scaleway_access_key = "${process.env['TF_VAR_scaleway_access_key']}"`,
        `scaleway_secret_key = "${process.env['TF_VAR_scaleway_secret_key']}"`,
        `scaleway_organization_id = "${process.env['TF_VAR_scaleway_organization_id']}"`,
        // No default in variables.tf, so always written; <region>-1 when scaleway_zone is unset, as deploy does.
        `scaleway_zone = "${scalewayZoneForTfvars(process.env['TF_VAR_scaleway_region'], process.env['TF_VAR_scaleway_zone'])}"`,
        `cloudflare_api_token = "${process.env['TF_VAR_cloudflare_api_token']}"`,
        `cloudflare_zone_id = "${process.env['TF_VAR_cloudflare_zone_id']}"`
      );
      break;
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
        `cloudflare_api_token = "${process.env['TF_VAR_cloudflare_api_token']}"`,
        `cloudflare_zone_id = "${process.env['TF_VAR_cloudflare_zone_id']}"`
      );
      break;
  }
  
  return vars.join('\n');
}

async function cleanupWorkingDirectory(workingDir: string): Promise<void> {
  try {
    // Remove the entire deployment directory
    if (await fs.pathExists(workingDir)) {
      await fs.remove(workingDir);
      console.log(chalk.green(`✅ Removed deployment directory: ${workingDir}`));
    }
    
  } catch (error) {
    console.log(chalk.yellow(`⚠️  Failed to clean up working directory: ${error}`));
  }
}
