import fs from 'fs-extra';
import path from 'path';
import { findInfrastructureConfig } from './config-loader';

/**
 * Domain ownership between environments of one project.
 *
 * A deploy must not claim a domain that another deployed environment serves: Terraform would add
 * a second A record (round-robin between the two servers), and the DNS conflict prompt could then
 * repoint or delete the other environment's record.
 */

const DNS_RECORD_TYPES = new Set(['cloudflare_dns_record', 'cloudflare_record']);

export interface StateDnsRecord {
  id: string;
  name: string;
  content?: string | undefined;
}

/** DNS records an environment manages, from `.boundary/<env>/<provider>/terraform.tfstate`. */
export interface EnvironmentStateRecords {
  environment: string;
  provider: string;
  /** Managed resources in the state; 0 after `terraform destroy`. */
  managedResources: number;
  records: StateDnsRecord[];
}

/** Where a sibling environment's domain claim came from (shown in the refusal). */
export interface SiblingDomainClaim {
  environment: string;
  domain: string;
  source: string;
}

export interface DeployedEnvironment {
  environment: string;
  /** Domains recorded at deploy time, when known. */
  domains?: string[] | undefined;
}

export function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, '');
}

/** DNS records and managed resource count of a Terraform state file (empty when missing or unreadable). */
export async function readStateDnsRecords(
  statePath: string
): Promise<{ managedResources: number; records: StateDnsRecord[] }> {
  let state: { resources?: Array<Record<string, any>> };
  try {
    state = await fs.readJson(statePath);
  } catch {
    return { managedResources: 0, records: [] };
  }

  let managedResources = 0;
  const records: StateDnsRecord[] = [];
  for (const resource of state.resources ?? []) {
    if (resource['mode'] !== 'managed') {
      continue;
    }
    managedResources += 1;
    if (!DNS_RECORD_TYPES.has(resource['type'])) {
      continue;
    }
    for (const instance of resource['instances'] ?? []) {
      const attrs = instance?.attributes ?? {};
      if (typeof attrs.id === 'string' && typeof attrs.name === 'string') {
        records.push({
          id: attrs.id,
          name: attrs.name,
          content: typeof attrs.content === 'string' ? attrs.content : attrs.value,
        });
      }
    }
  }
  return { managedResources, records };
}

/** Read DNS records from every `.boundary/<env>/<provider>/terraform.tfstate`. */
export async function collectStateDnsRecords(boundaryDir: string): Promise<EnvironmentStateRecords[]> {
  const out: EnvironmentStateRecords[] = [];
  if (!(await fs.pathExists(boundaryDir))) {
    return out;
  }

  for (const environment of await fs.readdir(boundaryDir)) {
    const envPath = path.join(boundaryDir, environment);
    if (!(await fs.stat(envPath)).isDirectory()) {
      continue;
    }
    for (const provider of await fs.readdir(envPath)) {
      const statePath = path.join(envPath, provider, 'terraform.tfstate');
      if (await fs.pathExists(statePath)) {
        out.push({ environment, provider, ...(await readStateDnsRecords(statePath)) });
      }
    }
  }
  return out;
}

/**
 * Domains claimed by environments other than `environment`.
 *
 * An environment counts as deployed when it has a non-empty Terraform state under `.boundary/` or a
 * `deployed` row in the database. Its claims are the DNS records in its state, the domains
 * recorded at deploy time, and the domains its current config resolves to.
 */
export async function collectSiblingDomainClaims(params: {
  workspaceRoot: string;
  environment: string;
  stateRecords: EnvironmentStateRecords[];
  deployedEnvironments: DeployedEnvironment[];
  onConfigError?: (environment: string, error: unknown) => void;
}): Promise<SiblingDomainClaim[]> {
  const { workspaceRoot, environment, stateRecords, deployedEnvironments } = params;
  const claims: SiblingDomainClaim[] = [];
  const deployed = new Set<string>();

  for (const state of stateRecords) {
    if (state.environment === environment || state.managedResources === 0) {
      continue;
    }
    deployed.add(state.environment);
    for (const record of state.records) {
      claims.push({
        environment: state.environment,
        domain: normalizeDomain(record.name),
        source: `.boundary/${state.environment}/${state.provider}/terraform.tfstate`,
      });
    }
  }

  for (const row of deployedEnvironments) {
    if (row.environment === environment) {
      continue;
    }
    deployed.add(row.environment);
    for (const domain of row.domains ?? []) {
      claims.push({ environment: row.environment, domain: normalizeDomain(domain), source: 'deployment record' });
    }
  }

  for (const sibling of deployed) {
    try {
      const { filePath, config, overridePath } = await findInfrastructureConfig({
        projectRoot: workspaceRoot,
        environment: sibling,
      });
      const domains: unknown = config?.infrastructure?.networking?.domains;
      const base = path.basename(filePath);
      const source = overridePath
        ? `${base} + ${path.basename(overridePath)}`
        : `${base} (no ${sibling} override)`;
      for (const domain of Array.isArray(domains) ? domains : []) {
        if (typeof domain === 'string' && domain.trim()) {
          claims.push({ environment: sibling, domain: normalizeDomain(domain), source });
        }
      }
    } catch (error) {
      params.onConfigError?.(sibling, error);
    }
  }

  return claims;
}

/** Claims whose domain is also in `domains`, de-duplicated by environment + domain + source. */
export function findDomainOverlaps(domains: string[], claims: SiblingDomainClaim[]): SiblingDomainClaim[] {
  const wanted = new Set(domains.map(normalizeDomain));
  const seen = new Set<string>();
  const overlaps: SiblingDomainClaim[] = [];
  for (const claim of claims) {
    const key = `${claim.environment}\0${claim.domain}\0${claim.source}`;
    if (wanted.has(claim.domain) && !seen.has(key)) {
      seen.add(key);
      overlaps.push(claim);
    }
  }
  return overlaps;
}

export interface LiveDnsRecord {
  id: string;
  domain: string;
  value: string;
}

export interface ForeignDnsRecord extends LiveDnsRecord {
  /** Environment whose Terraform state manages the record; undefined when no local state does. */
  ownerEnvironment?: string | undefined;
}

/**
 * Live records for this environment's domains that its own Terraform state does not manage.
 * Those belong to another environment (possibly deployed from another machine) or were created
 * outside boundary.
 */
export function findForeignRecords(
  liveRecords: LiveDnsRecord[],
  environment: string,
  stateRecords: EnvironmentStateRecords[]
): ForeignDnsRecord[] {
  const owners = new Map<string, string>();
  for (const state of stateRecords) {
    for (const record of state.records) {
      owners.set(record.id, state.environment);
    }
  }

  return liveRecords
    .filter((record) => owners.get(record.id) !== environment)
    .map((record) => ({ ...record, ownerEnvironment: owners.get(record.id) }));
}
