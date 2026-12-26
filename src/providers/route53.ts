import { execSync } from 'child_process';
import type { DNSRecord, Route53DNSRecord } from '../types/index';
import { logger } from '../utils/logger';

export class Route53DNSProvider {
  private hostedZoneId: string;

  constructor(hostedZoneId?: string) {
    this.hostedZoneId = hostedZoneId || process.env['AWS_ROUTE53_HOSTED_ZONE_ID'] || '';
    
    if (!this.hostedZoneId) {
      throw new Error('AWS_ROUTE53_HOSTED_ZONE_ID environment variable is required');
    }

    // Check if AWS CLI is available
    try {
      execSync('aws --version', { stdio: 'pipe' });
    } catch (error) {
      throw new Error('AWS CLI is not installed or not in PATH');
    }
  }

  async getRecords(domain: string): Promise<DNSRecord[]> {
    try {
      logger.info(`Fetching Route53 DNS records for ${domain}`);
      
      const command = `aws route53 list-resource-record-sets --hosted-zone-id ${this.hostedZoneId} --query "ResourceRecordSets[?Name=='${domain}.']" --output json`;
      const output = execSync(command, { encoding: 'utf8' });
      const records = JSON.parse(output);

      const dnsRecords: DNSRecord[] = records.map((record: Route53DNSRecord) => ({
        id: record.Name, // Use domain name as ID since Route53 doesn't expose record IDs
        deploymentId: '', // Will be set when associated with deployment
        domain: record.Name.replace(/\.$/, ''), // Remove trailing dot
        recordType: record.Type as any,
        value: record.ResourceRecords?.[0]?.Value || '',
        ttl: record.TTL || 300,
        provider: 'route53',
        providerRecordId: record.Name, // Route53 doesn't expose individual record IDs
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date()
      }));

      logger.info(`Found ${dnsRecords.length} DNS records for ${domain}`);
      return dnsRecords;

    } catch (error) {
      logger.error(`Failed to get Route53 records for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async createRecord(domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    try {
      logger.info(`Creating Route53 DNS record: ${domain} ${type} ${value}`);
      
      const changeBatch = {
        Changes: [
          {
            Action: 'CREATE',
            ResourceRecordSet: {
              Name: domain,
              Type: type,
              TTL: ttl,
              ResourceRecords: [
                {
                  Value: value
                }
              ]
            }
          }
        ]
      };

      const command = `aws route53 change-resource-record-sets --hosted-zone-id ${this.hostedZoneId} --change-batch '${JSON.stringify(changeBatch)}'`;
      execSync(command, { stdio: 'pipe' });

      logger.info(`Successfully created DNS record: ${domain} ${type} ${value}`);

    } catch (error) {
      logger.error(`Failed to create Route53 DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async updateRecord(domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    try {
      logger.info(`Updating Route53 DNS record: ${domain} ${type} ${value}`);
      
      const changeBatch = {
        Changes: [
          {
            Action: 'UPSERT',
            ResourceRecordSet: {
              Name: domain,
              Type: type,
              TTL: ttl,
              ResourceRecords: [
                {
                  Value: value
                }
              ]
            }
          }
        ]
      };

      const command = `aws route53 change-resource-record-sets --hosted-zone-id ${this.hostedZoneId} --change-batch '${JSON.stringify(changeBatch)}'`;
      execSync(command, { stdio: 'pipe' });

      logger.info(`Successfully updated DNS record: ${domain} ${type} ${value}`);

    } catch (error) {
      logger.error(`Failed to update Route53 DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async deleteRecord(domain: string, type: string, value: string): Promise<void> {
    try {
      logger.info(`Deleting Route53 DNS record: ${domain} ${type} ${value}`);
      
      const changeBatch = {
        Changes: [
          {
            Action: 'DELETE',
            ResourceRecordSet: {
              Name: domain,
              Type: type,
              TTL: 300, // TTL is required for DELETE operations
              ResourceRecords: [
                {
                  Value: value
                }
              ]
            }
          }
        ]
      };

      const command = `aws route53 change-resource-record-sets --hosted-zone-id ${this.hostedZoneId} --change-batch '${JSON.stringify(changeBatch)}'`;
      execSync(command, { stdio: 'pipe' });

      logger.info(`Successfully deleted DNS record: ${domain} ${type} ${value}`);

    } catch (error) {
      logger.error(`Failed to delete Route53 DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async createOrUpdateRecord(domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    try {
      const records = await this.getRecords(domain);
      const existingRecord = records.find(r => r.recordType === type);
      
      if (existingRecord) {
        await this.updateRecord(domain, type, value, ttl);
      } else {
        await this.createRecord(domain, type, value, ttl);
      }

    } catch (error) {
      logger.error(`Failed to create or update Route53 DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async validateCredentials(): Promise<boolean> {
    try {
      const command = `aws route53 get-hosted-zone --id ${this.hostedZoneId}`;
      execSync(command, { stdio: 'pipe' });
      return true;
    } catch (error) {
      logger.error('Route53 credentials validation failed', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      return false;
    }
  }
} 