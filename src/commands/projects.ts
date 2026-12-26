import { Command } from 'commander';
import chalk from 'chalk';
import { table } from 'table';
import fs from 'fs-extra';
import { join, basename } from 'path';
import { db } from '../db/connection';
import { projects, environments } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import { logger } from '../utils/logger';
import { generateId } from '../utils/id';
import {
  getBoundaryDir,
  getInfrastructureWorkspaceRoot,
  getWorkspaceConfigPaths,
  inferProjectName,
  readProjectName
} from '../utils/paths';
import { emitJson } from '../utils/json-output';
import type { Gap } from '../cost/types';

interface ProjectInfo {
  name: string;
  environments: string[];
  userDataScripts: string[];
  path: string;
  hasRootConfig: boolean;
  configFile?: string;
}

/** Non-environment entries under `.boundary/`. */
const BOUNDARY_SKIP_DIRS = new Set(['logs']);

function isDirectory(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Environments under `<root>/.boundary/` and their provider directories, sorted. A directory
 * counts when it has a provider subdirectory or nothing in it; `logs` never does. Creates nothing.
 */
export function listBoundaryEnvironments(root: string): { environment: string; providers: string[] }[] {
  const boundaryDir = join(root, '.boundary');
  if (!isDirectory(boundaryDir)) {
    return [];
  }
  const out: { environment: string; providers: string[] }[] = [];
  for (const item of fs.readdirSync(boundaryDir)) {
    // Hidden directories are never environments (e.g. a stray .boundary/.boundary/).
    if (BOUNDARY_SKIP_DIRS.has(item) || item.startsWith('.')) continue;
    const itemPath = join(boundaryDir, item);
    if (!isDirectory(itemPath)) continue;
    const children = fs.readdirSync(itemPath);
    const providers = children.filter((child) => isDirectory(join(itemPath, child))).sort();
    if (providers.length > 0 || children.length === 0) {
      out.push({ environment: item, providers });
    }
  }
  return out.sort((a, b) => (a.environment < b.environment ? -1 : a.environment > b.environment ? 1 : 0));
}

export function projectsCommand(program: Command) {
  const projectsCmd = program
    .command('projects')
    .description('Show the current workspace project (cwd / BOUNDARY_WORKSPACE_ROOT)')
    .option('-v, --verbose', 'Verbose output')
    .option('-l, --list', 'List the current workspace project')
    .option('-s, --show [project]', 'Show project details (defaults to inferred workspace name)')
    .option('--scripts', 'Show user data scripts at workspace root')
    .option('--environments', 'Show environments under .boundary/')
    .option('--json', 'Print the topology report as JSON (environments, domains, repo, Vercel links, last deploys)')
    .option('--all', 'With --json: every workspace in workspaces.json')
    .action(async (options) => {
      if (options.all && !options.json) {
        console.error(chalk.red('--all needs --json'));
        process.exit(1);
      }
      if (options.json) {
        emitJson(await projectsReport(Boolean(options.all)), { pretty: true });
        return;
      }
      try {
        const projectsManager = new ProjectsManager();

        if (options.show !== undefined) {
          const name =
            typeof options.show === 'string' && options.show.length > 0
              ? options.show
              : inferProjectName();
          await projectsManager.showDetails(name, options.scripts, options.verbose);
        } else if (options.scripts) {
          await projectsManager.listScripts(options.verbose);
        } else if (options.environments) {
          await projectsManager.listEnvironments(options.verbose);
        } else {
          await projectsManager.listAll(options.verbose);
        }
      } catch (error) {
        console.error(chalk.red('❌ Projects operation failed:'), error);
        logger.error('Projects operation failed', {
          error: error instanceof Error ? error.message : String(error)
        });
        process.exit(1);
      }
    });

  projectsCmd
    .command('list')
    .description('Show the current workspace project')
    .option('-v, --verbose', 'Verbose output')
    .action(async (options) => {
      const projectsManager = new ProjectsManager();
      await projectsManager.listAll(options.verbose);
    });

  projectsCmd
    .command('show [project]')
    .description('Show current workspace project details')
    .option('-s, --scripts', 'Show user data scripts')
    .option('-v, --verbose', 'Verbose output')
    .action(async (project, options) => {
      const projectsManager = new ProjectsManager();
      await projectsManager.showDetails(project || inferProjectName(), options.scripts, options.verbose);
    });

  projectsCmd
    .command('scripts')
    .description('List user data scripts at workspace root')
    .option('-v, --verbose', 'Verbose output')
    .action(async (options) => {
      const projectsManager = new ProjectsManager();
      await projectsManager.listScripts(options.verbose);
    });

  projectsCmd
    .command('environments')
    .description('List environments under .boundary/')
    .option('-v, --verbose', 'Verbose output')
    .action(async (options) => {
      const projectsManager = new ProjectsManager();
      await projectsManager.listEnvironments(options.verbose);
    });
}

/** The `projects --json` report for the current workspace, or with `all` every listed one. Reads local files only. */
async function projectsReport(all: boolean) {
  // Imported here: topology.ts imports listBoundaryEnvironments from this module.
  const { buildTopologyReport } = await import('../topology/topology');
  if (!all) {
    const root = getInfrastructureWorkspaceRoot();
    let project: string;
    try {
      project = readProjectName(root);
    } catch (error) {
      const gap: Gap = {
        kind: 'invalid_config',
        workspace: root,
        message: error instanceof Error ? error.message : String(error),
        fix: `Fix infra.json in ${root}.`,
      };
      return buildTopologyReport([], new Date(), [gap]);
    }
    return buildTopologyReport([{ root, project }], new Date());
  }
  const { resolveListedWorkspaces } = await import('../cost/workspaces');
  const listed = resolveListedWorkspaces();
  const gaps: Gap[] = listed.problems.map((p) => ({ kind: 'workspace_missing', ...p }));
  return buildTopologyReport(listed.workspaces, new Date(), gaps);
}

export class ProjectsManager {
  private workspaceRoot: string;

  constructor() {
    this.workspaceRoot = getInfrastructureWorkspaceRoot();
  }

  async listAll(verbose = false): Promise<void> {
    const projectInfo = await this.getCurrentProjectInfo();

    const tableData = [
      ['Project', 'Root Config', 'Environments (.boundary)', 'User Data Scripts']
    ];

    tableData.push([
      projectInfo.name,
      projectInfo.hasRootConfig
        ? chalk.green(basename(projectInfo.configFile || 'present'))
        : chalk.red('missing'),
      projectInfo.environments.length > 0 ? projectInfo.environments.join(', ') : 'None',
      projectInfo.userDataScripts.length.toString()
    ]);

    console.log(chalk.blue.bold('Current workspace project'));
    console.log(chalk.gray(`Root: ${projectInfo.path}\n`));
    console.log(table(tableData));

    if (verbose) {
      await this.showVerboseInfo([projectInfo]);
    }
  }

  async showDetails(projectName: string, showScripts = false, verbose = false): Promise<void> {
    const inferred = inferProjectName();
    if (projectName !== inferred) {
      console.log(
        chalk.yellow(
          `Note: requested '${projectName}' but workspace is inferred as '${inferred}'. Showing workspace.`
        )
      );
    }

    const projectInfo = await this.getCurrentProjectInfo();

    console.log(chalk.blue.bold(`\n📁 Project: ${projectInfo.name}`));
    console.log(chalk.gray(`Workspace: ${projectInfo.path}\n`));

    console.log(chalk.green.bold('📄 Root config:'));
    if (projectInfo.hasRootConfig) {
      console.log(chalk.green(`  ✅ ${projectInfo.configFile}`));
    } else {
      console.log(chalk.red('  ❌ No infra.json or infrastructure-config.json at workspace root'));
    }

    console.log(chalk.green.bold('\n🌍 Environments (.boundary/<env>/):'));
    if (projectInfo.environments.length > 0) {
      for (const env of projectInfo.environments) {
        const providers = await this.getProvidersForEnvironment(env);
        const providerList = providers.length > 0 ? providers.join(', ') : 'no providers';
        console.log(chalk.green(`  ✅ ${env}/ — ${providerList}`));
      }
    } else {
      console.log(chalk.yellow('  No environments under .boundary/ yet'));
    }

    if (showScripts || verbose) {
      console.log(chalk.blue.bold('\n📜 User Data Scripts (workspace root):'));
      if (projectInfo.userDataScripts.length > 0) {
        for (const script of projectInfo.userDataScripts) {
          console.log(chalk.blue(`  📄 ${script}.tftpl`));
        }
      } else {
        console.log(chalk.yellow('  No *.tftpl scripts at workspace root'));
      }
    }

    console.log(chalk.magenta.bold('\n🚀 Deployment Examples:'));
    console.log(chalk.gray(`  boundary-cli deploy ${projectInfo.name} vultr dev`));
    console.log(chalk.gray(`  boundary-cli preflight vultr -e dev`));
    console.log(chalk.gray(`  boundary-cli status -e dev`));

    await this.storeProjectInDatabase(projectInfo.name, projectInfo);
  }

  async listScripts(_verbose = false): Promise<void> {
    const projectInfo = await this.getCurrentProjectInfo();

    const tableData = [['Project', 'Script', 'Path']];

    if (projectInfo.userDataScripts.length > 0) {
      for (const script of projectInfo.userDataScripts) {
        tableData.push([
          projectInfo.name,
          script,
          join(projectInfo.path, `${script}.tftpl`)
        ]);
      }
    } else {
      tableData.push([projectInfo.name, 'No scripts', '']);
    }

    console.log(table(tableData));
  }

  async listEnvironments(_verbose = false): Promise<void> {
    const projectInfo = await this.getCurrentProjectInfo();

    const tableData = [['Project', 'Environment', 'Providers', 'Status']];

    if (projectInfo.environments.length > 0) {
      for (const env of projectInfo.environments) {
        const providers = await this.getProvidersForEnvironment(env);
        tableData.push([
          projectInfo.name,
          env,
          providers.length > 0 ? providers.join(', ') : '—',
          chalk.green('✅ Present')
        ]);
      }
    } else {
      tableData.push([
        projectInfo.name,
        'No environments',
        '',
        chalk.yellow('None under .boundary/')
      ]);
    }

    console.log(table(tableData));
  }

  /**
   * Returns the current workspace as a single-element list (for status merge compatibility).
   */
  async discoverProjects(): Promise<ProjectInfo[]> {
    return [await this.getCurrentProjectInfo()];
  }

  private async getCurrentProjectInfo(): Promise<ProjectInfo> {
    const name = inferProjectName();
    const environments = await this.getEnvironmentsFromBoundary();
    const userDataScripts = await this.getUserDataScripts();
    const { hasRootConfig, configFile } = await this.getRootConfigPresence();

    return {
      name,
      environments,
      userDataScripts,
      path: this.workspaceRoot,
      hasRootConfig,
      ...(configFile ? { configFile } : {})
    };
  }

  private async getRootConfigPresence(): Promise<{ hasRootConfig: boolean; configFile?: string }> {
    for (const configPath of getWorkspaceConfigPaths()) {
      if (await fs.pathExists(configPath)) {
        return { hasRootConfig: true, configFile: configPath };
      }
    }
    return { hasRootConfig: false };
  }

  private async getEnvironmentsFromBoundary(): Promise<string[]> {
    getBoundaryDir(); // creates .boundary/, as this scan always has
    return listBoundaryEnvironments(this.workspaceRoot).map((e) => e.environment);
  }

  private async getProvidersForEnvironment(environment: string): Promise<string[]> {
    return listBoundaryEnvironments(this.workspaceRoot).find((e) => e.environment === environment)?.providers ?? [];
  }

  private async getUserDataScripts(): Promise<string[]> {
    const scripts: string[] = [];
    if (!(await fs.pathExists(this.workspaceRoot))) {
      return scripts;
    }

    const files = await fs.readdir(this.workspaceRoot);
    for (const file of files) {
      if (file.endsWith('.tftpl')) {
        scripts.push(file.replace(/\.tftpl$/, ''));
      }
    }

    return scripts.sort();
  }

  private async showVerboseInfo(projectInfos: ProjectInfo[]): Promise<void> {
    console.log(chalk.bold('\nVerbose Information:'));

    for (const project of projectInfos) {
      console.log(chalk.cyan(`\nProject: ${project.name}`));
      console.log(`  Workspace: ${project.path}`);
      console.log(
        `  Root config: ${project.hasRootConfig ? project.configFile : 'missing'}`
      );
      console.log(
        `  Environments: ${project.environments.length > 0 ? project.environments.join(', ') : 'None'}`
      );
      console.log(`  User Data Scripts: ${project.userDataScripts.length}`);
      for (const script of project.userDataScripts) {
        console.log(`    - ${script}.tftpl`);
      }
    }
  }

  async storeProjectInDatabase(projectName: string, projectInfo: ProjectInfo): Promise<void> {
    try {
      let projectRow = await db.select().from(projects).where(eq(projects.name, projectName));
      let projectId: string;
      if (projectRow.length === 0) {
        const newId = generateId();
        await db.insert(projects).values({
          id: newId,
          name: projectName,
          description: `Project ${projectName}`,
          createdAt: new Date(),
          updatedAt: new Date()
        });
        projectRow = await db.select().from(projects).where(eq(projects.name, projectName));
        if (!projectRow[0]) {
          throw new Error('Project row not found after insert');
        }
        projectId = projectRow[0].id;
      } else {
        if (!projectRow[0]) {
          throw new Error('Project row not found after insert');
        }
        projectId = projectRow[0].id;
      }

      for (const env of projectInfo.environments) {
        const existingEnv = await db
          .select()
          .from(environments)
          .where(and(eq(environments.name, env), eq(environments.projectId, projectId)));
        if (existingEnv.length === 0) {
          await db.insert(environments).values({
            id: generateId(),
            projectId: projectId,
            name: env,
            config: JSON.stringify({}),
            createdAt: new Date(),
            updatedAt: new Date()
          });
        }
      }

      logger.info(`Stored project ${projectName} in database`);
    } catch (error) {
      logger.error(`Failed to store project ${projectName} in database`, {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
