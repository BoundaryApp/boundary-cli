import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { table } from 'table';
import { db } from '../db/connection';
import { credentials } from '../db/schema';
import { logger } from '../utils/logger';
import { generateId } from '../utils/id';
import fs from 'fs-extra';
import { getBoundaryConfigPath } from '../utils/paths';

interface ConfigOptions {
  show?: boolean;
  set?: string;
  value?: string;
  reset?: boolean;
  credentials?: boolean;
}

export function configCommand(program: Command) {
  const config = program
    .command('config')
    .description('Manage CLI configuration')
    .option('-s, --show', 'Show current configuration')
    .option('--set <key>', 'Set configuration value')
    .option('--value <value>', 'Value for set operation')
    .option('-r, --reset', 'Reset to default configuration')
    .option('-c, --credentials', 'Manage credentials')
    .action(async (options) => {
      try {
        const configManager = new ConfigManager();
        
        if (options.show) {
          await configManager.showConfig();
        } else if (options.set) {
          await configManager.setConfig(options.set, options.value);
        } else if (options.reset) {
          await configManager.resetConfig();
        } else if (options.credentials) {
          await configManager.manageCredentials();
        } else {
          await configManager.showConfig();
        }
        
      } catch (error) {
        console.error(chalk.red('❌ Configuration operation failed:'), error);
        logger.error('Configuration operation failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });

  // Add subcommands
  config
    .command('show')
    .description('Show current configuration')
    .action(async () => {
      const configManager = new ConfigManager();
      await configManager.showConfig();
    });

  config
    .command('set <key> <value>')
    .description('Set configuration value')
    .action(async (key, value) => {
      const configManager = new ConfigManager();
      await configManager.setConfig(key, value);
    });

  config
    .command('reset')
    .description('Reset to default configuration')
    .action(async () => {
      const configManager = new ConfigManager();
      await configManager.resetConfig();
    });

  config
    .command('credentials')
    .description('Manage credentials')
    .action(async () => {
      const configManager = new ConfigManager();
      await configManager.manageCredentials();
    });
}

class ConfigManager {
  private configFile: string;

  constructor() {
    this.configFile = getBoundaryConfigPath();
  }

  async showConfig(): Promise<void> {
    console.log(chalk.blue.bold('📋 Current Configuration:'));
    
    const config = await this.loadConfig();
    
    const tableData = [
      ['Setting', 'Value', 'Source']
    ];

    // CLI Settings
    tableData.push(['Debug Mode', config.debug ? 'Enabled' : 'Disabled', 'Config File']);
    tableData.push(['Verbose Output', config.verbose ? 'Enabled' : 'Disabled', 'Config File']);
    tableData.push(['Log Level', config.logLevel, 'Config File']);
    tableData.push(['Output Format', config.outputFormat, 'Config File']);
    tableData.push(['Color Output', config.colorOutput ? 'Enabled' : 'Disabled', 'Config File']);

    // Provider Settings
    tableData.push(['Default Provider', config.defaultProvider, 'Config File']);
    tableData.push(['Default Environment', config.defaultEnvironment, 'Config File']);

    // Timeout Settings
    tableData.push(['Deployment Timeout', `${config.deploymentTimeout}s`, 'Config File']);
    tableData.push(['SSH Timeout', `${config.sshTimeout}s`, 'Config File']);
    tableData.push(['DNS Check Timeout', `${config.dnsCheckTimeout}s`, 'Config File']);

    console.log(table(tableData));

    // Show environment variables
    console.log(chalk.blue.bold('\n🌍 Environment Variables:'));
    const envVars = [
      'BOUNDARY_DEBUG',
      'BOUNDARY_VERBOSE',
      'BOUNDARY_LOG_LEVEL',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ZONE_ID',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY'
    ];

    for (const envVar of envVars) {
      const value = process.env[envVar];
      if (value) {
        console.log(`  ${envVar}: ${chalk.green('Set')}`);
      } else {
        console.log(`  ${envVar}: ${chalk.gray('Not set')}`);
      }
    }
  }

  async setConfig(key: string, value?: string): Promise<void> {
    let configValue = value;
    if (!configValue) {
      const { inputValue } = await inquirer.prompt([
        {
          type: 'input',
          name: 'inputValue',
          message: `Enter value for ${key}:`,
          validate: (input: string) => input.length > 0 || 'Value is required'
        }
      ]);
      configValue = inputValue;
    }

    const config = await this.loadConfig();
    
    // Validate and set the configuration
    switch (key) {
      case 'debug':
        config.debug = configValue!.toLowerCase() === 'true';
        break;
      case 'verbose':
        config.verbose = configValue!.toLowerCase() === 'true';
        break;
      case 'logLevel':
        if (!['debug', 'info', 'warn', 'error'].includes(configValue!.toLowerCase())) {
          throw new Error('Invalid log level. Must be: debug, info, warn, error');
        }
        config.logLevel = configValue!.toLowerCase();
        break;
      case 'outputFormat':
        if (!['table', 'json', 'yaml'].includes(configValue!.toLowerCase())) {
          throw new Error('Invalid output format. Must be: table, json, yaml');
        }
        config.outputFormat = configValue!.toLowerCase();
        break;
      case 'colorOutput':
        config.colorOutput = configValue!.toLowerCase() === 'true';
        break;
      case 'defaultProvider':
        if (!['hetzner', 'vultr', 'digitalocean', 'scaleway', 'oci', 'aws', 'gcp', 'azure'].includes(configValue!.toLowerCase())) {
          throw new Error('Invalid provider. Must be: hetzner, vultr, digitalocean, scaleway, oci, aws, gcp, azure');
        }
        config.defaultProvider = configValue!.toLowerCase();
        break;
      case 'defaultEnvironment':
        if (!configValue || configValue.trim() === '') {
          throw new Error('Environment name cannot be empty');
        }
        config.defaultEnvironment = configValue!.toLowerCase();
        break;
      case 'deploymentTimeout':
        const deploymentTimeout = parseInt(configValue!);
        if (isNaN(deploymentTimeout) || deploymentTimeout < 60) {
          throw new Error('Deployment timeout must be a number >= 60 seconds');
        }
        config.deploymentTimeout = deploymentTimeout;
        break;
      case 'sshTimeout':
        const sshTimeout = parseInt(configValue!);
        if (isNaN(sshTimeout) || sshTimeout < 30) {
          throw new Error('SSH timeout must be a number >= 30 seconds');
        }
        config.sshTimeout = sshTimeout;
        break;
      case 'dnsCheckTimeout':
        const dnsCheckTimeout = parseInt(configValue!);
        if (isNaN(dnsCheckTimeout) || dnsCheckTimeout < 10) {
          throw new Error('DNS check timeout must be a number >= 10 seconds');
        }
        config.dnsCheckTimeout = dnsCheckTimeout;
        break;
      default:
        throw new Error(`Unknown configuration key: ${key}`);
    }

    await this.saveConfig(config);
    console.log(chalk.green(`✅ Set ${key} = ${configValue}`));
  }

  async resetConfig(): Promise<void> {
    const { confirm } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: 'Are you sure you want to reset all configuration to defaults?',
        default: false
      }
    ]);

    if (!confirm) {
      console.log(chalk.yellow('Configuration reset cancelled'));
      return;
    }

    const defaultConfig = this.getDefaultConfig();
    await this.saveConfig(defaultConfig);
    
    console.log(chalk.green('✅ Configuration reset to defaults'));
  }

  async manageCredentials(): Promise<void> {
    console.log(chalk.blue.bold('🔐 Credential Management:'));
    
    const { action } = await inquirer.prompt([
      {
        type: 'list',
        name: 'action',
        message: 'What would you like to do?',
        choices: [
          { name: 'List credentials', value: 'list' },
          { name: 'Add credentials', value: 'add' },
          { name: 'Remove credentials', value: 'remove' },
          { name: 'Test credentials', value: 'test' }
        ]
      }
    ]);

    switch (action) {
      case 'list':
        await this.listCredentials();
        break;
      case 'add':
        await this.addCredentials();
        break;
      case 'remove':
        await this.removeCredentials();
        break;
      case 'test':
        await this.testCredentials();
        break;
    }
  }

  private async loadConfig(): Promise<any> {
    try {
      if (await fs.pathExists(this.configFile)) {
        const configData = await fs.readJson(this.configFile);
        return { ...this.getDefaultConfig(), ...configData };
      }
    } catch (error) {
      logger.warn('Failed to load config file, using defaults', { error: error instanceof Error ? error.message : String(error) });
    }
    
    return this.getDefaultConfig();
  }

  private async saveConfig(config: any): Promise<void> {
    await fs.writeJson(this.configFile, config, { spaces: 2 });
  }

  private getDefaultConfig(): any {
    return {
      debug: false,
      verbose: false,
      logLevel: 'info',
      outputFormat: 'table',
      colorOutput: true,
      defaultProvider: 'vultr',
      defaultEnvironment: 'dev',
      deploymentTimeout: 1800,
      sshTimeout: 300,
      dnsCheckTimeout: 30,
      dnsPropagationDelay: 60,
      monitoringInterval: 30,
      monitoringMaxAttempts: 120,
      apiTimeout: 30,
      apiRetries: 3,
      cacheTtl: 3600,
      cacheEnabled: true,
      strictValidation: true,
      skipProviderValidation: false
    };
  }

  private async listCredentials(): Promise<void> {
    const storedCredentials = await db.select().from(credentials);
    
    if (storedCredentials.length === 0) {
      console.log(chalk.yellow('No stored credentials found'));
      return;
    }

    const tableData = [
      ['Provider', 'Environment', 'Type', 'Created']
    ];

    for (const cred of storedCredentials) {
      tableData.push([
        cred.provider,
        cred.environment,
        cred.credentialType,
        cred.createdAt?.toLocaleDateString() || 'N/A'
      ]);
    }

    console.log(table(tableData));
  }

  private async addCredentials(): Promise<void> {
    const { provider, environment, credentialType } = await inquirer.prompt([
      {
        type: 'list',
        name: 'provider',
        message: 'Select provider:',
        choices: ['hetzner', 'vultr', 'digitalocean', 'scaleway', 'oci', 'aws', 'gcp', 'azure', 'cloudflare', 'route53']
      },
      {
        type: 'input',
        name: 'environment',
        message: 'Enter environment name:',
        validate: (input: string) => {
          if (!input || input.trim() === '') {
            return 'Environment name cannot be empty';
          }
          return true;
        }
      },
      {
        type: 'list',
        name: 'credentialType',
        message: 'Select credential type:',
        choices: ['api_token', 'access_key', 'service_account']
      }
    ]);

    // TODO: Implement credential encryption and storage
    console.log(chalk.yellow('Credential storage not yet implemented'));
  }

  private async removeCredentials(): Promise<void> {
    console.log(chalk.yellow('Credential removal not yet implemented'));
  }

  private async testCredentials(): Promise<void> {
    console.log(chalk.yellow('Credential testing not yet implemented'));
  }
} 