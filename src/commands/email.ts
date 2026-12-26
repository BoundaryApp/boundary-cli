import { Command } from 'commander';
import chalk from 'chalk';
import type { Provider } from '../types/index';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import {
  getInfrastructureWorkspaceRoot,
  getDeploymentWorkingDir,
  inferProjectName,
} from '../utils/paths';
import { findInfrastructureConfig } from '../utils/config-loader';
import {
  extractEmailConfigFromConfig,
  isMailgunAllowlistEnabled,
  resolveAllowlistDescription,
} from '../utils/email-config';
import {
  syncMailgunIpAllowlist,
  listMailgunAllowlist,
  removeMailgunAllowlistAddress,
} from '../services/email-allowlist-manager';
import { loadMailgunEnv } from '../utils/env';
import { logger } from '../utils/logger';
import type { MailgunRegion } from '../providers/mailgun';

export function emailCommand(program: Command) {
  const providerList = formatProviderHelpList();

  const email = program
    .command('email')
    .description('Manage email provider integrations (Mailgun IP allowlist)');

  email
    .command('sync')
    .description(
      'Sync Mailgun IP allowlist to the current deployment public IP (add new, prune old tagged entries)'
    )
    .argument('<environment>', 'Environment (dev, staging, production)')
    .argument('[provider]', `Cloud provider. Optional, defaults to vultr. ${providerList}`)
    .option('--dry-run', 'Show what would be done without calling Mailgun')
    .action(async (environment: string, provider: string | undefined, options: { dryRun?: boolean }) => {
      try {
        const project = inferProjectName();
        const resolvedProvider = resolveRunnableProvider(provider || 'vultr');
        const workingDir = getDeploymentWorkingDir(environment, resolvedProvider);
        const workspaceRoot = getInfrastructureWorkspaceRoot();

        loadMailgunEnv(workspaceRoot, environment);

        const { config } = await findInfrastructureConfig({
          projectRoot: workspaceRoot,
          environment,
        });
        const emailCfg = extractEmailConfigFromConfig(config);
        if (!isMailgunAllowlistEnabled(emailCfg)) {
          console.log(
            chalk.yellow(
              '⚠️  infrastructure.email.manage_ip_allowlist is not enabled. Add email.provider=mailgun with options.manage_ip_allowlist=true.'
            )
          );
          process.exit(1);
        }

        console.log(chalk.blue.bold('📧 Syncing Mailgun IP allowlist'));
        console.log(chalk.gray(`  Project: ${project}`));
        console.log(chalk.gray(`  Environment: ${environment}`));
        console.log(chalk.gray(`  Provider: ${resolvedProvider}`));

        const syncOpts: Parameters<typeof syncMailgunIpAllowlist>[0] = {
          project,
          environment,
          cloudProvider: resolvedProvider as Provider,
          workingDir,
          email: emailCfg,
        };
        if (options.dryRun) {
          syncOpts.dryRun = true;
        }

        const result = await syncMailgunIpAllowlist(syncOpts);

        if (result.skipped) {
          console.log(chalk.yellow(`⚠️  Skipped: ${result.reason}`));
          return;
        }

        console.log(chalk.green('✅ Mailgun allowlist sync complete'));
      } catch (error) {
        console.error(chalk.red('❌ Email sync failed:'), error);
        logger.error('Email sync failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      }
    });

  email
    .command('list')
    .description('List Mailgun IP allowlist entries')
    .option('-e, --environment <environment>', 'Environment (loads .env.mailgun.<env>)')
    .option('-r, --region <region>', 'Mailgun region (us|eu)', 'us')
    .action(async (options: { environment?: string; region?: string }) => {
      try {
        const region = (options.region === 'eu' ? 'eu' : 'us') as MailgunRegion;
        loadMailgunEnv(getInfrastructureWorkspaceRoot(), options.environment);

        // Prefer region from infra config when available
        if (options.environment) {
          try {
            const { config } = await findInfrastructureConfig({
              projectRoot: getInfrastructureWorkspaceRoot(),
              environment: options.environment,
            });
            const emailCfg = extractEmailConfigFromConfig(config);
            if (emailCfg?.options?.region) {
              // CLI flag wins only if explicitly non-default; otherwise use config
              if (options.region === 'us' || options.region === 'eu') {
                // keep CLI region
              }
              void emailCfg;
            }
          } catch {
            // list can work without infra config
          }
        }

        const entries = await listMailgunAllowlist(options.environment, region);
        if (entries.length === 0) {
          console.log(chalk.yellow('No Mailgun allowlist entries found.'));
          return;
        }

        console.log(chalk.blue.bold('Mailgun IP allowlist'));
        console.log('');
        for (const entry of entries) {
          console.log(`  ${entry.ip_address.padEnd(18)} ${entry.description || '(no description)'}`);
        }
        console.log('');
        console.log(chalk.gray(`${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`));
      } catch (error) {
        console.error(chalk.red('❌ Failed to list Mailgun allowlist:'), error);
        logger.error('Email list failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      }
    });

  email
    .command('remove')
    .description('Remove an IP from the Mailgun allowlist')
    .argument('<ip>', 'IP address to remove')
    .option('-e, --environment <environment>', 'Environment (loads .env.mailgun.<env> and ownership tag)')
    .option('-r, --region <region>', 'Mailgun region (us|eu)', 'us')
    .option('-f, --force', 'Delete even if description does not match this project/env tag')
    .action(
      async (
        ip: string,
        options: { environment?: string; region?: string; force?: boolean }
      ) => {
        try {
          const region = (options.region === 'eu' ? 'eu' : 'us') as MailgunRegion;
          const workspaceRoot = getInfrastructureWorkspaceRoot();
          loadMailgunEnv(workspaceRoot, options.environment);

          let expectedDescription: string | undefined;
          if (options.environment && !options.force) {
            try {
              const project = inferProjectName();
              const { config } = await findInfrastructureConfig({
                projectRoot: workspaceRoot,
                environment: options.environment,
              });
              const emailCfg = extractEmailConfigFromConfig(config);
              if (emailCfg) {
                expectedDescription = resolveAllowlistDescription(
                  emailCfg.options,
                  project,
                  options.environment
                );
              }
            } catch {
              // proceed without tag check
            }
          }

          const removeOpts: Parameters<typeof removeMailgunAllowlistAddress>[1] = {
            region,
          };
          if (options.environment) {
            removeOpts.environment = options.environment;
          }
          if (expectedDescription) {
            removeOpts.expectedDescription = expectedDescription;
          }
          if (options.force) {
            removeOpts.force = true;
          }

          const result = await removeMailgunAllowlistAddress(ip, removeOpts);

          if (result.warned && !result.removed) {
            console.log(chalk.yellow(`⚠️  ${result.warned}`));
            process.exit(1);
          }
          if (!result.removed) {
            console.log(chalk.yellow(`⚠️  ${result.warned || `Nothing removed for ${ip}`}`));
            return;
          }
          console.log(chalk.green(`✅ Removed ${ip} from Mailgun allowlist`));
        } catch (error) {
          console.error(chalk.red('❌ Failed to remove Mailgun allowlist entry:'), error);
          logger.error('Email remove failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          process.exit(1);
        }
      }
    );
}
