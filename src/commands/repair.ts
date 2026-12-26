import { Command } from 'commander';
import chalk from 'chalk';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs-extra';
import { table } from 'table';
import { DeployManager } from './deploy';
import type { DeployOptions } from './deploy';
import {
  ImportStateCliError,
  runImportStateCli,
  type ImportStateCliOptions
} from './import-state';
import {
  getInfrastructureWorkspaceRoot,
  getDeploymentWorkingDir,
  inferProjectName
} from '../utils/paths';
import { resolveRunnableProvider } from '../utils/provider-aliases';
import type { Provider } from '../types';
import {
  loadDeploymentsWithDrift,
  type DeploymentDriftRow,
  type RepairDriftFilter
} from '../utils/repair-drift';
import { logger } from '../utils/logger';

const STEP_CHOICES = ['generate', 'init', 'import'] as const;
export type RepairStep = (typeof STEP_CHOICES)[number];

function parseSteps(csv: string | undefined): RepairStep[] {
  const raw = (csv ?? 'generate,init,import')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: RepairStep[] = [];
  for (const s of raw) {
    if (!STEP_CHOICES.includes(s as RepairStep)) {
      throw new Error(`Invalid step "${s}". Use: ${STEP_CHOICES.join(', ')}`);
    }
    if (!out.includes(s as RepairStep)) {
      out.push(s as RepairStep);
    }
  }
  if (out.length === 0) {
    throw new Error('At least one step is required');
  }
  return out;
}

function parseStatuses(csv: string | undefined): string[] | undefined {
  if (!csv?.trim()) return undefined;
  return csv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function runTerraformInit(cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('terraform', ['init', '-upgrade', '-input=false'], {
      cwd,
      stdio: 'inherit',
      env: process.env
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`terraform init exited with code ${code}`));
    });
    child.on('error', (err) => reject(err));
  });
}

function formatDriftKinds(row: DeploymentDriftRow): string {
  return row.driftKinds.join(', ');
}

async function runRepairForRow(
  row: DeploymentDriftRow,
  steps: RepairStep[],
  saveDb: boolean
): Promise<void> {
  const { projectName, environmentName, provider, deploymentPath } = row;
  const workingDir = getDeploymentWorkingDir(environmentName, provider);
  const deployOpts: DeployOptions = {
    project: projectName,
    environment: environmentName,
    provider: provider as Provider,
    generateOnly: true,
    dryRun: false,
    skipPreflight: true,
    skipDnsChecks: true,
    workingDir
  };

  let ranInit = false;

  if (steps.includes('generate') && row.needsGenerate) {
    console.log(
      chalk.blue(
        `\n▶ generate: ${projectName} / ${environmentName} / ${provider}`
      )
    );
    const dm = new DeployManager();
    await dm.deploy(deployOpts);
  }

  if (steps.includes('init')) {
    const mainTf = path.join(deploymentPath, 'main.tf');
    if (!(await fs.pathExists(mainTf))) {
      console.log(
        chalk.yellow(`  skip init (no main.tf — run generate first or fix path)`)
      );
    } else {
      console.log(chalk.blue(`\n▶ terraform init: ${deploymentPath}`));
      await runTerraformInit(deploymentPath);
      ranInit = true;
    }
  }

  if (steps.includes('import') && row.needsImport) {
    console.log(
      chalk.blue(
        `\n▶ import-state (discover + from-db): ${projectName} / ${environmentName} / ${provider}`
      )
    );
    const importOpts: ImportStateCliOptions = {
      discover: true,
      fromDb: true,
      strictImports: false
    };
    if (ranInit) importOpts.skipInit = true;
    if (saveDb) importOpts.saveDb = true;
    await runImportStateCli(projectName, environmentName, provider, importOpts);
  } else if (steps.includes('import') && !row.needsImport) {
    console.log(chalk.gray(`  skip import (state looks healthy for this row)`));
  }
}

