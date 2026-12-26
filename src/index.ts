#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { initializeDatabase, closeDatabase, setProgressToStderr } from './db/connection';
import { initCommand } from './commands/init';
import { projectsCommand } from './commands/projects';
import { deployCommand } from './commands/deploy';
import { destroyCommand } from './commands/destroy';
import { dnsCommand } from './commands/dns';
import { monitorCommand } from './commands/monitor';
import { validateCommand } from './commands/validate';
import { preflightCommand } from './commands/preflight';
import { statusCommand } from './commands/status';
import { configCommand } from './commands/config';
import { ipCommand } from './commands/ip';
import { clearFailedCommand } from './commands/clear-failed';
import { importStateCommand } from './commands/import-state';
import { repairCommand } from './commands/repair';
import { userDataCommand } from './commands/user-data';
import { syncFilesCommand } from './commands/sync-files';
import { updateCommand } from './commands/update';
import { migrateCommand } from './commands/migrate';
import { archiveCommand } from './commands/archive';
import { restoreCommand } from './commands/restore';
import { archivesCommand } from './commands/archives';
import { snapshotsCommand } from './commands/snapshots';
import { CLI_VERSION } from './utils/version';
import { emailCommand } from './commands/email';
import { costCommand, quietForCostJson } from './commands/cost';
import { isCostAll } from './utils/cost-argv';
import { skipsLocalState } from './utils/local-state-argv';
import { logger } from './utils/logger';
import { setWorkspaceRoot, getInfrastructureWorkspaceRoot } from './utils/paths';
import { registerWorkspace } from './cost/workspaces';
import { shutdownHandler } from './utils/shutdown';
import { enterJsonMode, jsonModeFor } from './utils/json-output';

process.on('SIGINT', shutdownHandler('SIGINT'));
process.on('SIGTERM', shutdownHandler('SIGTERM'));

async function main() {
  try {
    // Create CLI program early so --workspace-root can be applied before DB init
    const program = new Command();

    program
      .name('boundary-cli')
      .description('Boundary Cloud Infrastructure Management CLI')
      .version(CLI_VERSION)
      .option('-d, --debug', 'Enable debug mode')
      .option('-v, --verbose', 'Enable verbose output')
      .option('--log-file <path>', 'Log file path')
      .option('--workspace-root <path>', 'Workspace root directory')
      .hook('preAction', (thisCommand) => {
        const rootOpts = program.opts();
        const workspaceRoot = rootOpts['workspaceRoot'];
        if (workspaceRoot) {
          setWorkspaceRoot(workspaceRoot);
        }

        if (rootOpts['debug']) {
          logger.level = 'debug';
        } else if (rootOpts['verbose']) {
          logger.level = 'info';
        }

        logger.info('CLI started', {
          command: thisCommand.name(),
          options: Object.keys(rootOpts)
        });
      });

    // Record this workspace for `boundary-cli cost --all`; must never break a command.
    program.hook('preAction', () => {
      // `cost --all` runs from any directory; that directory isn't a workspace to record.
      if (isCostAll(process.argv)) return;
      try {
        registerWorkspace(getInfrastructureWorkspaceRoot());
      } catch (error) {
        logger.debug('Failed to register workspace', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    // Apply --workspace-root before DB init
    program.parseOptions(process.argv);
    const earlyOpts = program.opts();
    if (earlyOpts['workspaceRoot']) {
      setWorkspaceRoot(earlyOpts['workspaceRoot']);
    }

    // `cost --json` keeps stdout for its JSON; this must precede DB init and the preAction log.
    if (quietForCostJson(process.argv)) setProgressToStderr(true);
    // `archive`, `restore` and `archives` with --json: the same, and child output too.
    if (jsonModeFor(process.argv)) {
      enterJsonMode();
      setProgressToStderr(true);
    }

    // Initialize database (skip if SKIP_DB_INIT is set for testing, and for `cost --all` and
    // `user-data`, which must not create `.boundary/` in whatever directory they run from)
    if (!process.env['SKIP_DB_INIT'] && !skipsLocalState(process.argv)) {
      await initializeDatabase();
    }

    // Add commands
    initCommand(program);
    projectsCommand(program);
    deployCommand(program);
    destroyCommand(program);
    dnsCommand(program);
    monitorCommand(program);
    validateCommand(program);
    preflightCommand(program);
    statusCommand(program);
    configCommand(program);
    ipCommand(program);
    clearFailedCommand(program);
    importStateCommand(program);
    repairCommand(program);
    userDataCommand(program);
    syncFilesCommand(program);
    updateCommand(program);
    migrateCommand(program);
    archiveCommand(program);
    restoreCommand(program);
    archivesCommand(program);
    snapshotsCommand(program);
    emailCommand(program);
    costCommand(program);

    // Parse arguments
    await program.parseAsync();

  } catch (error) {
    console.error(chalk.red('❌ Fatal error:'), error);
    logger.error('Fatal error occurred', { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  } finally {
    // Clean up (only if database was initialized)
    if (!process.env['SKIP_DB_INIT']) {
      closeDatabase();
    }
  }
}

// Run the CLI
main().catch((error) => {
  console.error(chalk.red('❌ Unhandled error:'), error);
  process.exit(1);
});
