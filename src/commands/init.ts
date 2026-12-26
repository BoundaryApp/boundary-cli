import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { getInfrastructureWorkspaceRoot } from '../utils/paths';
import { findInfrastructureConfig } from '../utils/config-loader';
import { formatProviderHelpList, resolveRunnableProvider } from '../utils/provider-aliases';
import {
  assembleUserData,
  extractUserDataSpecFromConfig,
  getUserDataTftplPath,
  writeUserDataSpecToInfraConfig,
} from '../utils/user-data-assembler';
import {
  ensureGitignore,
  findMissingInfraValues,
  findMissingProviderValues,
  findMissingUserDataValues,
  findUnwiredUpdateScript,
  writeProviderEnvFile,
  writeUserDataEnvFile,
  type InitFileResult,
  type MissingValue,
} from '../utils/project-init';
import { buildUserDataInitSpec, generateUserDataTftpl } from './user-data';

function reportFile(result: InitFileResult, workspace: string): void {
  const rel = path.relative(workspace, result.path);
  if (result.status === 'created') {
    console.log(chalk.green(`✅ Created ${rel}`));
  } else {
    console.log(chalk.gray(`   Kept existing ${rel}`));
  }
}

async function loadConfig(workspace: string) {
  return findInfrastructureConfig({ projectRoot: workspace, keepPlaceholders: true });
}

export function initCommand(program: Command) {
  program
    .command('init')
    .description('Set up a workspace for its first deploy: env files, user_data.tftpl, .gitignore')
    .argument('<provider>', `Cloud provider. ${formatProviderHelpList()}`)
    .option('--preset <name>', 'User-data preset when none is configured (docker-host, node-host)')
    .option('--modules <list>', 'Comma-separated user-data module ids (overrides the preset)')
    .action(async (providerArg: string, options: { preset?: string; modules?: string }) => {
      try {
        const provider = resolveRunnableProvider(providerArg);
        const workspace = getInfrastructureWorkspaceRoot();

        let found;
        try {
          found = await loadConfig(workspace);
        } catch (error) {
          console.error(chalk.red(`❌ No infra.json or infrastructure-config.json in ${workspace}`));
          console.error(chalk.gray('   Create one first; examples/minimal-hetzner/infra.json is a starting point.'));
          logError(error);
          process.exit(1);
        }

        console.log(chalk.magenta.bold(`\nInitializing ${path.basename(workspace)} for ${provider}\n`));

        const providerEnv = await writeProviderEnvFile(workspace, provider);
        if (providerEnv) {
          reportFile(providerEnv, workspace);
        } else {
          console.log(
            chalk.yellow(`⚠️  No env template for ${provider}; create .env.${provider} by hand (see docs/).`)
          );
        }

        // user_data: write a spec unless one exists or the template is hand-written.
        const tftplPath = getUserDataTftplPath(workspace);
        const tftplExists = await fs.pathExists(tftplPath);
        let spec = extractUserDataSpecFromConfig(found.config);
        if (!spec && !tftplExists) {
          spec = await buildUserDataInitSpec(workspace, options);
          await writeUserDataSpecToInfraConfig(workspace, spec);
          console.log(
            chalk.green(
              `✅ Added infrastructure.initialization.user_data to ${path.basename(found.filePath)}`
            )
          );
          console.log(chalk.gray(`   Modules: ${spec.modules.join(', ')}`));
        } else if (spec && (options.preset || options.modules)) {
          console.log(
            chalk.yellow('⚠️  initialization.user_data already exists; ignoring --preset/--modules.')
          );
          console.log(chalk.gray('   To replace it: boundary-cli user-data init --force'));
        }

        const userDataEnv = await writeUserDataEnvFile(workspace, {
          sshPublicKey: found.config?.infrastructure?.access?.ssh_public_key,
        });
        reportFile(userDataEnv, workspace);
        if (userDataEnv.status === 'created') {
          console.log(chalk.gray('   Generated a random sudo_password; sudo_username defaults to admin.'));
        }

        let requiredVars: string[] | null = null;
        if (!tftplExists && spec) {
          const { outPath, result } = await generateUserDataTftpl(workspace, {});
          console.log(chalk.green(`✅ Created ${path.relative(workspace, outPath)}`));
          requiredVars = result.requiredVars;
        } else if (spec) {
          console.log(chalk.gray(`   Kept existing ${path.relative(workspace, tftplPath)}`));
          // Only for requiredVars, which don't depend on the CUSTOM region; init never rewrites
          // an existing file, so a file without the markers is fine here.
          const result = await assembleUserData({ spec, preserveCustom: false });
          requiredVars = result.requiredVars;
        } else {
          console.log(chalk.gray(`   Kept existing ${path.relative(workspace, tftplPath)} (hand-written)`));
        }

        const ignored = await ensureGitignore(workspace);
        if (ignored.length > 0) {
          console.log(chalk.green(`✅ Added ${ignored.join(', ')} to .gitignore`));
        }

        // Re-read: the user_data spec may have just been written.
        found = await loadConfig(workspace);
        const missing: MissingValue[] = [
          ...findMissingInfraValues(found.filePath, found.config),
          ...findMissingProviderValues(workspace, provider, found.config),
          ...(requiredVars ? await findMissingUserDataValues(workspace, requiredVars) : []),
        ];

        console.log('');
        if (missing.length > 0) {
          console.log(chalk.yellow.bold('Fill in before deploying:'));
          const fileWidth = Math.max(...missing.map((m) => m.file.length));
          const keyWidth = Math.max(...missing.map((m) => m.key.length));
          for (const m of missing) {
            console.log(
              `  ${m.file.padEnd(fileWidth)}  ${chalk.cyan(m.key.padEnd(keyWidth))}  ${chalk.gray(m.reason)}`
            );
          }
        } else {
          console.log(chalk.green.bold('All required values are set.'));
        }
        if (!requiredVars) {
          console.log(chalk.gray('  user_data.tftpl variables were not checked; boundary-cli preflight checks them.'));
        }

        const updateScript = await findUnwiredUpdateScript(workspace, found.config);
        if (updateScript) {
          console.log('');
          const workdir = spec?.modules.includes('github-clone') ? { relative_to: 'github-clone' } : 'app';
          const snippet = { update: { workdir, steps: [{ script: updateScript }] } };
          console.log(chalk.yellow(`${updateScript} isn't run by anything yet. To run it with boundary-cli update, add:`));
          console.log(chalk.gray(`  "lifecycle": ${JSON.stringify(snippet)}`));
          console.log(chalk.gray('  under "infrastructure" in infra.json. See docs/UPDATE_COMMAND.md.'));
        }

        const hasUpdate = Boolean(found.config?.infrastructure?.lifecycle?.update) || Boolean(updateScript);
        console.log('');
        console.log(chalk.bold('Next:'));
        console.log(`  boundary-cli deploy <environment> ${provider}    ${chalk.gray('# e.g. production')}`);
        if (hasUpdate) {
          console.log(`  boundary-cli update <environment> ${provider}`);
        }
      } catch (error) {
        console.error(chalk.red('❌ init failed:'));
        logError(error);
        process.exit(1);
      }
    });
}

function logError(error: unknown): void {
  console.error(chalk.gray(`   ${error instanceof Error ? error.message : String(error)}`));
}
