import { Command } from 'commander';
import chalk from 'chalk';
import type { ReservedIP } from '../types/index';
import { IPManager } from '../services/ip-manager';

export function ipCommand(program: Command) {
  const ip = program
    .command('ip')
    .description('Manage reserved IPs across cloud providers')
    .option('-p, --provider <provider>', 'Cloud provider (vultr, hetzner, digitalocean; IP allocation is incomplete — see docs/KNOWN_GAPS.md)', 'vultr')
    .option('-r, --region <region>', 'Region for IP operations')
    .option('--project <project>', 'Project name for IP allocation')
    .option('--environment <environment>', 'Environment name for IP allocation')
    .option('--label <label>', 'Custom label for IP allocation')
    .option('--dry-run', 'Show what would be done without actually doing it')
    .option('--max-age-days <days>', 'Maximum age in days for cleanup operations', '7');

  const ipManager = new IPManager();

  // List command
  ip.command('list')
    .description('List all reserved IPs for a provider')
    .action(async (options) => {
      try {
        if (!options.region) {
          console.error(chalk.red('❌ Region is required for list command'));
          process.exit(1);
        }
        const reservedIPs = await ipManager.list(options.provider, options.region);
        displayReservedIPs(reservedIPs, options.region);
      } catch (error) {
        console.error(chalk.red('❌ Failed to list reserved IPs:'), error);
        process.exit(1);
      }
    });

  // Allocate command
  ip.command('allocate')
    .description('Allocate a new reserved IP or reuse an available one')
    .action(async (options) => {
      try {
        if (!options.region || !options.project || !options.environment) {
          console.error(chalk.red('❌ Region, project, and environment are required for allocate command'));
          process.exit(1);
        }
        const reservedIP = await ipManager.allocate({
          provider: options.provider,
          region: options.region,
          project: options.project,
          environment: options.environment,
          label: options.label
        });
        console.log(chalk.green('✅ Successfully allocated reserved IP:'));
        displayReservedIP(reservedIP);
      } catch (error) {
        console.error(chalk.red('❌ Failed to allocate reserved IP:'), error);
        process.exit(1);
      }
    });

  // Release command
  ip.command('release')
    .description('Release a reserved IP')
    .argument('<ip-id>', 'ID of the reserved IP to release')
    .action(async (ipId, options) => {
      try {
        await ipManager.release(ipId);
        console.log(chalk.green(`✅ Successfully released reserved IP: ${ipId}`));
      } catch (error) {
        console.error(chalk.red('❌ Failed to release reserved IP:'), error);
        process.exit(1);
      }
    });

  // Register command
  ip.command('register')
    .description('Register an existing IP (manual)')
    .requiredOption('--provider <provider>', 'Cloud provider')
    .requiredOption('--region <region>', 'Region')
    .requiredOption('--ip <ip>', 'IP address')
    .option('--label <label>', 'Label')
    .option('--project <project>', 'Project')
    .option('--environment <environment>', 'Environment')
    .action(async (options) => {
      try {
        const ip: Omit<ReservedIP, 'createdAt'> = {
          id: options.ip,
          provider: options.provider,
          region: options.region,
          ip: options.ip,
          label: options.label,
          status: 'available',
          project: options.project,
          environment: options.environment,
          manualRegistration: true,
          metadata: {} // Use empty object to satisfy Record<string, any>
        };
        const registered = await ipManager.register(ip);
        console.log(chalk.green('✅ Successfully registered IP:'));
        displayReservedIP(registered);
      } catch (error) {
        console.error(chalk.red('❌ Failed to register IP:'), error);
        process.exit(1);
      }
    });

  // Cleanup command
  ip.command('cleanup')
    .description('Clean up unused reserved IPs older than specified days')
    .action(async (options) => {
      try {
        if (!options.region) {
          console.error(chalk.red('❌ Region is required for cleanup command'));
          process.exit(1);
        }
        const maxAgeDays = parseInt(options.maxAgeDays, 10) || 7;
        const unused = await ipManager.cleanup(options.provider, options.region, maxAgeDays);
        if (unused.length === 0) {
          console.log(chalk.green(`✅ No unused reserved IPs found in region ${options.region}`));
        } else {
          console.log(chalk.green(`✅ Found ${unused.length} unused reserved IPs older than ${maxAgeDays} days:`));
          unused.forEach(ip => displayReservedIP(ip));
        }
      } catch (error) {
        console.error(chalk.red('❌ Failed to cleanup unused IPs:'), error);
        process.exit(1);
      }
    });
}

function displayReservedIPs(reservedIPs: ReservedIP[], region: string): void {
  console.log(chalk.blue.bold(`\n📋 Reserved IPs in region: ${region}`));
  console.log(chalk.blue('─'.repeat(80)));
  if (reservedIPs.length === 0) {
    console.log(chalk.yellow('No reserved IPs found'));
    return;
  }
  console.log(chalk.white.bold('ID'.padEnd(15) + 'IP'.padEnd(18) + 'Status'.padEnd(12) + 'Project'.padEnd(15) + 'Environment'.padEnd(15) + 'Created'));
  console.log(chalk.blue('─'.repeat(80)));
  reservedIPs.forEach(ip => {
    const status = ip.status === 'in_use' ? chalk.red('In Use') : chalk.green('Available');
    const project = ip.project || '-';
    const environment = ip.environment || '-';
    const created = ip.createdAt ? ip.createdAt.toLocaleDateString() : '-';
    console.log(
      (ip.id || '').padEnd(15) +
      (ip.ip || '').padEnd(18) +
      status.padEnd(12) +
      project.padEnd(15) +
      environment.padEnd(15) +
      created
    );
  });
  console.log(chalk.blue('─'.repeat(80)));
  console.log(chalk.gray(`Total: ${reservedIPs.length} reserved IPs`));
}

function displayReservedIP(reservedIP: ReservedIP): void {
  console.log(chalk.blue('─'.repeat(50)));
  console.log(chalk.white.bold('ID:') + ' ' + reservedIP.id);
  console.log(chalk.white.bold('IP:') + ' ' + reservedIP.ip);
  console.log(chalk.white.bold('Region:') + ' ' + reservedIP.region);
  console.log(chalk.white.bold('Status:') + ' ' + (reservedIP.status === 'in_use' ? chalk.red('In Use') : chalk.green('Available')));
  if (reservedIP.project) console.log(chalk.white.bold('Project:') + ' ' + reservedIP.project);
  if (reservedIP.environment) console.log(chalk.white.bold('Environment:') + ' ' + reservedIP.environment);
  if (reservedIP.label) console.log(chalk.white.bold('Label:') + ' ' + reservedIP.label);
  console.log(chalk.white.bold('Created:') + ' ' + (reservedIP.createdAt ? reservedIP.createdAt.toLocaleString() : '-'));
  console.log(chalk.blue('─'.repeat(50)));
} 