import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import path from 'path';
import type { DNSProvider, ConflictResolutionStrategy } from '../types';
import { logger } from '../utils/logger';
import { DNSManager } from '../services/dns-manager';
import {
  CONFLICT_STRATEGIES,
  describeChange,
  detectConflicts,
  findProtectedChanges,
  isConflictStrategy,
  planConflictResolution,
  planIpUpdate,
  type DnsChange,
} from '../services/dns-changes';
import { collectStateDnsRecords } from '../utils/domain-ownership';
import { getInfrastructureWorkspaceRoot } from '../utils/paths';
import { applyMergedEnvToProcess, loadEnvFile } from '../utils/env';

export interface DNSCommandOptions {
  provider?: DNSProvider;
  domains?: string;
  ip?: string;
  zoneId?: string;
  interactive?: boolean;
  strategy?: string;
  newIp?: string;
  hostedZoneId?: string;
  awsProfile?: string;
  environment?: string;
  allowSharedDomains?: boolean;
  yes?: boolean;
}

const IP_PATTERN = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

/**
 * Options shared by `dns` and its subcommands, so they work before or after the subcommand name.
 * (No `-d` short flag for --domains: the global `-d, --debug` takes it.)
 */
function addSharedOptions(cmd: Command): Command {
  return cmd
    .option('-p, --provider <provider>', 'DNS provider (cloudflare, route53)')
    .option('--domains <domains>', 'Comma-separated list of domains')
    .option('-z, --zone-id <zoneId>', 'Cloudflare zone ID')
    .option('-r, --hosted-zone-id <hostedZoneId>', 'AWS Route53 hosted zone ID')
    .option('-a, --aws-profile <awsProfile>', 'AWS profile name')
    .option(
      '-e, --environment <environment>',
      "Environment whose own Terraform-managed records may be changed (others' are protected)"
    )
    .option('--allow-shared-domains', "Allow changing records managed by another environment's Terraform state")
    .option('-y, --yes', 'Apply changes without the confirmation prompt');
}

function requireProvider(opts: DNSCommandOptions): DNSProvider {
  if (!opts.provider) {
    throw new Error('--provider is required (cloudflare or route53)');
  }
  return opts.provider;
}

function requireDomains(opts: DNSCommandOptions): string[] {
  const domains = (opts.domains ?? '')
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
  if (domains.length === 0) {
    throw new Error('--domains is required (comma-separated)');
  }
  return domains;
}

function requireIp(value: string | undefined, flag: string): string {
  if (!value || !IP_PATTERN.test(value)) {
    throw new Error(`${flag} must be an IPv4 address`);
  }
  return value;
}

function requireStrategy(value: string | undefined): ConflictResolutionStrategy {
  if (!isConflictStrategy(value)) {
    throw new Error(`--strategy must be one of: ${CONFLICT_STRATEGIES.join(', ')}`);
  }
  return value;
}

/** Load `.env.cloudflare` and `.env.cloudflare.<environment>` from the workspace, as deploy does. */
function loadDnsCredentials(environment?: string): void {
  const root = getInfrastructureWorkspaceRoot();
  applyMergedEnvToProcess(
    loadEnvFile(path.join(root, '.env.cloudflare')),
    environment ? loadEnvFile(path.join(root, `.env.cloudflare.${environment}`)) : {}
  );
}

function createManager(opts: DNSCommandOptions, domains: string[]): DNSManager {
  loadDnsCredentials(opts.environment);
  return new DNSManager({
    provider: requireProvider(opts),
    domains,
    zoneId: opts.zoneId,
    hostedZoneId: opts.hostedZoneId,
    awsProfile: opts.awsProfile,
    environment: opts.environment,
    workspaceRoot: getInfrastructureWorkspaceRoot(),
  });
}

/** Record ID → environment whose `.boundary/<env>/<provider>/terraform.tfstate` manages it. */
async function loadRecordOwners(): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  const boundaryDir = path.resolve(getInfrastructureWorkspaceRoot(), '.boundary');
  for (const state of await collectStateDnsRecords(boundaryDir)) {
    for (const record of state.records) {
      owners.set(record.id, state.environment);
    }
  }
  return owners;
}

