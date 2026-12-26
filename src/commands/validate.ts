import { Command } from 'commander';
import chalk from 'chalk';
import { TemplateValidator } from '../utils/template-validation';
import { getInfrastructureWorkspaceRoot, inferProjectName } from '../utils/paths';
import type { Provider, EnvironmentType } from '../types/index';
import { resolveRunnableProvider, formatProviderHelpList } from '../utils/provider-aliases';
import { findInfrastructureConfig } from '../utils/config-loader';
import { assertObjectStorageForProvider } from '../utils/object-storage-capabilities';

export interface ValidateOptions {
  project?: string;
  provider?: Provider;
  environment?: EnvironmentType;
  userDataScript?: string;
  verbose?: boolean;
}

export function validateCommand(program: Command) {
  const providerList = formatProviderHelpList();

  program
    .command('validate')
    .description('Validate the current workspace deployment configuration')
    .option('-p, --project <project>', 'Project name (defaults to workspace directory name)')
    .option('--provider <provider>', `Cloud provider. ${providerList}`)
    .option('-e, --environment <environment>', 'Environment (dev, staging, production) [default: dev]')
    .option('-u, --user-data <script>', 'User data script to validate')
    .option('-v, --verbose', 'Enable verbose output')
    .action(async (options: ValidateOptions) => {
      try {
        const validateManager = new ValidateManager();
        await validateManager.validate(options);
      } catch (error) {
        console.error(chalk.red('❌ Validation failed:'), error);
        process.exit(1);
      }
    });
}

export class ValidateManager {
  private projectRoot: string;

  constructor() {
    this.projectRoot = getInfrastructureWorkspaceRoot();
  }

  async validate(options: ValidateOptions): Promise<void> {
    console.log(chalk.magenta.bold('🔍 Starting Validation'));
    console.log(chalk.gray(`Workspace: ${this.projectRoot}`));

    const project = options.project || inferProjectName();
    await this.validateWorkspace({ ...options, project });
  }

  private async validateWorkspace(options: ValidateOptions): Promise<void> {
    const project = options.project || inferProjectName();
    const environment = options.environment || 'dev';
    const provider = options.provider || 'vultr';
    const resolvedProvider = resolveRunnableProvider(provider);

    console.log(chalk.blue(`\n📋 Validating workspace project: ${project}`));
    console.log(chalk.blue(`   Environment: ${environment}`));
    console.log(chalk.blue(`   Provider: ${resolvedProvider}`));

    try {
      const { config } = await findInfrastructureConfig({
        projectRoot: this.projectRoot,
        environment,
      });
      assertObjectStorageForProvider(resolvedProvider as Provider, config.infrastructure);
      console.log(chalk.green('✅ Object storage: compatible with provider (or disabled)'));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('No infrastructure configuration found')) {
        console.log(chalk.yellow(`⚠️  Skipping object storage check: ${msg}`));
      } else {
        throw e;
      }
    }

    await this.validateTemplateVariables(
      project,
      environment,
      resolvedProvider,
      options.userDataScript,
      options.verbose
    );
  }

  private async validateTemplateVariables(
    project: string,
    environment: string,
    provider: string,
    userDataScript?: string,
    verbose?: boolean
  ): Promise<void> {
    console.log(chalk.blue('\n🔍 Template Variable Validation'));

    try {
      const templateValidator = new TemplateValidator(this.projectRoot);
      const result = await templateValidator.validateUserDataTemplate(
        project,
        environment,
        provider,
        userDataScript
      );

      if (result.isValid) {
        console.log(chalk.green('✅ Template validation passed'));
        console.log(chalk.green(`   Found ${result.variables.length} template variables`));

        if (result.warnings.length > 0) {
          console.log(chalk.yellow(`   ${result.warnings.length} warnings detected`));
        }
      } else {
        console.log(chalk.red('❌ Template validation failed'));
        console.log(chalk.red(`   Missing ${result.missing.length} variables`));
      }

      templateValidator.printValidationResults(result, project, environment);

      if (!result.isValid) {
        throw new Error(`Template validation failed: ${result.errors.join(', ')}`);
      }
    } catch (error) {
      console.log(
        chalk.red(
          `❌ Template validation error: ${error instanceof Error ? error.message : String(error)}`
        )
      );
      throw error;
    }
  }
}
