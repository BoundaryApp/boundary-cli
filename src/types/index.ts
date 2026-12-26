import { z } from 'zod';

// Provider types
export type Provider = 'aws' | 'gcp' | 'azure' | 'oci' | 'scaleway' | 'vultr' | 'digitalocean' | 'hetzner';
export type EnvironmentType = string; // Changed from union to string to support user-defined environments
export type DeploymentStatus = 'pending' | 'deploying' | 'deployed' | 'failed' | 'destroyed';
export type DNSRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS';
export type DNSProvider = 'cloudflare' | 'route53' | 'gcp_dns' | 'azure_dns' | 'scaleway_dns' | 'vultr_dns' | 'digitalocean_dns';

// Zod schemas for validation
export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  description: z.string().optional(),
});

export const EnvironmentSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().min(1), // Changed from enum to string to support user-defined environments
  config: z.record(z.string(), z.any()).optional(),
});

export const DeploymentSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  provider: z.enum(['aws', 'gcp', 'azure', 'oci', 'scaleway', 'vultr', 'digitalocean', 'hetzner']),
  status: z.enum(['pending', 'deploying', 'deployed', 'failed', 'destroyed']),
  ipAddress: z.string().optional(),
  instanceId: z.string().optional(),
  region: z.string().optional(),
  deploymentConfig: z.record(z.string(), z.any()).optional(),
  terraformState: z.record(z.string(), z.any()).optional(),
});

export const DNSRecordSchema = z.object({
  id: z.string(),
  deploymentId: z.string(),
  domain: z.string().min(1),
  recordType: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS']),
  value: z.string().min(1),
  ttl: z.number().int().min(60).max(86400).default(300),
  provider: z.enum(['cloudflare', 'route53', 'gcp_dns', 'azure_dns', 'scaleway_dns', 'vultr_dns', 'digitalocean_dns']),
  providerRecordId: z.string().optional(),
  status: z.enum(['active', 'pending', 'error']),
});

export const DNSConflictSchema = z.object({
  id: z.string(),
  domain: z.string().min(1),
  recordType: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS']),
  conflictingRecords: z.array(z.record(z.string(), z.any())),
  resolutionStrategy: z.enum(['remove_all', 'replace_all', 'keep_first', 'update_all']).optional(),
  resolvedAt: z.date().optional(),
  createdAt: z.date().optional(),
});

// Type exports
export type Project = z.infer<typeof ProjectSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type Deployment = z.infer<typeof DeploymentSchema>;
export type DNSRecord = z.infer<typeof DNSRecordSchema>;
export type DNSConflict = z.infer<typeof DNSConflictSchema>;

// CLI Configuration
export interface CLIConfig {
  debug: boolean;
  verbose: boolean;
  workspaceRoot: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  outputFormat: 'table' | 'json' | 'yaml';
  colorOutput: boolean;
}

// DNS Provider Configuration
export interface DNSProviderConfig {
  provider: DNSProvider;
  apiToken?: string;
  zoneId?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
}

// Deployment Configuration
export interface DeploymentConfig {
  project: string;
  environment: Environment;
  provider: Provider;
  region?: string;
  instanceType?: string;
  sshKeyPath?: string;
  userDataScript?: string;
  tags?: Record<string, string>;
}

// Monitoring Configuration
export interface MonitoringConfig {
  deploymentId: string;
  checkInterval: number; // seconds
  maxAttempts: number;
  timeout: number; // seconds
  checks: {
    ssh?: boolean;
    http?: boolean;
    dns?: boolean;
    terraform?: boolean;
  };
}

// API Response types
export interface APIResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

// DNS API Response types
export interface CloudflareDNSRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  created_on: string;
  modified_on: string;
}

export interface Route53DNSRecord {
  Name: string;
  Type: string;
  TTL: number;
  ResourceRecords: Array<{ Value: string }>;
}

// Conflict Resolution Strategy
export type ConflictResolutionStrategy = 
  | 'remove_all' 
  | 'replace_all' 
  | 'keep_first' 
  | 'update_all';

// Audit Log Entry
export interface AuditLogEntry {
  id: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  userId?: string;
  details?: Record<string, any>;
  ipAddress?: string;
  userAgent?: string;
  createdAt: Date;
} 

// IP Management types
export interface ReservedIP {
  id: string;
  provider: string;
  region: string;
  ip: string;
  label?: string;
  attachedTo?: string; // instance/server id
  status: string; // available, in_use, released, etc.
  project?: string;
  environment?: string;
  createdAt: Date;
  allocatedAt?: Date; // allow undefined
  releasedAt?: Date;
  manualRegistration?: boolean;
  metadata?: Record<string, any>;
}

export interface IPAllocationOptions {
  provider: Provider;
  region: string;
  project?: string;
  environment?: string;
  label?: string;
}

export interface IPReleaseOptions {
  provider: Provider;
  ipId: string;
}

export interface IPCleanupOptions {
  provider: Provider;
  region: string;
  dryRun?: boolean;
  maxAgeDays?: number;
}

export interface IPManagementResult {
  success: boolean;
  data?: any;
  error?: string;
  message?: string;
}

// DNS Conflict for deployment checks (simplified version)
export interface DeploymentDNSConflict {
  domain: string;
  recordType: string;
  unique_ips: string[];
  record_count: number;
}

// DNS Check Result
export interface DNSCheckResult {
  conflict_count: number;
  conflicts: DeploymentDNSConflict[];
} 