export function repairCommand(program: Command) {
  program
    .command('repair')
    .description(
      'Detect drift between database deployments and .boundary/ + Terraform state; optionally regenerate, init, and import'
    )
    .option('-p, --project <project>', 'Filter by project name (default: workspace basename)')
    .option('-e, --environment <environment>', 'Filter by environment name')
    .option('--provider <provider>', 'Filter by provider')
    .option(
      '--steps <csv>',
      'Comma-separated: generate, init, import (default: generate,init,import)'
    )
    .option(
      '--statuses <csv>',
      'Deployment statuses to consider (default: deployed,deploying,pending)'
    )
    .option('--apply', 'Run repair steps (without this flag, only show drift)')
    .option('--save-db', 'With import step: persist remote IDs to terraform_remote_ids after import')
    .action(
      async (options: {
        project?: string;
        environment?: string;
        provider?: string;
        steps?: string;
        statuses?: string;
        apply?: boolean;
        saveDb?: boolean;
      }) => {
        try {
          if (process.env['SKIP_DB_INIT']) {
            console.error(
              chalk.yellow(
                '⚠️  SKIP_DB_INIT is set — cannot query deployments or use --from-db. Unset to use repair.'
              )
            );
            process.exit(0);
          }

          let steps: RepairStep[];
          try {
            steps = parseSteps(options.steps);
          } catch (e) {
            console.error(chalk.red(e instanceof Error ? e.message : String(e)));
            process.exit(1);
          }

          const statuses = parseStatuses(options.statuses);
          const projectRoot = getInfrastructureWorkspaceRoot();

          const driftFilter: RepairDriftFilter = {};
          // Default to workspace project so repair scopes to the current external CLI root
          driftFilter.project = options.project ?? inferProjectName();
          if (options.environment !== undefined) driftFilter.environment = options.environment;
          if (options.provider !== undefined) {
            driftFilter.provider = resolveRunnableProvider(options.provider);
          }
          if (statuses !== undefined) driftFilter.statuses = statuses;

          const drift = await loadDeploymentsWithDrift(projectRoot, driftFilter);

          console.log(chalk.blue.bold('\n🔧 Deployment drift (database vs .boundary / state)\n'));

          if (drift.length === 0) {
            console.log(chalk.green('No drift found for the selected filters.'));
            return;
          }

          const tableData: string[][] = [
            [
              'Project',
              'Environment',
              'Provider',
              'Status',
              'Drift',
              'needsGenerate',
              'needsImport'
            ]
          ];
          for (const r of drift) {
            tableData.push([
              r.projectName,
              r.environmentName,
              r.provider,
              r.status,
              formatDriftKinds(r),
              r.needsGenerate ? 'yes' : 'no',
              r.needsImport ? 'yes' : 'no'
            ]);
          }
          console.log(table(tableData));

          if (!options.apply) {
            console.log(
              chalk.yellow(
                '\nDry run only. Re-run with --apply to run: ' + steps.join(' → ')
              )
            );
            return;
          }

          console.log(chalk.blue.bold(`\nApplying steps: ${steps.join(' → ')}`));

          for (const row of drift) {
            try {
              await runRepairForRow(row, steps, Boolean(options.saveDb));
            } catch (err) {
              if (err instanceof ImportStateCliError) {
                console.error(chalk.red(`❌ ${err.message}`));
                process.exit(err.exitCode);
              }
              logger.error('repair row failed', {
                row: `${row.projectName}/${row.environmentName}/${row.provider}`,
                error: err instanceof Error ? err.message : String(err)
              });
              console.error(chalk.red('❌ Repair failed:'), err);
              process.exit(1);
            }
          }

          console.log(chalk.green.bold('\n✅ Repair finished for all matching rows.'));
        } catch (error) {
          console.error(chalk.red('❌ repair failed:'), error);
          logger.error('repair failed', {
            error: error instanceof Error ? error.message : String(error)
          });
          process.exit(1);
        }
      }
    );
}
