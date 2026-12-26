import axios from 'axios';
import type { AxiosInstance } from 'axios';
import type { DNSRecord, CloudflareDNSRecord } from '../types/index';
import { logger } from '../utils/logger';

export class CloudflareDNSProvider {
  private client: AxiosInstance;
  private zoneId: string;
  private apiToken: string;

  constructor(zoneId?: string) {
    this.zoneId =
      zoneId ||
      process.env['CLOUDFLARE_ZONE_ID'] ||
      process.env['TF_VAR_cloudflare_zone_id'] ||
      process.env['cloudflare_zone_id'] ||
      '';
    this.apiToken =
      process.env['CLOUDFLARE_API_TOKEN'] ||
      process.env['TF_VAR_cloudflare_api_token'] ||
      process.env['cloudflare_api_token'] ||
      '';
    
    if (!this.apiToken) {
      throw new Error(
        'Cloudflare API token required (CLOUDFLARE_API_TOKEN, cloudflare_api_token, or TF_VAR_cloudflare_api_token)'
      );
    }
    
    if (!this.zoneId) {
      throw new Error(
        'Cloudflare zone ID required (parameter, CLOUDFLARE_ZONE_ID, cloudflare_zone_id, or TF_VAR_cloudflare_zone_id)'
      );
    }

    this.client = axios.create({
      baseURL: 'https://api.cloudflare.com/client/v4',
      headers: {
        'Authorization': `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json'
      }
    });
  }

  async getRecords(domain: string): Promise<DNSRecord[]> {
    try {
      logger.info(`Fetching Cloudflare DNS records for ${domain}`);
      
      const response = await this.client.get(`/zones/${this.zoneId}/dns_records`, {
        params: {
          name: domain,
          type: 'A'
        }
      });

      if (!response.data.success) {
        throw new Error(`Cloudflare API error: ${response.data.errors?.[0]?.message || 'Unknown error'}`);
      }

      const records: DNSRecord[] = response.data.result.map((record: CloudflareDNSRecord) => ({
        id: record.id,
        deploymentId: '', // Will be set when associated with deployment
        domain: record.name,
        recordType: record.type as any,
        value: record.content,
        ttl: record.ttl,
        provider: 'cloudflare',
        providerRecordId: record.id,
        status: 'active',
        createdAt: new Date(record.created_on),
        updatedAt: new Date(record.modified_on)
      }));

      logger.info(`Found ${records.length} DNS records for ${domain}`);
      return records;

    } catch (error) {
      logger.error(`Failed to get Cloudflare records for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async createRecord(domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    try {
      logger.info(`Creating Cloudflare DNS record: ${domain} ${type} ${value}`);
      
      const response = await this.client.post(`/zones/${this.zoneId}/dns_records`, {
        type,
        name: domain,
        content: value,
        ttl,
        proxied: false
      });

      if (!response.data.success) {
        throw new Error(`Cloudflare API error: ${response.data.errors?.[0]?.message || 'Unknown error'}`);
      }

      logger.info(`Successfully created DNS record: ${domain} ${type} ${value}`);

    } catch (error) {
      logger.error(`Failed to create Cloudflare DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async updateRecord(domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    try {
      // First get the existing record
      const records = await this.getRecords(domain);
      const record = records.find(r => r.recordType === type);
      
      if (!record) {
        throw new Error(`No ${type} record found for ${domain}`);
      }

      await this.updateRecordById(record.providerRecordId ?? record.id, domain, type, value, ttl);

    } catch (error) {
      logger.error(`Failed to update Cloudflare DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  /** Update one specific record (other records with the same name are untouched). */
  async updateRecordById(id: string, domain: string, type: string, value: string, ttl: number = 300): Promise<void> {
    logger.info(`Updating Cloudflare DNS record ${id}: ${domain} ${type} ${value}`);

    const response = await this.client.put(`/zones/${this.zoneId}/dns_records/${id}`, {
      type,
      name: domain,
      content: value,
      ttl,
      proxied: false
    });

    if (!response.data.success) {
      throw new Error(`Cloudflare API error: ${response.data.errors?.[0]?.message || 'Unknown error'}`);
    }

    logger.info(`Successfully updated DNS record ${id}: ${domain} ${type} ${value}`);
  }

  /** Delete one specific record. */
  async deleteRecordById(id: string): Promise<void> {
    logger.info(`Deleting Cloudflare DNS record ${id}`);

    const response = await this.client.delete(`/zones/${this.zoneId}/dns_records/${id}`);

    if (!response.data.success) {
      throw new Error(`Cloudflare API error: ${response.data.errors?.[0]?.message || 'Unknown error'}`);
    }

    logger.info(`Successfully deleted DNS record ${id}`);
  }

  async deleteRecord(domain: string, type: string, value: string): Promise<void> {
    try {
      // First get the existing record
      const records = await this.getRecords(domain);
      const record = records.find(r => r.recordType === type && r.value === value);
      
      if (!record) {
        logger.warn(`No ${type} record with value ${value} found for ${domain}`);
        return;
      }

      await this.deleteRecordById(record.providerRecordId ?? record.id);

    } catch (error) {
      logger.error(`Failed to delete Cloudflare DNS record for ${domain}`, { 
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
      logger.error(`Failed to create or update Cloudflare DNS record for ${domain}`, { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async validateCredentials(): Promise<boolean> {
    try {
      const response = await this.client.get(`/zones/${this.zoneId}`);
      return response.data.success;
    } catch (error) {
      logger.error('Cloudflare credentials validation failed', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      return false;
    }
  }
} 