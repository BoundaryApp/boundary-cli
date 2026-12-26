import { sqliteTable, text, integer, real, blob, uniqueIndex, index, primaryKey } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// Projects table
export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Environments table
export const environments = sqliteTable('environments', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(), // User-defined environment name
  config: text('config', { mode: 'json' }), // JSON configuration
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Deployments table
export const deployments = sqliteTable('deployments', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  environmentId: text('environment_id').references(() => environments.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(), // aws, gcp, azure, oci, scaleway, vultr
  status: text('status').notNull(), // pending, deploying, deployed, failed, destroyed
  ipAddress: text('ip_address'),
  instanceId: text('instance_id'),
  region: text('region'),
  deploymentConfig: text('deployment_config', { mode: 'json' }), // Full deployment configuration
  terraformState: text('terraform_state', { mode: 'json' }), // Terraform state data
  startedAt: integer('started_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  completedAt: integer('completed_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// DNS Records table
export const dnsRecords = sqliteTable('dns_records', {
  id: text('id').primaryKey(),
  deploymentId: text('deployment_id').references(() => deployments.id, { onDelete: 'cascade' }),
  domain: text('domain').notNull(),
  recordType: text('record_type').notNull(), // A, AAAA, CNAME, MX, TXT
  value: text('value').notNull(),
  ttl: integer('ttl').default(300),
  provider: text('provider').notNull(), // cloudflare, route53, etc.
  providerRecordId: text('provider_record_id'), // ID from the provider
  status: text('status').notNull(), // active, pending, error
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// DNS Conflicts table
export const dnsConflicts = sqliteTable('dns_conflicts', {
  id: text('id').primaryKey(),
  domain: text('domain').notNull(),
  recordType: text('record_type').notNull(),
  conflictingRecords: text('conflicting_records', { mode: 'json' }), // Array of conflicting records
  resolutionStrategy: text('resolution_strategy'), // remove_all, replace_all, keep_first, update_all
  resolvedAt: integer('resolved_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Credentials table
export const credentials = sqliteTable('credentials', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  environment: text('environment').notNull(), // User-defined environment name
  credentialType: text('credential_type').notNull(), // api_token, access_key, service_account
  encryptedData: blob('encrypted_data').notNull(), // Encrypted credential data
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Monitoring Logs table
export const monitoringLogs = sqliteTable('monitoring_logs', {
  id: text('id').primaryKey(),
  deploymentId: text('deployment_id').references(() => deployments.id, { onDelete: 'cascade' }),
  checkType: text('check_type').notNull(), // ssh, http, dns, terraform
  status: text('status').notNull(), // success, failure, timeout
  responseTime: integer('response_time'), // milliseconds
  details: text('details', { mode: 'json' }), // Additional details
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Cache table for API responses
export const cache = sqliteTable('cache', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Audit Log table
export const auditLogs = sqliteTable('audit_logs', {
  id: text('id').primaryKey(),
  action: text('action').notNull(), // deploy, destroy, dns_update, etc.
  resourceType: text('resource_type').notNull(), // deployment, dns_record, project, etc.
  resourceId: text('resource_id'),
  userId: text('user_id'),
  details: text('details', { mode: 'json' }),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
});

// Reserved IPs table
export const reservedIPs = sqliteTable('reserved_ips', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(), // e.g., vultr, aws, gcp, etc.
  region: text('region').notNull(),
  ip: text('ip').notNull(),
  label: text('label'),
  attachedTo: text('attached_to'), // instance/server id
  status: text('status').notNull(), // available, in_use, released, etc.
  project: text('project'),
  environment: text('environment'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`CURRENT_TIMESTAMP`),
  allocatedAt: integer('allocated_at', { mode: 'timestamp' }),
  releasedAt: integer('released_at', { mode: 'timestamp' }),
  manualRegistration: integer('manual_registration', { mode: 'boolean' }).default(false),
  metadata: text('metadata', { mode: 'json' }), // provider-specific or extra info
});

/** Terraform resource address → remote import id (for recovery / import-state). Paths use `.boundary/<env>/<provider>/`. */
export const terraformRemoteIds = sqliteTable(
  'terraform_remote_ids',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    environmentId: text('environment_id').notNull(),
    provider: text('provider').notNull(),
    terraformAddress: text('terraform_address').notNull(),
    remoteId: text('remote_id').notNull(),
    source: text('source').notNull(), // api | state | manual
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`)
  },
  (table) => ({
    uniqueDeploymentAddress: uniqueIndex('terraform_remote_ids_unique').on(
      table.projectId,
      table.environmentId,
      table.provider,
      table.terraformAddress
    )
  })
);
/** Infrastructure migrations run by `boundary-cli migrate`; one row per run, phases checkpointed. */
export const migrations = sqliteTable('migrations', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  environmentId: text('environment_id').notNull(),
  provider: text('provider').notNull(),
  kind: text('kind').notNull(), // resize | add-volume | archive | restore | destroy
  status: text('status').notNull(), // running | failed | interrupted | completed | rolled_back | cleaned_up
  completedPhases: text('completed_phases', { mode: 'json' }).notNull(), // string[]
  configSha256: text('config_sha256').notNull(),
  snapshotIds: text('snapshot_ids', { mode: 'json' }).notNull(), // string[]
  details: text('details', { mode: 'json' }).notNull(), // recipe-specific JSON
  startedAt: integer('started_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`)
});

/** One row per provider resource Boundary created; billable periods live in resource_ledger_segments. */
export const resourceLedger = sqliteTable(
  'resource_ledger',
  {
    id: text('id').primaryKey(),
    project: text('project').notNull(),
    environment: text('environment').notNull(),
    provider: text('provider').notNull(),
    account: text('account'),
    resourceType: text('resource_type').notNull(), // instance | volume | snapshot | reserved_ip | ssh_key
    remoteId: text('remote_id').notNull(),
    terraformAddress: text('terraform_address'),
    name: text('name'),
    region: text('region'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    destroyedAt: integer('destroyed_at', { mode: 'timestamp' }),
    source: text('source').notNull() // observed | backfilled
  },
  (table) => ({
    owner: index('resource_ledger_owner').on(table.project, table.environment, table.provider),
    identity: uniqueIndex('resource_ledger_identity').on(table.provider, table.resourceType, table.remoteId, table.createdAt)
  })
);

/** One row per billable configuration period of a ledger resource. */
export const resourceLedgerSegments = sqliteTable(
  'resource_ledger_segments',
  {
    id: text('id').primaryKey(),
    ledgerId: text('ledger_id')
      .notNull()
      .references(() => resourceLedger.id, { onDelete: 'cascade' }),
    startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
    endsAt: integer('ends_at', { mode: 'timestamp' }),
    priceKey: text('price_key'), // <provider>:<kind>:<plan>:<region>
    quantity: real('quantity').notNull() // 1 for servers, GB for volumes and snapshots
  },
  (table) => ({
    ledger: index('resource_ledger_segments_ledger').on(table.ledgerId)
  })
);

/** Marks that the cost backfill already ran for a project environment. */
export const costBackfills = sqliteTable(
  'cost_backfills',
  {
    project: text('project').notNull(),
    environment: text('environment').notNull(),
    ranAt: integer('ran_at', { mode: 'timestamp' }).notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.project, table.environment] })
  })
);

/** One row per deploy, update or restore run: the commit it shipped and how it ended. */
export const deployRecords = sqliteTable(
  'deploy_records',
  {
    id: text('id').primaryKey(),
    project: text('project').notNull(),
    environment: text('environment').notNull(),
    provider: text('provider').notNull(),
    command: text('command').notNull(), // deploy | update | restore
    sha: text('sha'),
    ref: text('ref'),
    shaSource: text('sha_source'), // github_deployment | ship_image | github_clone_branch
    onRemote: integer('on_remote', { mode: 'boolean' }),
    repo: text('repo'),
    startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    outcome: text('outcome').notNull() // running | success | failure | interrupted
  },
  (table) => ({
    env: index('deploy_records_env').on(table.project, table.environment, table.startedAt)
  })
);