/**
 * Show the planned changes, refuse ones that touch another environment's Terraform-managed
 * records (unless --allow-shared-domains), confirm, then apply.
 */
export async function applyPlannedChanges(
  manager: Pick<DNSManager, 'applyChanges'>,
  changes: DnsChange[],
  opts: DNSCommandOptions,
  owners: Map<string, string>,
  confirm: () => Promise<boolean> = confirmChanges
): Promise<boolean> {
  if (changes.length === 0) {
    console.log(chalk.green('✅ Nothing to change'));
    return false;
  }

  console.log(chalk.blue('\nPlanned DNS changes:'));
  for (const change of changes) {
    console.log(`  ${describeChange(change, owners)}`);
  }

  const blocked = findProtectedChanges(changes, owners, opts.environment);
  if (blocked.length > 0) {
    const envs = [...new Set(blocked.map((b) => b.owner))];
    const message =
      `${blocked.length} change(s) would modify records managed by ${envs.map((e) => `'${e}'`).join(', ')}. ` +
      `Change those with \`boundary-cli deploy ${envs[0]}\` (the next deploy would revert a manual edit anyway).`;
    if (!opts.allowSharedDomains) {
      throw new Error(`${message} To change them here regardless, pass --allow-shared-domains.`);
    }
    console.log(chalk.yellow(`⚠️  ${message} Continuing because of --allow-shared-domains.`));
  }

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      throw new Error('Refusing to change DNS records without confirmation; re-run with --yes');
    }
    if (!(await confirm())) {
      console.log(chalk.yellow('Cancelled — no DNS changes made'));
      return false;
    }
  }

  await manager.applyChanges(changes);
  return true;
}

async function confirmChanges(): Promise<boolean> {
  const { confirm } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'confirm',
      message: 'Apply these DNS changes?',
      default: false,
    },
  ]);
  return confirm;
}

async function promptStrategy(): Promise<ConflictResolutionStrategy> {
  const { strategy } = await inquirer.prompt([
    {
      type: 'list',
      name: 'strategy',
      message: 'Choose conflict resolution strategy:',
      choices: [
        { name: 'Remove all existing A records', value: 'remove_all' },
        {
          name: 'Replace all with one record for the new IP',
          value: 'replace_all',
        },
        { name: 'Keep first record, remove others', value: 'keep_first' },
        { name: 'Update all records to the new IP', value: 'update_all' },
      ],
    },
  ]);
  return strategy;
}

async function promptForIp(): Promise<string> {
  const { ip } = await inquirer.prompt([
    {
      type: 'input',
      name: 'ip',
      message: 'Enter the target IP address:',
      validate: (input: string) => IP_PATTERN.test(input) || 'Please enter a valid IP address',
    },
  ]);
  return ip;
}

async function resolveConflicts(
  opts: DNSCommandOptions,
  domains: string[],
  strategy: ConflictResolutionStrategy,
  ip: string
): Promise<void> {
  const manager = createManager(opts, domains);
  const conflicts = detectConflicts(await manager.getRecords());
  if (conflicts.length === 0) {
    console.log(chalk.green('✅ No conflicts to resolve'));
    return;
  }
  const changes = planConflictResolution(conflicts, strategy, ip);
  await applyPlannedChanges(manager, changes, opts, await loadRecordOwners());
}

async function updateRecords(opts: DNSCommandOptions, domains: string[], ip: string): Promise<void> {
  const manager = createManager(opts, domains);
  const changes = planIpUpdate(domains, await manager.getRecords(), ip);
  await applyPlannedChanges(manager, changes, opts, await loadRecordOwners());
}

