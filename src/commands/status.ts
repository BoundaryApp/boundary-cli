import { Command } from 'commander';
import chalk from 'chalk';
import { table } from 'table';
import { db } from '../db/connection';
import { deployments, dnsConflicts } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import { logger } from '../utils/logger';
import { ProjectsManager } from './projects';
import type { DeploymentInfo, StatusOptions } from '../utils/tools';
import {
  discoverFilesystemDeployments,
  mergeDeploymentInfo,
  extractIpAddressFromState,
  extractRegionFromState,
  enrichDeploymentsWithObjectStorage
} from '../utils/tools';
import { getBoundaryDir, getInfrastructureWorkspaceRoot } from '../utils/paths';

export function statusCommand(program: Command) {
  const status = program
    .command('status')
    .description('Show deployment status')
    .option('-p, --project <project>', 'Filter by project')
    .option('--provider <provider>', 'Filter by provider')
    .option('-e, --environment <environment>', 'Filter by environment')
    .option('-c, --conflicts-only', 'Show only conflicts')
    .option('-d, --detailed', 'Show detailed information')
    .option('-a, --all', 'Show all environments (including non-deployed)')
    .action(async (options) => {
      try {
        const statusManager = new StatusManager();
        await statusManager.showStatus(options);
        
      } catch (error) {
        console.error(chalk.red('❌ Status check failed:'), error);
        logger.error('Status check failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
}

export class StatusManager {
  private boundaryDir: string;
  private workspaceRoot: string;

  constructor() {
    this.workspaceRoot = getInfrastructureWorkspaceRoot();
    this.boundaryDir = getBoundaryDir();
  }

  async showStatus(options: StatusOptions): Promise<void> {
    console.log(chalk.blue.bold('📊 Deployment Status Overview'));
    console.log(chalk.gray(`Workspace: ${this.workspaceRoot}`));
    console.log(chalk.gray(`Boundary: ${this.boundaryDir}`));
    
    if (options.project) {
      console.log(`Project: ${chalk.cyan(options.project)}`);
    }
    if (options.provider) {
      console.log(`Provider: ${chalk.cyan(options.provider)}`);
    }
    if (options.environment) {
      console.log(`Environment: ${chalk.cyan(options.environment)}`);
    }
    if (options.conflictsOnly) {
      console.log(chalk.yellow('Showing only conflicts'));
    }
    if (options.all) {
      console.log(chalk.blue('Showing all environments (including non-deployed)'));
    }
    
    // Current workspace project (single-project model)
    const projectsManager = new ProjectsManager();
    const allProjects = await projectsManager.discoverProjects();
    
    // Get deployments from database
    const dbDeployments = await this.getDeployments(options);
    
    // Discover under .boundary/<env>/<provider>
    const fsFilter: { project?: string; environment?: string; provider?: string } = {};
    if (options.project) fsFilter.project = options.project;
    if (options.environment) fsFilter.environment = options.environment;
    if (options.provider) fsFilter.provider = options.provider;
    const rawFsDeployments = await discoverFilesystemDeployments(this.boundaryDir, fsFilter);
    
    // Map FilesystemDeployment to DeploymentInfo with actual IP addresses and regions
    const fsDeployments: DeploymentInfo[] = await Promise.all(
      rawFsDeployments.map(async (d) => {
        const ipAddress = await extractIpAddressFromState(d.deploymentPath);
        const region = await extractRegionFromState(d.deploymentPath);
        
        return {
          ...d,
          source: 'filesystem',
          ipAddress: ipAddress || 'N/A',
          region: region || 'N/A',
          lastUpdated: 'N/A'
        };
      })
    );
    // Merge deployment information
    const mergedDeployments = mergeDeploymentInfo(allProjects, dbDeployments, fsDeployments, options);
    await enrichDeploymentsWithObjectStorage(this.workspaceRoot, mergedDeployments);

    // Get conflicts
    const conflicts = await this.getConflicts(options);
    
    // Display comprehensive status table
    this.displayComprehensiveStatus(mergedDeployments, options);
    
    // Display conflicts if any
    if (!options.conflictsOnly && conflicts.length > 0) {
      this.displayConflicts(conflicts, options.detailed);
    }
    
    // Display summary
    this.displaySummary(allProjects, mergedDeployments, conflicts);
  }

  private async getDeployments(options: StatusOptions): Promise<any[]> {
    const conditions = [];
    
    if (options.project) {
      conditions.push(eq(deployments.projectId, options.project));
    }
    if (options.provider) {
      conditions.push(eq(deployments.provider, options.provider));
    }
    if (options.environment) {
      conditions.push(eq(deployments.environmentId, options.environment));
    }
    
    if (conditions.length > 0) {
      return await db.select().from(deployments).where(and(...conditions));
    } else {
      return await db.select().from(deployments);
    }
  }

  private async getConflicts(options: StatusOptions): Promise<any[]> {
    // TODO: Implement conflict filtering based on options
    return await db.select().from(dnsConflicts);
  }

  private displayComprehensiveStatus(deployments: DeploymentInfo[], options: StatusOptions): void {
    console.log(chalk.blue.bold('\n🚀 Infrastructure Status:'));
    
    if (deployments.length === 0) {
      console.log(chalk.yellow('No deployments found'));
      return;
    }

    // Build table data
    const tableData = [
      [
        'Project',
        'Environment',
        'Provider',
        'Status',
        'Source',
        'Files',
        'IP Address',
        'Region',
        'Object storage',
        'Last Updated'
      ]
    ];

    for (const deployment of deployments) {
      const statusColor = this.getStatusColor(deployment.status);
      const statusIcon = this.getStatusIcon(deployment.status);
      const sourceIcon = this.getSourceIcon(deployment.source);
      const filesIcon = this.getFilesIcon(deployment.hasTerraformState, deployment.hasConfigFiles);
      const objectStorageCell = this.formatObjectStorageCell(deployment);

      tableData.push([
        deployment.project,
        deployment.environment,
        deployment.provider,
        `${statusIcon} ${statusColor(deployment.status)}`,
        sourceIcon,
        filesIcon,
        deployment.ipAddress || 'N/A',
        deployment.region || 'N/A',
        objectStorageCell,
        deployment.lastUpdated || 'N/A'
      ]);
    }

    console.log(table(tableData));
  }

  private displayConflicts(conflicts: any[], detailed = false): void {
    if (conflicts.length === 0) {
      console.log(chalk.green('\n✅ No DNS conflicts found'));
      return;
    }

    console.log(chalk.red.bold('\n🚨 DNS Conflicts:'));
    
    if (detailed) {
      const tableData = [
        ['Domain', 'Record Type', 'Resolution Strategy', 'Resolved', 'Created']
      ];

      for (const conflict of conflicts) {
        tableData.push([
          conflict.domain,
          conflict.recordType,
          conflict.resolutionStrategy || 'Pending',
          conflict.resolvedAt ? 'Yes' : 'No',
          conflict.createdAt?.toLocaleDateString() || 'N/A'
        ]);
      }

      console.log(table(tableData));
    } else {
      for (const conflict of conflicts) {
        const resolved = conflict.resolvedAt ? chalk.green('Resolved') : chalk.red('Pending');
        console.log(`  ${conflict.domain} (${conflict.recordType}): ${resolved}`);
      }
    }
  }

  private formatObjectStorageCell(deployment: DeploymentInfo): string {
    const os = deployment.objectStorage;
    if (!os || os.status === 'not_requested') {
      return '-';
    }
    switch (os.status) {
      case 'provisioned':
        return 'provisioned';
      case 'pending':
        return 'pending (not in state)';
      case 'unsupported':
        return 'unsupported provider';
      default:
        return '-';
    }
  }

  private displaySummary(allProjects: any[], deployments: DeploymentInfo[], conflicts: any[]): void {
    console.log(chalk.blue.bold('\n📈 Summary:'));
    
    const totalProjects = allProjects.length;
    const totalEnvironments = allProjects.reduce((sum, project) => sum + project.environments.length, 0);
    const totalDeployments = deployments.length;
    const activeDeployments = deployments.filter(d => d.status === 'deployed').length;
    const plannedDeployments = deployments.filter(d => d.status === 'planned').length;
    const initializedDeployments = deployments.filter(d => d.status === 'initialized').length;
    const configuredDeployments = deployments.filter(d => d.status === 'configured').length;
    const failedDeployments = deployments.filter(d => d.status === 'failed').length;
    const pendingDeployments = deployments.filter(d => d.status === 'pending' || d.status === 'deploying').length;
    const notDeployed = deployments.filter(d => d.status === 'Not Deployed').length;
    const totalConflicts = conflicts.length;
    const resolvedConflicts = conflicts.filter(c => c.resolvedAt).length;

    console.log(`  Projects: ${chalk.cyan(totalProjects)}`);
    console.log(`  Environments: ${chalk.cyan(totalEnvironments)}`);
    console.log(`  Total Deployments: ${chalk.cyan(totalDeployments)}`);
    console.log(`  Active Deployments: ${chalk.green(activeDeployments)}`);
    console.log(`  Planned Deployments: ${chalk.cyan(plannedDeployments)}`);
    console.log(`  Initialized Deployments: ${chalk.blue(initializedDeployments)}`);
    console.log(`  Configured (Files Only): ${chalk.blue(configuredDeployments)}`);
    console.log(`  Failed Deployments: ${chalk.red(failedDeployments)}`);
    console.log(`  Pending Deployments: ${chalk.yellow(pendingDeployments)}`);
    console.log(`  Not Deployed: ${chalk.gray(notDeployed)}`);
    console.log(`  DNS Conflicts: ${chalk.red(totalConflicts)} (${chalk.green(resolvedConflicts)} resolved)`);
  }

  private getStatusColor(status: string): (text: string) => string {
    switch (status) {
      case 'deployed':
        return chalk.green;
      case 'planned':
        return chalk.cyan;
      case 'initialized':
        return chalk.blue;
      case 'configured':
        return chalk.blue;
      case 'deploying':
        return chalk.blue;
      case 'pending':
        return chalk.yellow;
      case 'failed':
        return chalk.red;
      case 'destroyed':
        return chalk.gray;
      case 'Not Deployed':
        return chalk.gray;
      default:
        return chalk.white;
    }
  }

  private getStatusIcon(status: string): string {
    switch (status) {
      case 'deployed':
        return '✅';
      case 'planned':
        return '📋';
      case 'initialized':
        return '🔧';
      case 'configured':
        return '📁';
      case 'deploying':
        return '🔄';
      case 'pending':
        return '⏳';
      case 'failed':
        return '❌';
      case 'destroyed':
        return '🗑️';
      case 'Not Deployed':
        return '❌';
      default:
        return '❓';
    }
  }

  private getSourceIcon(source: 'database' | 'filesystem' | 'both' | 'none'): string {
    switch (source) {
      case 'database':
        return '🗄️';
      case 'filesystem':
        return '📁';
      case 'both':
        return '🔗';
      case 'none':
        return '❌';
      default:
        return '❓';
    }
  }

  private getFilesIcon(hasTerraformState: boolean, hasConfigFiles: boolean): string {
    if (hasTerraformState && hasConfigFiles) {
      return '📋✅';
    } else if (hasConfigFiles) {
      return '📋';
    } else if (hasTerraformState) {
      return '✅';
    } else {
      return '❌';
    }
  }
}