import { exec } from 'child_process';
import { promisify } from 'util';
import type { ReservedIP, IPAllocationOptions, IPReleaseOptions, IPCleanupOptions, IPManagementResult } from '../types/index';
import { logger } from '../utils/logger';

const execAsync = promisify(exec);

export class VultrIPProvider {
  private apiKey: string;

  constructor() {
    this.apiKey =
      process.env['TF_VAR_vultr_api_key'] ||
      process.env['VULTR_API_KEY'] ||
      process.env['vultr_api_key'] ||
      '';
    
    if (!this.apiKey) {
      throw new Error(
        'Vultr API key required (vultr_api_key, VULTR_API_KEY, or TF_VAR_vultr_api_key)'
      );
    }
  }

  async listReservedIPs(region: string): Promise<ReservedIP[]> {
    try {
      logger.info(`Fetching Vultr reserved IPs for region: ${region}`);
      
      const { stdout } = await execAsync(`vultr reserved-ip list --region ${region} --output json`);
      const data = JSON.parse(stdout);
      
      const reservedIPs: ReservedIP[] = data.map((ip: any) => ({
        id: ip.id,
        provider: 'vultr',
        ip: ip.ip,
        region: ip.region,
        label: ip.label || undefined,
        attachedTo: ip.instance_id || undefined,
        status: ip.instance_id ? 'in_use' : 'available',
        createdAt: new Date(ip.date_created),
        project: this.extractProjectFromLabel(ip.label),
        environment: this.extractEnvironmentFromLabel(ip.label)
      }));

      logger.info(`Found ${reservedIPs.length} reserved IPs in region ${region}`);
      return reservedIPs;

    } catch (error) {
      logger.error(`Failed to list Vultr reserved IPs for region ${region}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async allocateReservedIP(options: IPAllocationOptions): Promise<ReservedIP> {
    try {
      logger.info(`Allocating Vultr reserved IP in region: ${options.region}`);
      
      // First check if there's an available IP we can reuse
      const existingIPs = await this.listReservedIPs(options.region);
      const availableIP = existingIPs.find(ip => 
        !ip.attachedTo && 
        (!ip.project || ip.project === options.project) &&
        (!ip.environment || ip.environment === options.environment)
      );

      if (availableIP) {
        logger.info(`Reusing available reserved IP: ${availableIP.ip}`);
        return availableIP;
      }

      // Create new reserved IP
      const label = this.createLabel(options.project, options.environment, options.label);
      const { stdout } = await execAsync(`vultr reserved-ip create --region ${options.region} --label "${label}" --output json`);
      const data = JSON.parse(stdout);

      const reservedIP: ReservedIP = {
        id: data.id,
        provider: 'vultr',
        ip: data.ip,
        region: data.region,
        status: 'available',
        createdAt: new Date(data.date_created),
        ...(data.label ? { label: data.label } : {}),
        ...(options.project !== undefined ? { project: options.project } : {}),
        ...(options.environment !== undefined ? { environment: options.environment } : {}),
      };

      logger.info(`Successfully allocated reserved IP: ${reservedIP.ip}`);
      return reservedIP;

    } catch (error) {
      logger.error(`Failed to allocate Vultr reserved IP in region ${options.region}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async releaseReservedIP(options: IPReleaseOptions): Promise<void> {
    try {
      logger.info(`Releasing Vultr reserved IP: ${options.ipId}`);
      
      await execAsync(`vultr reserved-ip delete ${options.ipId}`);
      
      logger.info(`Successfully released reserved IP: ${options.ipId}`);

    } catch (error) {
      logger.error(`Failed to release Vultr reserved IP ${options.ipId}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async cleanupUnusedIPs(options: IPCleanupOptions): Promise<IPManagementResult> {
    try {
      logger.info(`Cleaning up unused Vultr reserved IPs in region: ${options.region}`);
      
      const reservedIPs = await this.listReservedIPs(options.region);
      const maxAgeDays = options.maxAgeDays || 7;
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - maxAgeDays);
      
      const unusedIPs = reservedIPs.filter(ip => 
        !ip.attachedTo && 
        ip.createdAt < cutoffDate
      );

      if (unusedIPs.length === 0) {
        return {
          success: true,
          message: `No unused reserved IPs found in region ${options.region}`
        };
      }

      logger.info(`Found ${unusedIPs.length} unused reserved IPs older than ${maxAgeDays} days`);

      if (options.dryRun) {
        return {
          success: true,
          data: unusedIPs,
          message: `Would delete ${unusedIPs.length} unused reserved IPs (dry run)`
        };
      }

      const deletedIPs: string[] = [];
      const errors: string[] = [];

      for (const ip of unusedIPs) {
        try {
          await this.releaseReservedIP({ provider: 'vultr', ipId: ip.id });
          deletedIPs.push(ip.ip);
        } catch (error) {
          errors.push(`${ip.ip}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      return {
        success: errors.length === 0,
        data: {
          deleted: deletedIPs,
          errors: errors
        },
        message: `Deleted ${deletedIPs.length} unused reserved IPs${errors.length > 0 ? `, ${errors.length} errors` : ''}`
      };

    } catch (error) {
      logger.error(`Failed to cleanup unused Vultr reserved IPs in region ${options.region}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async validateCredentials(): Promise<boolean> {
    try {
      await execAsync('vultr account --output json');
      return true;
    } catch (error) {
      logger.error('Vultr credentials validation failed', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      return false;
    }
  }

  private createLabel(project?: string, environment?: string, customLabel?: string): string {
    const parts: string[] = [];
    
    if (project) parts.push(`project:${project}`);
    if (environment) parts.push(`env:${environment}`);
    if (customLabel) parts.push(customLabel);
    
    return parts.join('|') || 'boundary-managed';
  }

  private extractProjectFromLabel(label?: string): string | undefined {
    if (!label) return undefined;
    const match = label.match(/project:([^|]+)/);
    return match ? match[1] : undefined;
  }

  private extractEnvironmentFromLabel(label?: string): string | undefined {
    if (!label) return undefined;
    const match = label.match(/env:([^|]+)/);
    return match ? match[1] : undefined;
  }
} 