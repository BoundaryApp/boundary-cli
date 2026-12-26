import chalk from 'chalk';
import { table } from 'table';
import { db } from '../db/connection';
import { dnsConflicts, deployments, projects, environments } from '../db/schema';
import { eq } from 'drizzle-orm';
import type { 
  DNSProvider, 
  DNSRecord, 
  DNSConflict, 
  ConflictResolutionStrategy,
  DNSCheckResult 
} from '../types';
import { CloudflareDNSProvider } from '../providers/cloudflare';
import { Route53DNSProvider } from '../providers/route53';
import { logger } from '../utils/logger';
import {
  applyDnsChanges,
  describeChange,
  detectConflicts,
  planConflictResolution,
  planIpUpdate,
  type DnsChange,
} from './dns-changes';

export interface DNSManagerOptions {
  provider: DNSProvider;
  domains: string[];
  zoneId?: string | undefined;
  hostedZoneId?: string | undefined;
  apiToken?: string | undefined;
  awsProfile?: string | undefined;
  environment?: string | undefined;
  workspaceRoot?: string | undefined;
}

export interface DeploymentDetectionResult {
  total_deployments: number;
  conflict_count: number;
  deployments: Array<{
    project: string;
    provider: string;
    environment: string;
    public_ip: string;
    domains: string[];
  }>;
  conflicts: Record<string, Array<{
    project: string;
    provider: string;
    environment: string;
    public_ip: string;
  }>>;
}

export class DNSManager {
  private provider: any;
  private options: DNSManagerOptions;

  constructor(options: DNSManagerOptions) {
    this.options = options;
    this.provider = this.createDNSProvider();
  }

  private createDNSProvider() {
    switch (this.options.provider) {
      case 'cloudflare':
        return new CloudflareDNSProvider(this.options.zoneId);
      case 'route53':
        return new Route53DNSProvider(this.options.hostedZoneId);
      default:
        throw new Error(`Unsupported DNS provider: ${this.options.provider}`);
    }
  }

  /**
   * Check DNS records for conflicts
   */
  async checkDNSRecords(): Promise<DNSCheckResult> {
    logger.info('Checking DNS records for conflicts', { 
      provider: this.options.provider, 
      domains: this.options.domains 
    });

    const conflicts = detectConflicts(await this.getRecords());
    
    return {
      conflict_count: conflicts.length,
      conflicts: conflicts.map(conflict => ({
        domain: conflict.domain,
        recordType: conflict.recordType,
        unique_ips: [...new Set(conflict.conflictingRecords.map(r => r['value']))],
        record_count: conflict.conflictingRecords.length
      }))
    };
  }

  /** Current records for the configured domains. */
  async getRecords(): Promise<DNSRecord[]> {
    const records: DNSRecord[] = [];
    for (const domain of this.options.domains) {
      try {
        records.push(...(await this.provider.getRecords(domain)));
      } catch (error) {
        logger.error(`Failed to get records for ${domain}`, { 
          error: error instanceof Error ? error.message : String(error) 
        });
        throw error;
      }
    }
    return records;
  }

  /** Apply planned changes with the configured provider, logging each one. */
  async applyChanges(changes: DnsChange[]): Promise<void> {
    await applyDnsChanges(this.provider, changes, (change) =>
      console.log(chalk.green(`✅ ${describeChange(change)}`))
    );
  }

  /**
   * Display DNS records in a table format
   */
  displayDNSRecords(records: DNSRecord[]): void {
    if (records.length === 0) {
      console.log(chalk.yellow('No DNS records found'));
      return;
    }
    
    const tableData = [
      ['Domain', 'Type', 'Value', 'TTL', 'Provider', 'Status']
    ];
    
    for (const record of records) {
      tableData.push([
        record.domain,
        record['recordType'],
        record['value'],
        record['ttl'].toString(),
        record['provider'],
        record['status']
      ]);
    }
    
    console.log(table(tableData));
  }

  /**
   * Display conflicts in a readable format
   */
  displayConflicts(conflicts: DNSConflict[]): void {
    console.log(chalk.red('\n🚨 DNS Conflicts Detected:'));
    
    for (const conflict of conflicts) {
      console.log(chalk.yellow(`\nDomain: ${conflict.domain} (${conflict.recordType})`));
      console.log('Conflicting records:');
      
      const tableData = [
        ['Value', 'TTL', 'Provider', 'Status']
      ];
      
      for (const record of conflict.conflictingRecords) {
        if (record) {
          tableData.push([
            record['value'],
            record['ttl'].toString(),
            record['provider'],
            record['status']
          ]);
        }
      }
      
      console.log(table(tableData));
    }
  }

  /**
   * Point each configured domain at `ip` (update its A record, or create one).
   */
  async updateDNSRecords(ip: string): Promise<void> {
    console.log(chalk.blue('🔄 Updating DNS records...'));
    const changes = planIpUpdate(this.options.domains, await this.getRecords(), ip);
    if (changes.length === 0) {
      console.log(chalk.green(`✅ ${this.options.domains.join(', ')} already point to ${ip}`));
      return;
    }
    await this.applyChanges(changes);
  }

