import { execSync } from 'child_process';
import { resolveScalewayZone, checkScalewayAccess } from './scaleway-api';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import type { Provider, EnvironmentType } from '../types/index';
import { logger } from './logger';
import inquirer from 'inquirer';
import { writeEnvFile, getHetznerToken, getHetznerLocation } from './env';
import { getInfrastructureWorkspaceRoot } from './paths';
import { findInfrastructureConfig } from './config-loader';

export interface ProviderValidationResult {
  isValid: boolean;
  message: string;
  details?: string;
  warnings?: string[];
}

export interface CachedProviderData {
  timestamp: number;
  data: any;
}

export interface ValidationConfig {
  provider: Provider;
  environment: EnvironmentType;
  project?: string;
  refreshCache?: boolean;
  verbose?: boolean;
}

export class ProviderValidator {
  private projectRoot: string;
  private cacheDir: string;
  private cacheExpiryHours = 24;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.cacheDir = join(projectRoot, '.cache', 'provider-data');
    this.ensureCacheDir();
  }

  /**
   * Main validation method that orchestrates all provider-specific validations
   */
  async validateProviderValues(config: ValidationConfig): Promise<ProviderValidationResult> {
    const { provider, environment, refreshCache = false, verbose = false } = config;
    
    try {
      if (verbose) {
        console.log(`🔍 Validating ${provider} provider values for ${environment} environment...`);
      }

      // Get provider-specific validator
      const validator = this.getValidator(provider);
      if (!validator) {
        return {
          isValid: false,
          message: `No validator available for provider: ${provider}`
        };
      }

      // Validate configuration against provider APIs
      const result = await validator.validateConfig(config);
      
      if (verbose && result.warnings && result.warnings.length > 0) {
        console.log('⚠️  Validation warnings:');
        result.warnings.forEach(warning => console.log(`  - ${warning}`));
      }

      return result;
    } catch (error) {
      return {
        isValid: false,
        message: `Provider validation failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  /**
   * Get cached provider data
   */
  private getCachedData(filename: string): any | null {
    const cacheFile = join(this.cacheDir, filename);
    
    if (!existsSync(cacheFile)) {
      return null;
    }

    try {
      const content = readFileSync(cacheFile, 'utf8');
      const cached: CachedProviderData = JSON.parse(content);
      
      // Check if cache is expired
      const now = Date.now();
      const cacheAge = now - cached.timestamp;
      const expiryMs = this.cacheExpiryHours * 60 * 60 * 1000;
      
      if (cacheAge > expiryMs) {
        return null; // Cache expired
      }
      
      return cached.data;
    } catch {
      return null; // Invalid cache file
    }
  }

  /**
   * Save data to cache
   */
  private saveToCache(filename: string, data: any): void {
    const cacheFile = join(this.cacheDir, filename);
    const cached: CachedProviderData = {
      timestamp: Date.now(),
      data
    };
    
    writeFileSync(cacheFile, JSON.stringify(cached, null, 2));
  }

  /**
   * Ensure cache directory exists
   */
  private ensureCacheDir(): void {
    if (!existsSync(this.cacheDir)) {
      mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  /**
   * Get provider-specific validator
   */
  private getValidator(provider: Provider): ProviderValidatorInterface | null {
    switch (provider) {
      case 'aws':
        return new AWSValidator(this);
      case 'gcp':
        return new GCPValidator(this);
      case 'azure':
        return new AzureValidator(this);
      case 'oci':
        return new OCIValidator(this);
      case 'scaleway':
        return new ScalewayValidator(this);
      case 'vultr':
        return new VultrValidator(this);
      case 'digitalocean':
        return new DigitalOceanValidator(this);
      case 'hetzner':
        return new HetznerValidator(this);
      default:
        return null;
    }
  }
}

/**
 * Interface for provider-specific validators
 */
interface ProviderValidatorInterface {
  validateConfig(config: ValidationConfig): Promise<ProviderValidationResult>;
}

/**
 * AWS Provider Validator
 */
class AWSValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const warnings: string[] = [];
    
    try {
      // Validate AWS CLI is available
      try {
        execSync('aws --version', { stdio: 'pipe' });
      } catch {
        return {
          isValid: false,
          message: 'AWS CLI is not installed or not in PATH',
          details: 'Install AWS CLI: https://aws.amazon.com/cli/'
        };
      }

      // Get regions
      const regions = await this.getRegions(config.refreshCache);
      if (!regions) {
        return {
          isValid: false,
          message: 'Failed to fetch AWS regions',
          details: 'Check AWS credentials and permissions'
        };
      }

      // Validate region if specified in environment
      const region = process.env['AWS_DEFAULT_REGION'] || process.env['TF_VAR_aws_region'];
      if (region && !regions.includes(region)) {
        return {
          isValid: false,
          message: `Invalid AWS region: ${region}`,
          details: `Valid regions: ${regions.slice(0, 10).join(', ')}${regions.length > 10 ? '...' : ''}`
        };
      }

      // Get availability zones if region is specified
      if (region) {
        const zones = await this.getAvailabilityZones(region, config.refreshCache);
        if (zones && zones.length > 0) {
          warnings.push(`Available zones in ${region}: ${zones.join(', ')}`);
        }
      }

      return {
        isValid: true,
        message: 'AWS configuration is valid',
        warnings
      };
    } catch (error) {
      return {
        isValid: false,
        message: 'AWS validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async getRegions(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'aws_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('aws ec2 describe-regions --query "Regions[].RegionName" --output json', { stdio: 'pipe' });
      const regions = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, regions);
      return regions;
    } catch {
      return null;
    }
  }

  private async getAvailabilityZones(region: string, refreshCache = false): Promise<string[] | null> {
    const cacheFile = `aws_availability_zones_${region}.json`;
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync(`aws ec2 describe-availability-zones --region ${region} --query "AvailabilityZones[].ZoneName" --output json`, { stdio: 'pipe' });
      const zones = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, zones);
      return zones;
    } catch {
      return null;
    }
  }
}

/**
 * GCP Provider Validator
 */
class GCPValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const warnings: string[] = [];
    
    try {
      // Validate gcloud CLI is available
      try {
        execSync('gcloud --version', { stdio: 'pipe' });
      } catch {
        return {
          isValid: false,
          message: 'Google Cloud CLI is not installed or not in PATH',
          details: 'Install gcloud: https://cloud.google.com/sdk/docs/install'
        };
      }

      // Get regions
      const regions = await this.getRegions(config.refreshCache);
      if (!regions) {
        return {
          isValid: false,
          message: 'Failed to fetch GCP regions',
          details: 'Check gcloud authentication and permissions'
        };
      }

      // Get zones
      const zones = await this.getZones(config.refreshCache);
      if (zones) {
        warnings.push(`Available zones: ${zones.slice(0, 5).join(', ')}${zones.length > 5 ? '...' : ''}`);
      }

      // Get projects
      const projects = await this.getProjects(config.refreshCache);
      if (projects && projects.length > 0) {
        warnings.push(`Available projects: ${projects.slice(0, 3).join(', ')}${projects.length > 3 ? '...' : ''}`);
      }

      return {
        isValid: true,
        message: 'GCP configuration is valid',
        warnings
      };
    } catch (error) {
      return {
        isValid: false,
        message: 'GCP validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async getRegions(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'gcp_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('gcloud compute regions list --format="value(name)"', { stdio: 'pipe' });
      const regions = output.toString().trim().split('\n').filter(r => r);
      this.validator['saveToCache'](cacheFile, regions);
      return regions;
    } catch {
      return null;
    }
  }

  private async getZones(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'gcp_zones.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('gcloud compute zones list --format="value(name)"', { stdio: 'pipe' });
      const zones = output.toString().trim().split('\n').filter(z => z);
      this.validator['saveToCache'](cacheFile, zones);
      return zones;
    } catch {
      return null;
    }
  }

  private async getProjects(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'gcp_projects.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('gcloud projects list --format="value(projectId)"', { stdio: 'pipe' });
      const projects = output.toString().trim().split('\n').filter(p => p);
      this.validator['saveToCache'](cacheFile, projects);
      return projects;
    } catch {
      return null;
    }
  }
}

/**
 * Azure Provider Validator
 */
class AzureValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const warnings: string[] = [];
    
    try {
      // Validate Azure CLI is available
      try {
        execSync('az version', { stdio: 'pipe' });
      } catch {
        return {
          isValid: false,
          message: 'Azure CLI is not installed or not in PATH',
          details: 'Install Azure CLI: https://docs.microsoft.com/en-us/cli/azure/install-azure-cli'
        };
      }

      // Get locations
      const locations = await this.getLocations(config.refreshCache);
      if (!locations) {
        return {
          isValid: false,
          message: 'Failed to fetch Azure locations',
          details: 'Check Azure CLI authentication and permissions'
        };
      }

      warnings.push(`Available locations: ${locations.slice(0, 5).join(', ')}${locations.length > 5 ? '...' : ''}`);

      return {
        isValid: true,
        message: 'Azure configuration is valid',
        warnings
      };
    } catch (error) {
      return {
        isValid: false,
        message: 'Azure validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async getLocations(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'azure_locations.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('az account list-locations --query "[].name" --output json', { stdio: 'pipe' });
      const locations = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, locations);
      return locations;
    } catch {
      return null;
    }
  }
}

/**
 * OCI Provider Validator
 */
class OCIValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const warnings: string[] = [];
    
    try {
      // Validate OCI CLI is available
      try {
        execSync('oci --version', { stdio: 'pipe' });
      } catch {
        return {
          isValid: false,
          message: 'OCI CLI is not installed or not in PATH',
          details: 'Install OCI CLI: https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm'
        };
      }

      // Get regions
      const regions = await this.getRegions(config.refreshCache);
      if (!regions) {
        return {
          isValid: false,
          message: 'Failed to fetch OCI regions',
          details: 'Check OCI CLI configuration and permissions'
        };
      }

      // Get availability domains
      const availabilityDomains = await this.getAvailabilityDomains(config.refreshCache);
      if (availabilityDomains) {
        warnings.push(`Available domains: ${availabilityDomains.slice(0, 3).join(', ')}${availabilityDomains.length > 3 ? '...' : ''}`);
      }

      // Get compartments
      const compartments = await this.getCompartments(config.refreshCache);
      if (compartments && compartments.length > 0) {
        warnings.push(`Available compartments: ${compartments.slice(0, 3).join(', ')}${compartments.length > 3 ? '...' : ''}`);
      }

      return {
        isValid: true,
        message: 'OCI configuration is valid',
        warnings
      };
    } catch (error) {
      return {
        isValid: false,
        message: 'OCI validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async getRegions(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'oci_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('oci iam region list --query "data[].name" --output json', { stdio: 'pipe' });
      const regions = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, regions);
      return regions;
    } catch {
      return null;
    }
  }

  private async getAvailabilityDomains(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'oci_availability_domains.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('oci iam availability-domain list --query "data[].name" --output json', { stdio: 'pipe' });
      const domains = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, domains);
      return domains;
    } catch {
      return null;
    }
  }

  private async getCompartments(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'oci_compartments.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const output = execSync('oci iam compartment list --query "data[].name" --output json', { stdio: 'pipe' });
      const compartments = JSON.parse(output.toString());
      this.validator['saveToCache'](cacheFile, compartments);
      return compartments;
    } catch {
      return null;
    }
  }
}

/**
 * Scaleway Provider Validator: REST API only (no scw CLI).
 */
class ScalewayValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(_config: ValidationConfig): Promise<ProviderValidationResult> {
    const env = process.env;
    const secretKey = env['TF_VAR_scaleway_secret_key'] || env['SCW_SECRET_KEY'];
    const projectId = env['TF_VAR_scaleway_project_id'] || env['SCW_DEFAULT_PROJECT_ID'];
    if (!secretKey || !projectId) {
      return {
        isValid: false,
        message: 'Scaleway secret key or project id not found',
        details: 'Set scaleway_secret_key and scaleway_project_id (or SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID)'
      };
    }

    const zone = resolveScalewayZone(
      env['TF_VAR_scaleway_region'] || env['SCW_DEFAULT_REGION'],
      env['TF_VAR_scaleway_zone'] || env['SCW_DEFAULT_ZONE']
    );
    if ('error' in zone) {
      return { isValid: false, message: 'Invalid Scaleway region or zone', details: zone.error };
    }

    const access = await checkScalewayAccess({ secretKey, projectId, zone: zone.zone });
    if (!access.ok) {
      return { isValid: false, message: 'Scaleway API check failed', details: access.message };
    }

    const warnings = [`Zone: ${zone.zone}`];
    if (access.sshKeyCount > 1) {
      warnings.push(`Scaleway installs all ${access.sshKeyCount} enabled SSH keys in project ${projectId} on new servers`);
    }
    return { isValid: true, message: 'Scaleway configuration is valid', warnings };
  }
}

/**
 * Vultr Provider Validator
 */
class VultrValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const warnings: string[] = [];
    
    try {
      // Check for Vultr API key
      const apiKey = process.env['VULTR_API_KEY'] || process.env['TF_VAR_vultr_api_key'];
      if (!apiKey) {
        return {
          isValid: false,
          message: 'Vultr API key not found',
          details: 'Set VULTR_API_KEY or TF_VAR_vultr_api_key environment variable'
        };
      }

      // Get regions via API
      const regions = await this.getRegions(config.refreshCache);
      if (!regions) {
        return {
          isValid: false,
          message: 'Failed to fetch Vultr regions',
          details: 'Check Vultr API key and network connectivity'
        };
      }

      // Validate region if specified
      const region = process.env['VULTR_REGION'] || process.env['TF_VAR_vultr_region'];
      if (region && !regions.includes(region)) {
        return {
          isValid: false,
          message: `Invalid Vultr region: ${region}`,
          details: `Valid regions: ${regions.slice(0, 10).join(', ')}${regions.length > 10 ? '...' : ''}`
        };
      }

      // If no region is specified, prompt user to select one
      if (!region) {
        const selectedRegion = await this.promptForRegion(regions, config);
        if (!selectedRegion) {
          return {
            isValid: false,
            message: 'No Vultr region selected',
            details: 'Region selection was cancelled'
          };
        }
        
        // Write the selected region to the appropriate .env file
        await this.writeRegionToEnvFile(selectedRegion, config);
        
        // Update process.env for immediate use
        process.env['TF_VAR_vultr_region'] = selectedRegion;
        
        warnings.push(`Selected region: ${selectedRegion}`);
      }

      warnings.push(`Available regions: ${regions.slice(0, 5).join(', ')}${regions.length > 5 ? '...' : ''}`);

      // Check block storage availability if region is specified
      const currentRegion = region || process.env['TF_VAR_vultr_region'];
      if (currentRegion) {
        const blockStorageAvailable = await this.checkBlockStorageAvailability(currentRegion, config.refreshCache);
        if (blockStorageAvailable) {
          warnings.push(`Block storage is available in region: ${currentRegion}`);
        } else {
          // Get regions that support block storage to suggest alternatives
          const blockStorageRegions = await this.getBlockStorageRegions(config.refreshCache);
          const alternativeRegions = blockStorageRegions.slice(0, 5).join(', ');
          
          return {
            isValid: false,
            message: `Block storage is not available in region: ${currentRegion}`,
            details: `This region does not have a block storage cluster. Please select a different region that supports block storage. Available regions with block storage: ${alternativeRegions}`,
            warnings
          };
        }
      }

      return {
        isValid: true,
        message: 'Vultr configuration is valid',
        warnings
      };
    } catch (error) {
      return {
        isValid: false,
        message: 'Vultr validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async promptForRegion(regions: string[], config: ValidationConfig): Promise<string | null> {
    try {
      console.log('\n🌍 Vultr Region Selection Required');
      console.log('No Vultr region has been configured. Please select a region:');
      
      const { selectedRegion } = await inquirer.prompt([
        {
          type: 'list',
          name: 'selectedRegion',
          message: 'Select a Vultr region:',
          choices: [
            ...regions.map(region => ({
              name: region,
              value: region
            })),
            new inquirer.Separator(),
            {
              name: 'Exit without selecting',
              value: null
            }
          ],
          pageSize: 15
        }
      ]);
      
      return selectedRegion;
    } catch (error) {
      logger.error('Failed to prompt for Vultr region', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      return null;
    }
  }

  private async writeRegionToEnvFile(region: string, config: ValidationConfig): Promise<void> {
    try {
      const { getInfrastructureWorkspaceRoot } = await import('./paths');
      const projectRoot = getInfrastructureWorkspaceRoot();
      const envFilePath = join(projectRoot, '.env.vultr');

      // Write the region to the .env file
      writeEnvFile(envFilePath, { 'TF_VAR_vultr_region': region }, true);
      
      console.log(`✅ Vultr region "${region}" has been saved to ${envFilePath}`);
      console.log('This region will be used for future deployments.');
      
    } catch (error) {
      logger.error('Failed to write Vultr region to .env file', { 
        region,
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  private async getRegions(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'vultr_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const apiKey = process.env['VULTR_API_KEY'] || process.env['TF_VAR_vultr_api_key'];
      const output = execSync(`curl -s -H "Authorization: Bearer ${apiKey}" https://api.vultr.com/v2/regions`, { stdio: 'pipe' });
      const data = JSON.parse(output.toString());
      const regions = data.regions.map((r: any) => r.id);
      this.validator['saveToCache'](cacheFile, regions);
      return regions;
    } catch {
      return null;
    }
  }

  private async checkBlockStorageAvailability(region: string, refreshCache = false): Promise<boolean> {
    const cacheFile = `vultr_block_storage_${region}.json`;
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached !== null) return cached;
    }

    try {
      const apiKey = process.env['VULTR_API_KEY'] || process.env['TF_VAR_vultr_api_key'];
      
      // First, try to get region-specific block storage information
      const output = execSync(`curl -s -H "Authorization: Bearer ${apiKey}" https://api.vultr.com/v2/regions/${region}`, { stdio: 'pipe' });
      const regionData = JSON.parse(output.toString());
      
      // Check if the region has block storage available
      if (regionData.region && regionData.region.options) {
        // Check for storage_opt block storage (more widely available)
        if (regionData.region.options.includes('block_storage_storage_opt')) {
          this.validator['saveToCache'](cacheFile, true);
          return true;
        }
        // Also check for high_perf block storage
        if (regionData.region.options.includes('block_storage_high_perf')) {
          this.validator['saveToCache'](cacheFile, true);
          return true;
        }
      }
      
      // Fallback: Check if we can create block storage in this region
      // by trying to list existing blocks (this will fail if region doesn't support it)
      try {
        const blocksOutput = execSync(`curl -s -H "Authorization: Bearer ${apiKey}" "https://api.vultr.com/v2/blocks?region=${region}"`, { stdio: 'pipe' });
        const blocksData = JSON.parse(blocksOutput.toString());
        
        // If we can successfully query blocks for this region, it supports block storage
        const hasBlockStorage = !blocksData.error;
        
        this.validator['saveToCache'](cacheFile, hasBlockStorage);
        return hasBlockStorage;
      } catch (blocksError) {
        // If we can't query blocks for this region, it likely doesn't support block storage
        this.validator['saveToCache'](cacheFile, false);
        return false;
      }
      
    } catch (error) {
      // If we can't check block storage availability, assume it's available
      // This prevents false negatives due to API issues
      logger.warn(`Could not verify block storage availability for region ${region}`, {
        error: error instanceof Error ? error.message : String(error)
      });
      return true;
    }
  }

  private async getBlockStorageRegions(refreshCache = false): Promise<string[]> {
    const cacheFile = 'vultr_block_storage_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const apiKey = process.env['VULTR_API_KEY'] || process.env['TF_VAR_vultr_api_key'];
      const output = execSync(`curl -s -H "Authorization: Bearer ${apiKey}" https://api.vultr.com/v2/regions`, { stdio: 'pipe' });
      const data = JSON.parse(output.toString());
      
      // Filter regions that support block storage
      const blockStorageRegions = data.regions
        .filter((r: any) => r.options && (r.options.includes('block_storage_storage_opt') || r.options.includes('block_storage_high_perf')))
        .map((r: any) => r.id);
      
      this.validator['saveToCache'](cacheFile, blockStorageRegions);
      return blockStorageRegions;
    } catch (error) {
      // If we can't get the list, return some known regions that support block storage
      logger.warn('Could not fetch block storage regions from API, using fallback list', {
        error: error instanceof Error ? error.message : String(error)
      });
      
      // Known regions that support block storage (as of 2024)
      const fallbackRegions = ['ewr', 'lhr', 'nrt', 'syd', 'fra', 'ams', 'lax', 'dfw', 'iad', 'sea'];
      return fallbackRegions;
    }
  }
}

class DigitalOceanValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const { environment, refreshCache = false, verbose = false } = config;
    
    try {
      // Check for required environment variables
      const token = process.env['DIGITALOCEAN_TOKEN'] || process.env['TF_VAR_digitalocean_token'];
      if (!token) {
        return {
          isValid: false,
          message: 'DigitalOcean API token not found. Please set DIGITALOCEAN_TOKEN or TF_VAR_digitalocean_token environment variable.'
        };
      }

      // Check for region configuration
      const region = process.env['TF_VAR_digitalocean_region'];
      if (!region) {
        // Try to get available regions and prompt user
        const regions = await this.getRegions(refreshCache);
        if (regions && regions.length > 0) {
          const selectedRegion = await this.promptForRegion(regions, config);
          if (selectedRegion) {
            await this.writeRegionToEnvFile(selectedRegion, config);
          } else {
            return {
              isValid: false,
              message: 'No region selected for DigitalOcean deployment.'
            };
          }
        } else {
          return {
            isValid: false,
            message: 'Could not retrieve DigitalOcean regions. Please set TF_VAR_digitalocean_region manually.'
          };
        }
      }

      // Validate region exists
      const regions = await this.getRegions(refreshCache);
      if (regions && !regions.includes(region!)) {
        return {
          isValid: false,
          message: `Invalid DigitalOcean region: ${region}. Available regions: ${regions.join(', ')}`
        };
      }

      // Check for SSH key configuration from infrastructure config file
      let sshKey = process.env['TF_VAR_ssh_public_key'];
      
      // If not in environment variables, try to read from infrastructure config file
      if (!sshKey && config.project) {
        try {
          const { config: infrastructureConfig } = await findInfrastructureConfig({
            projectRoot: this.validator['projectRoot'],
            environment: config.environment,
          });
          
          sshKey = infrastructureConfig?.infrastructure?.access?.ssh_public_key;
          
          if (!sshKey) {
            return {
              isValid: false,
              message: 'SSH public key not found in infrastructure config. Please add ssh_public_key to infrastructure.access section.'
            };
          }
        } catch (error) {
          return {
            isValid: false,
            message: `Failed to read SSH public key from infrastructure config: ${error instanceof Error ? error.message : String(error)}`
          };
        }
      } else if (!sshKey) {
        return {
          isValid: false,
          message: 'SSH public key not found. Please set TF_VAR_ssh_public_key environment variable or add ssh_public_key to infrastructure-config.json.'
        };
      }

      // Validate API token by making a test API call
      try {
        const output = execSync(`curl -s -H "Authorization: Bearer ${token}" https://api.digitalocean.com/v2/account`, { stdio: 'pipe' });
        const data = JSON.parse(output.toString());
        
        if (data.error) {
          return {
            isValid: false,
            message: `DigitalOcean API error: ${data.error.message}`
          };
        }

        if (verbose) {
          console.log(`✅ DigitalOcean API token validated for account: ${data.account?.email || 'Unknown'}`);
        }

      } catch (error) {
        return {
          isValid: false,
          message: `Failed to validate DigitalOcean API token: ${error instanceof Error ? error.message : String(error)}`
        };
      }

      return {
        isValid: true,
        message: 'DigitalOcean configuration is valid',
        details: `Region: ${region}, API token: Valid`
      };

    } catch (error) {
      return {
        isValid: false,
        message: `DigitalOcean validation failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private async promptForRegion(regions: string[], config: ValidationConfig): Promise<string | null> {
    const { writeEnvFile } = await import('./env');
    
    console.log('\nAvailable DigitalOcean regions:');
    regions.forEach((region, index) => {
      console.log(`  ${index + 1}. ${region}`);
    });

    const { choice } = await inquirer.prompt([
      {
        type: 'list',
        name: 'choice',
        message: 'Select a DigitalOcean region:',
        choices: regions.map(region => ({ name: region, value: region }))
      }
    ]);

    return choice;
  }

  private async writeRegionToEnvFile(region: string, _config: ValidationConfig): Promise<void> {
    const { writeEnvFile } = await import('./env');
    const envPath = join(this.validator['projectRoot'], '.env.digitalocean');
    await writeEnvFile(envPath, { TF_VAR_digitalocean_region: region });
    console.log(`✅ DigitalOcean region saved to: ${envPath}`);
  }

  private async getRegions(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'digitalocean_regions.json';
    
    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached) return cached;
    }

    try {
      const token = process.env['DIGITALOCEAN_TOKEN'] || process.env['TF_VAR_digitalocean_token'];
      const output = execSync(`curl -s -H "Authorization: Bearer ${token}" https://api.digitalocean.com/v2/regions`, { stdio: 'pipe' });
      const data = JSON.parse(output.toString());
      const regions = data.regions.map((r: any) => r.slug);
      this.validator['saveToCache'](cacheFile, regions);
      return regions;
    } catch {
      return null;
    }
  }
}

