import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';
import inquirer from 'inquirer';
import chalk from 'chalk';
import type { Provider, EnvironmentType } from '../types/index';
import { loadProjectEnv, getHetznerToken, getHetznerLocation } from './env';
import { applyTfVarAliases } from './tf-var-aliases';
import { resolveScalewayZone } from './scaleway-api';

export interface CredentialValidationResult {
  isValid: boolean;
  message: string;
  details?: string;
}

export interface InteractivePromptOptions {
  varName: string;
  promptMessage: string;
  isSecret?: boolean;
  allowSkip?: boolean;
  allowExit?: boolean;
}

/**
 * Ask Vultr whether an API key is accepted. The key goes in a request header, never on a
 * command line. Network failures are reported separately so an offline run isn't told the
 * key is wrong.
 */
export async function checkVultrApiKey(
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<'valid' | 'rejected' | { unreachable: string }> {
  try {
    const response = await fetchImpl('https://api.vultr.com/v2/account', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      return 'valid';
    }
    if (response.status === 401 || response.status === 403) {
      return 'rejected';
    }
    return { unreachable: `HTTP ${response.status}` };
  } catch (error) {
    return { unreachable: error instanceof Error ? error.message : String(error) };
  }
}

export class CredentialValidator {
  private projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
  }

  /**
   * Validate credentials for a specific provider and environment
   */
  async validateCredentials(provider: Provider, environment: EnvironmentType, _projectName?: string): Promise<CredentialValidationResult> {
    try {
      // Load environment variables from flat workspace root. The checks below read TF_VAR_*
      // names; the aliases map the names the env.<provider>.example files document onto them.
      const envConfig = applyTfVarAliases(loadProjectEnv(this.projectRoot, environment, provider));
      
      // Provider-specific validation using environment variables
      switch (provider) {
        case 'aws':
          return await this.validateAWSCredentials(envConfig, environment);
        case 'gcp':
          return await this.validateGCPCredentials(envConfig, environment);
        case 'azure':
          return await this.validateAzureCredentials(envConfig, environment);
        case 'oci':
          return await this.validateOCICredentials(envConfig, environment);
        case 'scaleway':
          return await this.validateScalewayCredentials(envConfig, environment);
        case 'vultr':
          return await this.validateVultrCredentials(envConfig, environment);
        case 'digitalocean':
          return await this.validateDigitalOceanCredentials(envConfig, environment);
        case 'hetzner':
          return await this.validateHetznerCredentials(envConfig, environment);
        default:
          return {
            isValid: false,
            message: `Unknown provider: ${provider}`
          };
      }
    } catch (error) {
      return {
        isValid: false,
        message: 'Failed to load credentials',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Interactive credential prompting with options to enter, skip, or exit
   */
  async promptForCredential(options: InteractivePromptOptions): Promise<string | 'skip' | 'exit'> {
    const choices = [
      { name: `Enter value for ${options.varName}`, value: 'enter' }
    ];
    
    if (options.allowSkip) {
      choices.push({ name: 'Skip this value (if supported)', value: 'skip' });
    }
    
    if (options.allowExit) {
      choices.push({ name: 'Exit and fix manually', value: 'exit' });
    }

    const { action } = await inquirer.prompt([
      {
        type: 'list',
        name: 'action',
        message: `Options for ${options.varName}:`,
        choices
      }
    ]);

    if (action === 'skip') {
      console.log(chalk.yellow(`⚠️  Skipping ${options.varName}`));
      return 'skip';
    }

    if (action === 'exit') {
      console.log(chalk.blue('ℹ️  Exiting to fix manually.'));
      return 'exit';
    }

    // Prompt for the actual value
    const promptType = options.isSecret ? 'password' : 'input';
    const { value } = await inquirer.prompt([
      {
        type: promptType,
        name: 'value',
        message: options.promptMessage,
        validate: (input: string) => {
          if (!input || input.trim() === '') {
            return 'Value cannot be empty';
          }
          return true;
        }
      }
    ]);

    return value.trim();
  }

  /**
   * Check if a value is a placeholder
   */
  isPlaceholder(value: string): boolean {
    const placeholders = [
      'example', 'placeholder', 'your_', 
      'ocid1.compartment.oc1..aaaaaaaaexample',
      '00000000-0000-0000-0000-000000000000'
    ];
    
    return placeholders.some(placeholder => 
      value.toLowerCase().includes(placeholder.toLowerCase())
    );
  }

  /**
   * Validate PEM file
   */
  validatePemFile(filePath: string): { isValid: boolean; error?: string } {
    // Check if file exists
    if (!existsSync(filePath)) {
      return { isValid: false, error: 'File not found' };
    }

    // Check if file is readable
    try {
      const stats = statSync(filePath);
      if (!stats.isFile()) {
        return { isValid: false, error: 'Not a regular file' };
      }
    } catch (error) {
      return { isValid: false, error: 'File not readable' };
    }

    // Check file permissions (should be 600)
    try {
      const stats = statSync(filePath);
      const mode = stats.mode & 0o777;
      if (mode !== 0o600) {
        console.log(chalk.yellow(`⚠️  PEM file has insecure permissions: ${mode.toString(8)} (should be 600)`));
        console.log(chalk.yellow(`   Fix with: chmod 600 ${filePath}`));
      }
    } catch (error) {
      // Ignore permission check errors
    }

    // Check PEM format
    try {
      const content = readFileSync(filePath, 'utf8');
      const lines = content.split('\n');
      
      if (lines.length < 3) {
        return { isValid: false, error: 'File too short to be a valid PEM' };
      }

      const firstLine = lines[0]?.trim() || '';
      const lastLine = lines[lines.length - 1]?.trim() || '';

      if (!firstLine.includes('BEGIN') || !lastLine.includes('END')) {
        return { isValid: false, error: 'File does not contain valid PEM headers/footers' };
      }

      return { isValid: true };
    } catch (error) {
      return { isValid: false, error: 'Failed to read file content' };
    }
  }

  /**
   * Interactive OCI credential validation with PEM file handling
   */
  async validateOCICredentialsInteractive(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const requiredVars = [
      { name: 'TF_VAR_tenancy_ocid', description: 'OCI Tenancy OCID' },
      { name: 'TF_VAR_user_ocid', description: 'OCI User OCID' },
      { name: 'TF_VAR_fingerprint', description: 'OCI Fingerprint' },
      { name: 'TF_VAR_private_key_path', description: 'OCI Private Key Path' },
      { name: 'TF_VAR_region', description: 'OCI Region' },
      { name: 'TF_VAR_oci_compartment_id', description: 'OCI Compartment ID' },
      { name: 'TF_VAR_oci_availability_domain', description: 'OCI Availability Domain' },
      { name: 'TF_VAR_oci_subnet_id', description: 'OCI Subnet ID' },
      { name: 'TF_VAR_oci_vcn_id', description: 'OCI VCN ID' }
    ];

    const missingVars: string[] = [];
    const placeholderVars: string[] = [];

    // Check for missing or placeholder values
    for (const { name, description } of requiredVars) {
      const value = envConfig[name];
      if (!value) {
        missingVars.push(name);
      } else if (this.isPlaceholder(value)) {
        placeholderVars.push(name);
      }
    }

    // Handle missing variables
    if (missingVars.length > 0) {
      console.log(chalk.red(`❌ Missing required OCI variables: ${missingVars.join(', ')}`));
      
      for (const varName of missingVars) {
        const varInfo = requiredVars.find(v => v.name === varName);
        const promptMessage = `Enter value for ${varInfo?.description || varName}`;
        
        const result = await this.promptForCredential({
          varName,
          promptMessage,
          isSecret: varName.includes('key') || varName.includes('secret'),
          allowSkip: false,
          allowExit: true
        });

        if (result === 'exit') {
          return {
            isValid: false,
            message: 'User chose to exit'
          };
        }

        if (result !== 'skip') {
          envConfig[varName] = result;
        }
      }
    }

    // Handle placeholder values
    if (placeholderVars.length > 0) {
      console.log(chalk.red(`❌ OCI variables contain placeholder values: ${placeholderVars.join(', ')}`));
      
      for (const varName of placeholderVars) {
        const varInfo = requiredVars.find(v => v.name === varName);
        const promptMessage = `Replace placeholder value for ${varInfo?.description || varName}`;
        
        const result = await this.promptForCredential({
          varName,
          promptMessage,
          isSecret: varName.includes('key') || varName.includes('secret'),
          allowSkip: false,
          allowExit: true
        });

        if (result === 'exit') {
          return {
            isValid: false,
            message: 'User chose to exit'
          };
        }

        if (result !== 'skip') {
          envConfig[varName] = result;
        }
      }
    }

    // Validate private key file
    const privateKeyPath = envConfig['TF_VAR_private_key_path'];
    if (privateKeyPath) {
      const pemValidation = this.validatePemFile(privateKeyPath);
      if (!pemValidation.isValid) {
        console.log(chalk.red(`❌ OCI private key file validation failed: ${pemValidation.error}`));
        
        const result = await this.promptForCredential({
          varName: 'TF_VAR_private_key_path',
          promptMessage: 'Enter correct path for OCI private key file',
          allowSkip: false,
          allowExit: true
        });

        if (result === 'exit') {
          return {
            isValid: false,
            message: 'User chose to exit'
          };
        }

        if (result !== 'skip') {
          envConfig['TF_VAR_private_key_path'] = result;
          const newPemValidation = this.validatePemFile(result);
          if (!newPemValidation.isValid) {
            return {
              isValid: false,
              message: `Private key file validation failed: ${newPemValidation.error}`
            };
          }
        }
      }
    }

    return {
      isValid: true,
      message: 'OCI credentials validated successfully'
    };
  }

  private async validateAWSCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const accessKey = envConfig['AWS_ACCESS_KEY_ID'] || envConfig['TF_VAR_aws_access_key_id'];
    const secretKey = envConfig['AWS_SECRET_ACCESS_KEY'] || envConfig['TF_VAR_aws_secret_access_key'];
    const region = envConfig['AWS_DEFAULT_REGION'] || envConfig['TF_VAR_aws_region'];

    if (!accessKey || !secretKey) {
      return {
        isValid: false,
        message: 'AWS credentials incomplete',
        details: 'Missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY in .env files'
      };
    }

    // Test AWS CLI if available
    try {
      execSync('aws sts get-caller-identity', { 
        stdio: 'pipe',
        env: { 
          ...process.env, 
          AWS_ACCESS_KEY_ID: accessKey,
          AWS_SECRET_ACCESS_KEY: secretKey,
          AWS_DEFAULT_REGION: region || 'us-east-1'
        }
      });
      return {
        isValid: true,
        message: 'AWS credentials are valid and working'
      };
    } catch {
      return {
        isValid: true,
        message: 'AWS credentials found in .env files',
        details: 'AWS CLI test skipped (CLI may not be available)'
      };
    }
  }

  private async validateGCPCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const serviceAccountKey = envConfig['GOOGLE_APPLICATION_CREDENTIALS'] || envConfig['TF_VAR_gcp_credentials'];
    const projectId = envConfig['GOOGLE_CLOUD_PROJECT'] || envConfig['TF_VAR_gcp_project_id'];

    if (!serviceAccountKey) {
      return {
        isValid: false,
        message: 'GCP service account key not found',
        details: 'Missing GOOGLE_APPLICATION_CREDENTIALS or TF_VAR_gcp_credentials in .env files'
      };
    }

    if (!projectId) {
      return {
        isValid: false,
        message: 'GCP project ID not found',
        details: 'Missing GOOGLE_CLOUD_PROJECT or TF_VAR_gcp_project_id in .env files'
      };
    }

    // Test gcloud if available
    try {
      execSync(`gcloud auth activate-service-account --key-file=${serviceAccountKey}`, { 
        stdio: 'pipe' 
      });
      return {
        isValid: true,
        message: 'GCP service account is valid and working'
      };
    } catch {
      return {
        isValid: true,
        message: 'GCP service account found in .env files',
        details: 'gcloud test skipped (CLI may not be available)'
      };
    }
  }

  private async validateAzureCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const tenantId = envConfig['ARM_TENANT_ID'] || envConfig['TF_VAR_arm_tenant_id'];
    const clientId = envConfig['ARM_CLIENT_ID'] || envConfig['TF_VAR_arm_client_id'];
    const clientSecret = envConfig['ARM_CLIENT_SECRET'] || envConfig['TF_VAR_arm_client_secret'];
    const subscriptionId = envConfig['ARM_SUBSCRIPTION_ID'] || envConfig['TF_VAR_arm_subscription_id'];

    if (!tenantId || !clientId || !clientSecret || !subscriptionId) {
      return {
        isValid: false,
        message: 'Azure credentials incomplete',
        details: 'Missing required ARM_* environment variables in .env files'
      };
    }

    return {
      isValid: true,
      message: 'Azure service principal credentials found in .env files'
    };
  }

  private async validateOCICredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const tenancyOcid = envConfig['TF_VAR_oci_tenancy_ocid'] || envConfig['TF_VAR_tenancy_ocid'];
    const userOcid = envConfig['TF_VAR_oci_user_ocid'] || envConfig['TF_VAR_user_ocid'];
    const fingerprint = envConfig['TF_VAR_oci_fingerprint'] || envConfig['TF_VAR_fingerprint'];
    const privateKeyPath = envConfig['TF_VAR_oci_private_key_path'] || envConfig['TF_VAR_private_key_path'];

    if (!tenancyOcid || !userOcid || !fingerprint || !privateKeyPath) {
      return {
        isValid: false,
        message: 'OCI credentials incomplete',
        details: 'Missing required OCI configuration variables in .env files'
      };
    }

    // Check if private key file exists and is valid
    const pemValidation = this.validatePemFile(privateKeyPath);
    if (!pemValidation.isValid) {
          return {
      isValid: false,
      message: 'OCI private key file validation failed',
      ...(pemValidation.error && { details: pemValidation.error })
    };
    }

    return {
      isValid: true,
      message: 'OCI credentials found in .env files'
    };
  }

  private async validateScalewayCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    // scaleway_*, TF_VAR_scaleway_* and SCW_* all land on the TF_VAR_* names.
    const env = applyTfVarAliases(envConfig);
    const missing = ['access_key', 'secret_key', 'organization_id', 'project_id', 'region'].filter(
      (k) => !env[`TF_VAR_scaleway_${k}`]?.trim()
    );
    if (missing.length > 0) {
      return {
        isValid: false,
        message: 'Scaleway credentials incomplete',
        details: `Missing ${missing.map((k) => `scaleway_${k}`).join(', ')} in .env files (TF_VAR_scaleway_* and SCW_* names also work)`
      };
    }

    const zone = resolveScalewayZone(env['TF_VAR_scaleway_region'], env['TF_VAR_scaleway_zone']);
    if ('error' in zone) {
      return { isValid: false, message: 'Scaleway region or zone is wrong', details: zone.error };
    }

    return {
      isValid: true,
      message: 'Scaleway credentials found in .env files'
    };
  }

  private async validateVultrCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const apiKey = envConfig['VULTR_API_KEY'] || envConfig['TF_VAR_vultr_api_key'];

    if (!apiKey) {
      return {
        isValid: false,
        message: 'Vultr credentials incomplete',
        details: 'Missing VULTR_API_KEY or TF_VAR_vultr_api_key in .env files'
      };
    }

    return {
      isValid: true,
      message: 'Vultr credentials found in .env files'
    };
  }

  /**
   * Interactive Vultr credential validation with prompting
   */
  async validateVultrCredentialsInteractive(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    let apiKey = envConfig['VULTR_API_KEY'] || envConfig['TF_VAR_vultr_api_key'];
    // Only a key typed at the prompt is saved; one read from env files is already where it belongs.
    const entered = !apiKey;

    if (!apiKey) {
      console.log(chalk.blue('\n🔑 Vultr API Key Required'));
      console.log('To deploy to Vultr, you need to provide your Vultr API key.');
      console.log('You can get your API key from: https://my.vultr.com/settings/#settingsapi');
      console.log('');

      const action = await this.promptForCredential({
        varName: 'TF_VAR_vultr_api_key',
        promptMessage: 'Enter your Vultr API key:',
        isSecret: true,
        allowExit: true
      });

      if (action === 'exit') {
        return {
          isValid: false,
          message: 'Vultr API key not provided',
          details: 'Please set TF_VAR_vultr_api_key in your .env file and try again'
        };
      }

      if (action === 'skip') {
        return {
          isValid: false,
          message: 'Vultr API key is required',
          details: 'Cannot skip Vultr API key - it is required for deployment'
        };
      }

      apiKey = action;
    }

    const check = await checkVultrApiKey(apiKey);
    if (check === 'rejected') {
      return {
        isValid: false,
        message: 'Invalid Vultr API key',
        details: 'Vultr rejected the API key. Check TF_VAR_vultr_api_key and the key\'s IP access control list, then try again.'
      };
    }
    if (check === 'valid') {
      console.log(chalk.green('✅ Vultr API key is valid'));
    } else {
      console.log(chalk.yellow(`⚠️  Could not reach Vultr to verify the API key (${check.unreachable})`));
    }

    if (entered) {
      await this.saveVultrApiKey(apiKey, environment);
    }

    const status = check === 'valid' ? 'is valid' : 'could not be verified';
    return {
      isValid: true,
      message: entered ? `Vultr API key ${status} and has been saved` : `Vultr API key ${status}`
    };
  }

  /**
   * Save Vultr API key to the appropriate .env file
   */
  private async saveVultrApiKey(apiKey: string, environment: EnvironmentType): Promise<void> {
    try {
      const { writeEnvFile } = await import('./env');
      const { getInfrastructureWorkspaceRoot } = await import('./paths');

      const projectRoot = getInfrastructureWorkspaceRoot();
      const envFilePath = join(projectRoot, '.env.vultr');
      
      writeEnvFile(envFilePath, { 'TF_VAR_vultr_api_key': apiKey }, true);
      
      console.log(chalk.green(`✅ Vultr API key saved to ${envFilePath}`));
    } catch (error) {
      console.log(chalk.yellow(`⚠️  Failed to save API key to .env file: ${error}`));
    }
  }

  /**
   * Validate DigitalOcean credentials
   */
  private async validateDigitalOceanCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const token = envConfig['DIGITALOCEAN_TOKEN'] || envConfig['TF_VAR_digitalocean_token'];
    const region = envConfig['TF_VAR_digitalocean_region'];

    if (!token) {
      return {
        isValid: false,
        message: 'DigitalOcean credentials incomplete',
        details: 'Missing DIGITALOCEAN_TOKEN or TF_VAR_digitalocean_token in .env files'
      };
    }

    if (!region) {
      return {
        isValid: false,
        message: 'DigitalOcean region not specified',
        details: 'Missing TF_VAR_digitalocean_region in .env files'
      };
    }

    return {
      isValid: true,
      message: 'DigitalOcean credentials found in .env files'
    };
  }

  /**
   * Validate Hetzner Cloud credentials
   */
  private async validateHetznerCredentials(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    const token = getHetznerToken(envConfig);
    const location = getHetznerLocation(envConfig);

    if (!token) {
      return {
        isValid: false,
        message: 'Hetzner Cloud credentials incomplete',
        details: 'Missing HCLOUD_TOKEN, TF_VAR_hcloud_token, or TF_VAR_hetzner_token in .env files'
      };
    }

    if (!location) {
      return {
        isValid: false,
        message: 'Hetzner location not specified',
        details: 'Missing TF_VAR_hetzner_location or TF_VAR_hcloud_location in .env files (e.g. fsn1, nbg1, hel1)'
      };
    }

    return {
      isValid: true,
      message: 'Hetzner Cloud credentials found in .env files'
    };
  }

  /**
   * Interactive Hetzner credential validation with prompting
   */
  async validateHetznerCredentialsInteractive(envConfig: Record<string, string>, environment: EnvironmentType): Promise<CredentialValidationResult> {
    let token = getHetznerToken(envConfig);
    let location = getHetznerLocation(envConfig);

    if (!token) {
      console.log(chalk.blue('\nHetzner Cloud API Token Required'));
      console.log('To deploy to Hetzner Cloud, you need to provide your API token.');
      console.log('You can get your token from: https://console.hetzner.cloud/');
      console.log('');

      const action = await this.promptForCredential({
        varName: 'TF_VAR_hcloud_token',
        promptMessage: 'Enter your Hetzner Cloud API token:',
        isSecret: true,
        allowExit: true
      });

      if (action === 'exit') {
        return {
          isValid: false,
          message: 'Hetzner Cloud API token not provided',
          details: 'Please set TF_VAR_hcloud_token in your .env file and try again'
        };
      }

      if (action === 'skip') {
        return {
          isValid: false,
          message: 'Hetzner Cloud API token is required',
          details: 'Cannot skip Hetzner API token - it is required for deployment'
        };
      }

      token = getHetznerToken();
    }

    if (!location) {
      console.log(chalk.blue('\nHetzner Location Required'));
      console.log('Enter a Hetzner location (e.g. fsn1, nbg1, hel1).');
      console.log('');

      const action = await this.promptForCredential({
        varName: 'TF_VAR_hetzner_location',
        promptMessage: 'Enter your Hetzner location:',
        isSecret: false,
        allowExit: true
      });

      if (action === 'exit') {
        return {
          isValid: false,
          message: 'Hetzner location not provided',
          details: 'Please set TF_VAR_hetzner_location or TF_VAR_hcloud_location in your .env file and try again'
        };
      }

      if (action === 'skip') {
        return {
          isValid: false,
          message: 'Hetzner location is required',
          details: 'Cannot skip location - it is required for deployment'
        };
      }

      location = getHetznerLocation();
    }

    return {
      isValid: true,
      message: 'Hetzner Cloud credentials found in .env files'
    };
  }
} 