  /**
   * Resolve DNS conflicts with a specific strategy
   */
  async resolveConflicts(
    conflicts: DNSConflict[], 
    strategy: ConflictResolutionStrategy, 
    newIp: string
  ): Promise<void> {
    console.log(chalk.blue(`🔧 Resolving conflicts with strategy: ${strategy}`));
    await this.applyChanges(planConflictResolution(conflicts, strategy, newIp));

    for (const conflict of conflicts) {
      await db.update(dnsConflicts)
        .set({ 
          resolutionStrategy: strategy,
          resolvedAt: new Date()
        })
        .where(eq(dnsConflicts.id, conflict.id));
    }
  }

  /**
   * Store conflicts in database
   */
  async storeConflicts(conflicts: DNSConflict[]): Promise<void> {
    for (const conflict of conflicts) {
      await db.insert(dnsConflicts).values({
        id: conflict.id,
        domain: conflict.domain,
        recordType: conflict.recordType,
        conflictingRecords: JSON.stringify(conflict.conflictingRecords),
        ...(conflict.createdAt !== undefined ? { createdAt: conflict.createdAt } : {}),
      });
    }
  }

  /**
   * Detect current deployments and potential conflicts
   */
  async detectDeployments(): Promise<DeploymentDetectionResult> {
    logger.info('Detecting current deployments and conflicts');
    
    // Get all deployments from database (join project/environment — no drizzle relations defined)
    const deploymentRows = await db
      .select({
        id: deployments.id,
        provider: deployments.provider,
        ipAddress: deployments.ipAddress,
        deploymentConfig: deployments.deploymentConfig,
        terraformState: deployments.terraformState,
        projectName: projects.name,
        environmentName: environments.name,
      })
      .from(deployments)
      .leftJoin(projects, eq(deployments.projectId, projects.id))
      .leftJoin(environments, eq(deployments.environmentId, environments.id))
      .where(eq(deployments.status, 'deployed'));

    const result: DeploymentDetectionResult = {
      total_deployments: deploymentRows.length,
      conflict_count: 0,
      deployments: [],
      conflicts: {}
    };

    // Group deployments by domain
    const domainDeployments = new Map<string, Array<{
      project: string;
      provider: string;
      environment: string;
      public_ip: string;
    }>>();

    for (const deployment of deploymentRows) {
      if (deployment.ipAddress) {
        const projectName = deployment.projectName ?? 'unknown';
        const environmentName = deployment.environmentName ?? 'unknown';
        // Extract domains from deployment config
        const domains = this.extractDomainsFromDeployment(deployment);
        
        for (const domain of domains) {
          if (!domainDeployments.has(domain)) {
            domainDeployments.set(domain, []);
          }
          
          domainDeployments.get(domain)!.push({
            project: projectName,
            provider: deployment.provider,
            environment: environmentName,
            public_ip: deployment.ipAddress
          });
        }

        result.deployments.push({
          project: projectName,
          provider: deployment.provider,
          environment: environmentName,
          public_ip: deployment.ipAddress,
          domains
        });
      }
    }

    // Detect conflicts (multiple deployments pointing to same domain)
    for (const [domain, domainDeploys] of domainDeployments) {
      if (domainDeploys.length > 1) {
        result.conflicts[domain] = domainDeploys;
        result.conflict_count++;
      }
    }

    return result;
  }

  /**
   * Extract domains from deployment configuration
   */
  private extractDomainsFromDeployment(deployment: any): string[] {
    try {
      // deploy stores JSON.stringify(...) in a json-mode column, so it reads back as a string
      for (const key of ['deploymentConfig', 'terraformState']) {
        if (typeof deployment[key] === 'string') {
          deployment = { ...deployment, [key]: JSON.parse(deployment[key]) };
        }
      }
      if (deployment.deploymentConfig?.domains) {
        return deployment.deploymentConfig.domains;
      }
      
      if (deployment.terraformState?.domains) {
        return deployment.terraformState.domains;
      }
      
      // Try to extract from infrastructure config
      if (deployment.deploymentConfig?.infrastructure?.networking?.domains) {
        return deployment.deploymentConfig.infrastructure.networking.domains;
      }
      
      return [];
    } catch (error) {
      logger.error('Failed to extract domains from deployment', { 
        deploymentId: deployment.id, 
        error: error instanceof Error ? error.message : String(error) 
      });
      return [];
    }
  }

  /**
   * Display deployment detection results
   */
  displayDeploymentResults(result: DeploymentDetectionResult): void {
    console.log(chalk.blue('\n📊 Deployment Detection Results:'));
    console.log(`Total deployments: ${result.total_deployments}`);
    console.log(`Conflicts found: ${result.conflict_count}`);
    
    if (result.conflict_count > 0) {
      console.log(chalk.yellow('\n🚨 DNS Conflicts:'));
      for (const [domain, deployments] of Object.entries(result.conflicts)) {
        console.log(`\nDomain: ${domain}`);
        console.log('Deployments:');
        for (const deployment of deployments) {
          console.log(`  - ${deployment.project}/${deployment.provider}/${deployment.environment} -> ${deployment.public_ip}`);
        }
      }
    }
    
    console.log(chalk.blue('\n📋 Deployment Summary:'));
    for (const deployment of result.deployments) {
      console.log(`  - ${deployment.project}/${deployment.provider}/${deployment.environment} -> ${deployment.public_ip} | Domains: ${deployment.domains.join(', ')}`);
    }
  }
} 