class HetznerTokenError extends Error {}

class HetznerValidator implements ProviderValidatorInterface {
  constructor(private validator: ProviderValidator) {}

  async validateConfig(config: ValidationConfig): Promise<ProviderValidationResult> {
    const { refreshCache = false, verbose = false } = config;
    const warnings: string[] = [];

    try {
      const token = getHetznerToken();
      if (!token) {
        return {
          isValid: false,
          message: 'Hetzner Cloud API token not found. Please set HCLOUD_TOKEN, TF_VAR_hcloud_token, or TF_VAR_hetzner_token environment variable.'
        };
      }

      let location = getHetznerLocation();
      if (!location) {
        const locations = await this.getLocations(refreshCache);
        if (locations && locations.length > 0) {
          const selectedLocation = await this.promptForLocation(locations, config);
          if (selectedLocation) {
            await this.writeLocationToEnvFile(selectedLocation, config);
            location = selectedLocation;
            process.env['TF_VAR_hetzner_location'] = selectedLocation;
          } else {
            return {
              isValid: false,
              message: 'No location selected for Hetzner Cloud deployment.'
            };
          }
        } else {
          return {
            isValid: false,
            message: 'Could not retrieve Hetzner locations. Please set TF_VAR_hetzner_location or TF_VAR_hcloud_location manually (e.g. fsn1, nbg1, hel1).'
          };
        }
      }

      const locations = await this.getLocations(refreshCache);
      if (locations && location && !locations.includes(location)) {
        return {
          isValid: false,
          message: `Invalid Hetzner location: ${location}. Available locations: ${locations.join(', ')}`
        };
      }

      if (verbose && location) {
        warnings.push(`Using location: ${location}`);
      }

      const result: ProviderValidationResult = {
        isValid: true,
        message: 'Hetzner Cloud configuration is valid'
      };
      if (warnings.length > 0) {
        result.warnings = warnings;
      }
      return result;
    } catch (error) {
      if (error instanceof HetznerTokenError) {
        return { isValid: false, message: error.message };
      }
      return {
        isValid: false,
        message: 'Hetzner Cloud validation failed',
        details: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async promptForLocation(locations: string[], config: ValidationConfig): Promise<string | null> {
    try {
      console.log('\nHetzner Cloud Location Selection Required');
      console.log('No location has been configured. Please select a location:');

      const { selectedLocation } = await inquirer.prompt([
        {
          type: 'list',
          name: 'selectedLocation',
          message: 'Select a Hetzner location:',
          choices: [
            ...locations.map((loc) => ({ name: loc, value: loc })),
            new inquirer.Separator(),
            { name: 'Exit without selecting', value: null }
          ],
          pageSize: 15
        }
      ]);

      return selectedLocation;
    } catch (error) {
      logger.error('Failed to prompt for Hetzner location', {
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }

  private async writeLocationToEnvFile(location: string, _config: ValidationConfig): Promise<void> {
    try {
      const { getInfrastructureWorkspaceRoot } = await import('./paths');
      const projectRoot = getInfrastructureWorkspaceRoot();
      const envFilePath = join(projectRoot, '.env.hetzner');

      writeEnvFile(envFilePath, { 'TF_VAR_hetzner_location': location }, true);
      console.log(`Hetzner location "${location}" has been saved to ${envFilePath}`);
    } catch (error) {
      logger.error('Failed to write Hetzner location to .env file', {
        location,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  private async getLocations(refreshCache = false): Promise<string[] | null> {
    const cacheFile = 'hetzner_locations.json';

    if (!refreshCache) {
      const cached = this.validator['getCachedData'](cacheFile);
      if (cached?.length) return cached;
    }

    let data: { locations?: { name: string }[]; error?: { code?: string } };
    try {
      const token = getHetznerToken();
      const output = execSync(
        `curl -s -H "Authorization: Bearer ${token}" https://api.hetzner.cloud/v1/locations`,
        { stdio: 'pipe' }
      );
      data = JSON.parse(output.toString());
    } catch {
      return null;
    }

    if (data.error?.code === 'unauthorized') {
      throw new HetznerTokenError('Hetzner rejected the API token. Check hcloud_token in .env.hetzner.');
    }
    // Any other error response: the list is unknown, so don't cache it.
    if (!data.locations?.length) return null;

    const locations = data.locations.map((l) => l.name);
    this.validator['saveToCache'](cacheFile, locations);
    return locations;
  }
} 