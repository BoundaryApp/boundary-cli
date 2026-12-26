import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import { table } from 'table';
import { getInfrastructureWorkspaceRoot } from '../utils/paths';
import { findInfrastructureConfig } from '../utils/config-loader';
import { loadCatalog, listPresets } from '../utils/user-data-modules';
import {
  assembleUserData,
  buildSpecFromInit,
  CustomRegionNotFoundError,
  diffGeneratedScripts,
  extractComputeSizing,
  getUserDataTftplPath,
  hintsFromInfrastructureConfig,
  resolveUserDataSpec,
  validateSwapAgainstCompute,
  writeUserDataSpecToInfraConfig,
  type UserDataSpec,
} from '../utils/user-data-assembler';

async function reportSwapValidation(workspace: string, spec: UserDataSpec): Promise<void> {
  let compute: ReturnType<typeof extractComputeSizing> | undefined;
  try {
    const { config } = await findInfrastructureConfig({ projectRoot: workspace });
    compute = extractComputeSizing(config);
  } catch {
    // No infra config — validateSwapAgainstCompute will warn if swap is enabled
  }

  const { errors, warnings } = validateSwapAgainstCompute(spec, compute);
  for (const warning of warnings) {
    console.log(chalk.yellow(`⚠️  ${warning}`));
  }
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(chalk.red(`❌ ${error}`));
    }
    throw new Error(`Swap validation failed:\n${errors.join('\n')}`);
  }
}

export interface UserDataInitOptions {
  preset?: string;
  modules?: string;
  infraHints?: boolean;
}

/** Build the `initialization.user_data` spec that `user-data init` (and `boundary-cli init`) writes. */
export async function buildUserDataInitSpec(
  workspace: string,
  options: UserDataInitOptions
): Promise<UserDataSpec> {
  let hintModules: string[] = [];
  let ufwPorts: number[] | undefined;
  if (options.infraHints !== false) {
    try {
      const { config } = await findInfrastructureConfig({ projectRoot: workspace });
      const hints = hintsFromInfrastructureConfig(config);
      hintModules = hints.modules;
      ufwPorts = hints.ufwPorts;
      if (hintModules.length > 0) {
        console.log(
          chalk.blue(`  Infra hints: adding modules ${hintModules.join(', ')}`)
        );
      }
    } catch {
      // No infra config is fine for init (will create infra.json)
    }
  }

  const moduleList = options.modules
    ? options.modules.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const optionsBlock: {
    node?: { version: string };
    ufw?: { ports: number[] };
  } = {};
  if (options.preset === 'node-host' || moduleList?.includes('node')) {
    optionsBlock.node = { version: '24' };
  }
  if (ufwPorts && ufwPorts.length > 0) {
    optionsBlock.ufw = { ports: ufwPorts };
  } else if (
    options.preset === 'docker-host' ||
    options.preset === 'node-host' ||
    moduleList?.includes('ufw')
  ) {
    optionsBlock.ufw = { ports: [22, 80, 443] };
  }

  return buildSpecFromInit({
    ...(options.preset ? { preset: options.preset } : {}),
    ...(moduleList ? { modules: moduleList } : {}),
    hintModules,
    options: optionsBlock,
  });
}

export interface UserDataGenerateOptions {
  preserveCustom?: boolean;
  spec?: string;
  out?: string;
}

/** Assemble and write user_data.tftpl; shared by `user-data generate` and `boundary-cli init`. */
export async function generateUserDataTftpl(
  workspace: string,
  options: UserDataGenerateOptions
): Promise<{ outPath: string; result: Awaited<ReturnType<typeof assembleUserData>> }> {
  const outPath = options.out ?? getUserDataTftplPath(workspace);

  const resolved = await resolveUserDataSpec(workspace, {
    ...(options.spec ? { specPath: options.spec } : {}),
  });
  if (resolved.source === 'legacy-file') {
    console.log(
      chalk.yellow(
        `⚠️  Using legacy ${resolved.path}. Prefer infrastructure.initialization.user_data in infra.json.`
      )
    );
  } else {
    console.log(chalk.blue(`  Spec from ${resolved.path} → initialization.user_data`));
  }

  await reportSwapValidation(workspace, resolved.spec);

  let existing: string | null = null;
  if (await fs.pathExists(outPath)) {
    existing = await fs.readFile(outPath, 'utf-8');
  }

  // Throws CustomRegionNotFoundError before anything is written when the existing file's
  // BOUNDARY-CUSTOM region can't be found.
  const result = await assembleUserData({
    spec: resolved.spec,
    existingContent: existing,
    existingPath: outPath,
    preserveCustom: options.preserveCustom !== false,
  });

  await fs.writeFile(outPath, result.script, 'utf-8');

  return { outPath, result };
}

