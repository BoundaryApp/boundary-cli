import { Command } from 'commander';
import chalk from 'chalk';
import { exec } from 'child_process';
import { promisify } from 'util';
import { db } from '../db/connection';
import { deployments, monitoringLogs } from '../db/schema';
import { eq } from 'drizzle-orm';
import { logger } from '../utils/logger';
import { generateId } from '../utils/id';
import { getInfrastructureWorkspaceRoot, inferProjectName } from '../utils/paths';
import { buildUserCandidates } from '../utils/ssh-target';
import { loadUserDataEnvVars } from '../utils/user-data-substitution';

const execAsync = promisify(exec);

interface MonitorOptions {
  ipAddress: string;
  username?: string;
  environment?: string;
  timeout?: number;
  interval?: number;
  maxAttempts?: number;
}

export function monitorCommand(program: Command) {
  const monitor = program
    .command('monitor')
    .description('Monitor deployment status')
    .argument('<ip-address>', 'IP address to monitor')
    .option('-u, --username <user>', 'SSH username (default: sudo_username from .env.user_data, then root, ubuntu)', undefined)
    .option('-e, --environment <env>', 'Read sudo_username from .env.user_data.<env> (default: .env.user_data)')
    .option('-t, --timeout <seconds>', 'Timeout in seconds', '300')
    .option('-i, --interval <seconds>', 'Check interval in seconds', '30')
    .option('-m, --max-attempts <number>', 'Maximum attempts', '120')
    .action(async (ipAddress, options) => {
      try {
        const monitorManager = new MonitorManager();
        
        const monitorOptions: MonitorOptions = {
          ipAddress,
          username: options.username,
          environment: options.environment,
          timeout: parseInt(options.timeout),
          interval: parseInt(options.interval),
          maxAttempts: parseInt(options.maxAttempts)
        };

        await monitorManager.monitor(monitorOptions);
        
      } catch (error) {
        console.error(chalk.red('❌ Monitoring failed:'), error);
        logger.error('Monitoring failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });
}

export class MonitorManager {
  async monitor(options: MonitorOptions): Promise<void> {
    const usernames = await this.resolveUsernames(options);
    console.log(chalk.blue.bold(`🔍 Monitoring deployment at ${options.ipAddress}`));
    console.log(`Timeout: ${options.timeout}s, Interval: ${options.interval}s, Max Attempts: ${options.maxAttempts}`);
    
    const startTime = Date.now();
    let attempts = 0;
    
    while (attempts < options.maxAttempts!) {
      attempts++;
      
      console.log(chalk.blue(`\n📡 Attempt ${attempts}/${options.maxAttempts} - Checking ${options.ipAddress}...`));
      
      try {
        const status = await this.performHealthCheck(options.ipAddress, usernames);
        
        // Log to database
        await this.logHealthCheck(options.ipAddress, status, attempts);
        
        if (status.success) {
          console.log(chalk.green('✅ Deployment is healthy and ready!'));
          return;
        } else {
          console.log(chalk.yellow(`⚠️  Health check failed: ${status.error}`));
        }
        
      } catch (error) {
        console.log(chalk.red(`❌ Health check error: ${error}`));
        await this.logHealthCheck(options.ipAddress, { success: false, error: String(error) }, attempts);
      }
      
      // Check timeout
      if (Date.now() - startTime > options.timeout! * 1000) {
        console.log(chalk.red(`⏰ Timeout reached after ${options.timeout}s`));
        break;
      }
      
      // Wait before next attempt
      if (attempts < options.maxAttempts!) {
        console.log(chalk.gray(`⏳ Waiting ${options.interval}s before next attempt...`));
        await this.delay(options.interval! * 1000);
      }
    }
    
    console.log(chalk.red.bold('❌ Monitoring failed - deployment may not be ready'));
  }

  /** --username, else sudo_username from the workspace's .env.user_data, then root and ubuntu. */
  async resolveUsernames(options: MonitorOptions): Promise<string[]> {
    if (options.username) {
      return [options.username];
    }
    let envVars: Record<string, string> = {};
    try {
      ({ envVars } = await loadUserDataEnvVars(
        inferProjectName(),
        options.environment ?? '',
        '',
        getInfrastructureWorkspaceRoot()
      ));
    } catch (error) {
      console.log(chalk.gray(`  No sudo_username from .env.user_data: ${error instanceof Error ? error.message : String(error)}`));
    }
    return buildUserCandidates(undefined, envVars);
  }

  private async performHealthCheck(ipAddress: string, usernames: string[]): Promise<{ success: boolean; error?: string; responseTime?: number }> {
    const startTime = Date.now();

    for (const user of usernames) {
      try {
        await execAsync(
          `ssh -o ConnectTimeout=10 -o StrictHostKeyChecking=no -o BatchMode=yes ${user}@${ipAddress} "echo 'SSH connection test'"`
        );
        return { success: true, responseTime: Date.now() - startTime };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        if (user === usernames[usernames.length - 1]) {
          return { success: false, error: `SSH connection failed: ${errMsg}`, responseTime: Date.now() - startTime };
        }
      }
    }
    return { success: false, error: 'SSH connection failed' };
  }

  private async logHealthCheck(ipAddress: string, status: { success: boolean; error?: string; responseTime?: number }, attempt: number): Promise<void> {
    try {
      const rows = await db.select({ id: deployments.id }).from(deployments).where(eq(deployments.ipAddress, ipAddress)).limit(1);
      const deploymentId = rows[0]?.id ?? null;

      await db.insert(monitoringLogs).values({
        id: generateId(),
        deploymentId,
        checkType: 'health_check',
        status: status.success ? 'success' : 'failure',
        responseTime: status.responseTime ?? null,
        details: JSON.stringify({
          ipAddress,
          attempt,
          error: status.error
        }),
        createdAt: new Date()
      });
    } catch (error) {
      logger.error('Failed to log health check', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
} 