async function printCheck(opts: DNSCommandOptions, domains: string[]): Promise<number> {
  const manager = createManager(opts, domains);
  const records = await manager.getRecords();
  const owners = await loadRecordOwners();

  for (const domain of domains) {
    const forDomain = records.filter((r) => r.domain === domain && r.recordType === 'A');
    if (forDomain.length === 0) {
      console.log(`  ${domain}: no A records`);
    }
    for (const record of forDomain) {
      const owner = owners.get(record.id);
      console.log(`  ${domain} A ${record.value}${owner ? ` (managed by '${owner}')` : ''}`);
    }
  }

  const conflicts = detectConflicts(records);
  if (conflicts.length > 0) {
    console.log(chalk.yellow(`⚠️  ${conflicts.length} domain(s) with multiple A records`));
  } else {
    console.log(chalk.green('✅ No conflicts detected'));
  }
  return conflicts.length;
}

function action(fn: (opts: DNSCommandOptions) => Promise<void>) {
  return async (_opts: unknown, cmd: Command) => {
    try {
      await fn(cmd.optsWithGlobals() as DNSCommandOptions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(chalk.red('❌ DNS operation failed:'), message);
      logger.error('DNS operation failed', { error: message });
      process.exit(1);
    }
  };
}

export function dnsCommand(program: Command) {
  const dns = addSharedOptions(
    program
      .command('dns')
      .description('Check DNS records, point domains at an IP, and resolve conflicts')
      .option('-i, --ip <ip>', 'Point the domains at this IP after checking')
      .option('--interactive', 'Prompt for a strategy when conflicts are found')
  ).action(
    action(async (opts) => {
      const domains = requireDomains(opts);
      logger.info('DNS command executed', {
        provider: opts.provider,
        domains,
        ip: opts.ip,
      });

      console.log(chalk.blue('🔍 Checking DNS records...'));
      const conflictCount = await printCheck(opts, domains);

      if (conflictCount > 0 && opts.interactive) {
        const strategy = await promptStrategy();
        const ip = opts.ip ? requireIp(opts.ip, '--ip') : await promptForIp();
        await resolveConflicts(opts, domains, strategy, ip);
      }
      if (opts.ip) {
        await updateRecords(opts, domains, requireIp(opts.ip, '--ip'));
      }
    })
  );

  addSharedOptions(dns.command('check').description('Show A records (and which environment manages them)')).action(
    action(async (opts) => {
      await printCheck(opts, requireDomains(opts));
    })
  );

  // -i/--ip and --interactive are declared on `dns`; commander parses parent options after the
  // subcommand name too, so redeclaring them here would leave the subcommand's copy unset.
  addSharedOptions(
    dns.command('update').description('Point each domain at an IP given with -i/--ip (update or create its A record)')
  ).action(
    action(async (opts) => {
      await updateRecords(opts, requireDomains(opts), requireIp(opts.ip, '--ip'));
    })
  );

  addSharedOptions(dns.command('resolve-conflicts').description('Resolve domains that have multiple A records'))
    .requiredOption('-n, --new-ip <newIp>', 'IP used by replace_all / update_all')
    .requiredOption('-s, --strategy <strategy>', `Resolution strategy (${CONFLICT_STRATEGIES.join(', ')})`)
    .action(
      action(async (opts) => {
        const strategy = requireStrategy(opts.strategy);
        await resolveConflicts(opts, requireDomains(opts), strategy, requireIp(opts.newIp, '--new-ip'));
      })
    );

  addSharedOptions(
    dns
      .command('detect-deployments')
      .description('Detect deployments that share domains (from the database); --interactive offers to resolve them')
  ).action(
    action(async (opts) => {
      const manager = createManager(opts, []);
      const result = await manager.detectDeployments();
      manager.displayDeploymentResults(result);

      if (!opts.interactive || result.conflict_count === 0) {
        return;
      }
      const { resolve } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'resolve',
          message: 'Resolve these conflicts now?',
          default: false,
        },
      ]);
      if (resolve) {
        const domains = Object.keys(result.conflicts);
        await resolveConflicts(opts, domains, await promptStrategy(), await promptForIp());
      }
    })
  );
}