export function userDataCommand(program: Command) {
  const cmd = program
    .command('user-data')
    .description('Scaffold and assemble user_data.tftpl from opinionated modules');

  cmd
    .command('list')
    .description('List catalog modules and presets')
    .action(async () => {
      try {
        const catalog = await loadCatalog();
        const rows = [['Module', 'Requires', 'Vars', 'Description']];
        for (const id of [...catalog.keys()].sort()) {
          const mod = catalog.get(id)!;
          rows.push([
            id,
            mod.meta.requires.join(', ') || '—',
            mod.meta.vars.join(', ') || '—',
            mod.meta.description,
          ]);
        }
        console.log(chalk.magenta.bold('\nUser-data modules\n'));
        console.log(table(rows));

        const presetRows = [['Preset', 'Modules']];
        for (const p of listPresets()) {
          presetRows.push([p.id, p.modules.join(', ')]);
        }
        console.log(chalk.magenta.bold('Presets\n'));
        console.log(table(presetRows));
      } catch (error) {
        console.error(chalk.red('❌ user-data list failed:'), error);
        process.exit(1);
      }
    });

  cmd
    .command('init')
    .description(
      'Write infrastructure.initialization.user_data into infra.json / infrastructure-config.json'
    )
    .option('--preset <name>', 'Preset to expand (docker-host, node-host)')
    .option('--modules <list>', 'Comma-separated module ids (overrides preset module list)')
    .option('--force', 'Overwrite existing initialization.user_data')
    .option('--no-infra-hints', 'Do not merge hints from storage/networking')
    .action(async (options: {
      preset?: string;
      modules?: string;
      force?: boolean;
      infraHints?: boolean;
    }) => {
      try {
        const workspace = getInfrastructureWorkspaceRoot();
        const spec = await buildUserDataInitSpec(workspace, options);

        const { filePath, created } = await writeUserDataSpecToInfraConfig(workspace, spec, {
          force: Boolean(options.force),
        });

        console.log(
          chalk.green(
            `✅ ${created ? 'Created' : 'Updated'} ${filePath} → infrastructure.initialization.user_data`
          )
        );
        console.log(chalk.gray(`   Modules: ${spec.modules.join(', ')}`));
        console.log(chalk.gray('   Next: boundary-cli user-data generate'));
      } catch (error) {
        console.error(chalk.red('❌ user-data init failed:'), error);
        process.exit(1);
      }
    });

  cmd
    .command('generate')
    .description(
      'Assemble user_data.tftpl from infrastructure.initialization.user_data (or legacy user-data.spec.json)'
    )
    .option('--no-preserve-custom', 'Discard existing BOUNDARY-CUSTOM region')
    .option('--spec <path>', 'Legacy: path to user-data.spec.json (overrides infra config)')
    .option('--out <path>', 'Output path for user_data.tftpl')
    .action(async (options: {
      preserveCustom?: boolean;
      spec?: string;
      out?: string;
    }) => {
      try {
        const workspace = getInfrastructureWorkspaceRoot();
        const { outPath, result } = await generateUserDataTftpl(workspace, options);
        console.log(chalk.green(`✅ Wrote ${outPath}`));
        console.log(chalk.gray(`   Order: ${result.orderedModules.join(' → ')}`));
        if (result.requiredVars.length > 0) {
          console.log(
            chalk.blue(
              `   Provide in .env.user_data: ${result.requiredVars.join(', ')}`
            )
          );
        }
      } catch (error) {
        if (error instanceof CustomRegionNotFoundError) {
          console.error(chalk.red(`❌ user-data generate failed: ${error.message}`));
          process.exit(1);
        }
        console.error(chalk.red('❌ user-data generate failed:'), error);
        process.exit(1);
      }
    });

  cmd
    .command('diff')
    .description('Diff regenerated modules against current user_data.tftpl (ignores CUSTOM)')
    .option('--spec <path>', 'Legacy: path to user-data.spec.json (overrides infra config)')
    .option('--file <path>', 'Path to user_data.tftpl')
    .action(async (options: { spec?: string; file?: string }) => {
      try {
        const workspace = getInfrastructureWorkspaceRoot();
        const filePath = options.file ?? getUserDataTftplPath(workspace);

        if (!(await fs.pathExists(filePath))) {
          console.error(chalk.red(`❌ No user_data.tftpl at ${filePath}`));
          process.exit(1);
        }

        const resolved = await resolveUserDataSpec(workspace, {
          ...(options.spec ? { specPath: options.spec } : {}),
        });
        if (resolved.source === 'legacy-file') {
          console.log(
            chalk.yellow(
              `⚠️  Using legacy ${resolved.path}. Prefer infrastructure.initialization.user_data in infra.json.`
            )
          );
        }

        await reportSwapValidation(workspace, resolved.spec);

        const existing = await fs.readFile(filePath, 'utf-8');
        // The diff ignores CUSTOM, so the existing region isn't needed.
        const result = await assembleUserData({ spec: resolved.spec, preserveCustom: false });

        const diff = diffGeneratedScripts(existing, result.script);
        if (!diff.trim()) {
          console.log(chalk.green('✅ No differences in generated module regions'));
        } else {
          console.log(chalk.yellow('Differences (CUSTOM region ignored):\n'));
          console.log(diff);
          process.exitCode = 1;
        }
      } catch (error) {
        console.error(chalk.red('❌ user-data diff failed:'), error);
        process.exit(1);
      }
    });
}
