import { Command } from 'commander';
import chalk from 'chalk';
import { logger } from '../utils/logger';
import { db } from '../db/connection';
import { deployments, dnsRecords, monitoringLogs } from '../db/schema';
import { eq, lt, and, sql } from 'drizzle-orm';

export function clearFailedCommand(program: Command) {
  const clearFailed = program
    .command('clear-failed')
    .description('Clear all failed deployments from the database')
    .option('-f, --force', 'Skip confirmation prompt')
    .option('--dry-run', 'Show what would be cleared without actually clearing')
    .option('--project <project>', 'Clear failed deployments for specific project only')
    .option('--provider <provider>', 'Clear failed deployments for specific provider only')
    .option('--older-than <days>', 'Clear failed deployments older than specified days', parseInt)
    .action(async (options) => {
      try {
        console.log(chalk.blue.bold('🧹 Clearing failed deployments from database'));
        
        // Build query conditions
        const conditions = [eq(deployments.status, 'failed')];
        
        if (options.project) {
          conditions.push(eq(deployments.projectId, options.project));
          console.log(chalk.blue(`📁 Filtering by project: ${options.project}`));
        }
        
        if (options.provider) {
          conditions.push(eq(deployments.provider, options.provider));
          console.log(chalk.blue(`☁️  Filtering by provider: ${options.provider}`));
        }
        
        if (options.olderThan) {
          const cutoffDate = new Date();
          cutoffDate.setDate(cutoffDate.getDate() - options.olderThan);
          const cutoffTimestamp = Math.floor(cutoffDate.getTime() / 1000);
          // Use a raw SQL condition for date comparison
          conditions.push(sql`${deployments.createdAt} < ${cutoffTimestamp}`);
          console.log(chalk.blue(`📅 Filtering deployments older than ${options.olderThan} days`));
        }
        
        // Get failed deployments count
        const failedDeployments = await db
          .select({
            id: deployments.id,
            projectId: deployments.projectId,
            provider: deployments.provider,
            status: deployments.status,
            createdAt: deployments.createdAt,
            ipAddress: deployments.ipAddress
          })
          .from(deployments)
          .where(conditions.length > 1 ? and(...conditions) : conditions[0]);
        
        if (failedDeployments.length === 0) {
          console.log(chalk.green('✅ No failed deployments found to clear'));
          return;
        }
        
        console.log(chalk.yellow(`📊 Found ${failedDeployments.length} failed deployment(s) to clear:`));
        
        // Display failed deployments
        failedDeployments.forEach((deployment, index) => {
          const date = deployment.createdAt ? new Date(deployment.createdAt.getTime()).toLocaleDateString() : 'Unknown';
          console.log(chalk.gray(`  ${index + 1}. ${deployment.projectId} (${deployment.provider}) - ${date} - ${deployment.ipAddress || 'No IP'}`));
        });
        
        if (options.dryRun) {
          console.log(chalk.yellow('⚠️  DRY RUN - No deployments will be cleared'));
          return;
        }
        
        if (!options.force) {
          const inquirer = await import('inquirer');
          const { answer } = await inquirer.default.prompt([
            {
              type: 'confirm',
              name: 'answer',
              message: `Are you sure you want to clear ${failedDeployments.length} failed deployment(s)? This action cannot be undone.`,
              default: false
            }
          ]);
          
          if (!answer) {
            console.log(chalk.yellow('❌ Operation cancelled'));
            return;
          }
        }
        
        // Get deployment IDs to clear
        const deploymentIds = failedDeployments.map(d => d.id);
        
        // Clear related records first (due to foreign key constraints)
        console.log(chalk.blue('🗑️  Clearing related DNS records...'));
        let totalDeletedDnsRecords = 0;
        for (const deploymentId of deploymentIds) {
          const deletedDnsRecords = await db
            .delete(dnsRecords)
            .where(eq(dnsRecords.deploymentId, deploymentId));
          totalDeletedDnsRecords += deletedDnsRecords.changes || 0;
        }
        
        console.log(chalk.blue('🗑️  Clearing monitoring logs...'));
        let totalDeletedMonitoringLogs = 0;
        for (const deploymentId of deploymentIds) {
          const deletedMonitoringLogs = await db
            .delete(monitoringLogs)
            .where(eq(monitoringLogs.deploymentId, deploymentId));
          totalDeletedMonitoringLogs += deletedMonitoringLogs.changes || 0;
        }
        
        // Clear failed deployments
        console.log(chalk.blue('🗑️  Clearing failed deployments...'));
        let totalDeletedDeployments = 0;
        for (const deploymentId of deploymentIds) {
          const deletedDeployments = await db
            .delete(deployments)
            .where(eq(deployments.id, deploymentId));
          totalDeletedDeployments += deletedDeployments.changes || 0;
        }
        
        console.log(chalk.green(`✅ Successfully cleared ${failedDeployments.length} failed deployment(s)`));
        console.log(chalk.gray(`   - Deployments: ${totalDeletedDeployments}`));
        console.log(chalk.gray(`   - DNS Records: ${totalDeletedDnsRecords}`));
        console.log(chalk.gray(`   - Monitoring Logs: ${totalDeletedMonitoringLogs}`));
        
        logger.info('Cleared failed deployments', { 
          count: failedDeployments.length,
          project: options.project,
          provider: options.provider,
          olderThan: options.olderThan
        });
        
      } catch (error) {
        console.error(chalk.red('❌ Failed to clear deployments:'), error);
        logger.error('Failed to clear deployments', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
} 