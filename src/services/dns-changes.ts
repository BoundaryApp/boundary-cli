import { generateId } from '../utils/id';
import type { ConflictResolutionStrategy, DNSConflict, DNSRecord } from '../types';

/**
 * One planned DNS mutation. Every DNS write (deploy's conflict resolution and the `dns`
 * commands) is planned as a list of these first, so ownership checks and confirmation see
 * exactly which records will change.
 */
export type DnsChange =
  | { action: 'delete'; record: DNSRecord }
  | { action: 'update'; record: DNSRecord; value: string }
  | { action: 'create'; domain: string; value: string };

export const CONFLICT_STRATEGIES: ConflictResolutionStrategy[] = [
  'remove_all',
  'replace_all',
  'keep_first',
  'update_all',
];

export function isConflictStrategy(value: unknown): value is ConflictResolutionStrategy {
  return typeof value === 'string' && (CONFLICT_STRATEGIES as string[]).includes(value);
}

/** Domains with more than one A record. */
export function detectConflicts(records: DNSRecord[]): DNSConflict[] {
  const groups = new Map<string, DNSRecord[]>();
  for (const record of records) {
    if (record.recordType !== 'A') {
      continue;
    }
    const group = groups.get(record.domain) ?? [];
    group.push(record);
    groups.set(record.domain, group);
  }

  const conflicts: DNSConflict[] = [];
  for (const [domain, group] of groups) {
    if (group.length > 1) {
      conflicts.push({
        id: generateId(),
        domain,
        recordType: 'A',
        conflictingRecords: group,
        createdAt: new Date(),
      });
    }
  }
  return conflicts;
}

export function planConflictResolution(
  conflicts: DNSConflict[],
  strategy: ConflictResolutionStrategy,
  ip: string
): DnsChange[] {
  const changes: DnsChange[] = [];
  for (const conflict of conflicts) {
    const records = conflict.conflictingRecords as DNSRecord[];
    switch (strategy) {
      case 'remove_all':
        changes.push(...records.map((record) => ({ action: 'delete' as const, record })));
        break;
      case 'replace_all':
        changes.push(...records.map((record) => ({ action: 'delete' as const, record })));
        changes.push({ action: 'create', domain: conflict.domain, value: ip });
        break;
      case 'keep_first':
        changes.push(...records.slice(1).map((record) => ({ action: 'delete' as const, record })));
        break;
      case 'update_all':
        changes.push(
          ...records
            .filter((record) => record.value !== ip)
            .map((record) => ({ action: 'update' as const, record, value: ip }))
        );
        break;
    }
  }
  return changes;
}

/**
 * Point each domain at `ip`: update its first A record, or create one when it has none.
 * Other A records for the domain are left alone (resolve them as conflicts).
 */
export function planIpUpdate(domains: string[], records: DNSRecord[], ip: string): DnsChange[] {
  const changes: DnsChange[] = [];
  for (const domain of domains) {
    const existing = records.find((r) => r.domain === domain && r.recordType === 'A');
    if (!existing) {
      changes.push({ action: 'create', domain, value: ip });
    } else if (existing.value !== ip) {
      changes.push({ action: 'update', record: existing, value: ip });
    }
  }
  return changes;
}

/** Changes that would modify or delete a record owned by another environment's Terraform state. */
export function findProtectedChanges(
  changes: DnsChange[],
  owners: Map<string, string>,
  environment?: string
): Array<{ change: DnsChange; owner: string }> {
  const out: Array<{ change: DnsChange; owner: string }> = [];
  for (const change of changes) {
    if (change.action === 'create') {
      continue;
    }
    const owner = owners.get(change.record.id);
    if (owner !== undefined && owner !== environment) {
      out.push({ change, owner });
    }
  }
  return out;
}

export function describeChange(change: DnsChange, owners?: Map<string, string>): string {
  if (change.action === 'create') {
    return `create  ${change.domain} A ${change.value}`;
  }
  const owner = owners?.get(change.record.id);
  const suffix = owner ? ` (managed by '${owner}')` : '';
  if (change.action === 'delete') {
    return `delete  ${change.record.domain} A ${change.record.value}${suffix}`;
  }
  return `update  ${change.record.domain} A ${change.record.value} → ${change.value}${suffix}`;
}

/** Provider surface used to apply changes. ID-based methods are used when available. */
export interface DnsChangeTarget {
  createRecord(domain: string, type: string, value: string, ttl?: number): Promise<void>;
  updateRecord(domain: string, type: string, value: string, ttl?: number): Promise<void>;
  deleteRecord(domain: string, type: string, value: string): Promise<void>;
  updateRecordById?(id: string, domain: string, type: string, value: string, ttl?: number): Promise<void>;
  deleteRecordById?(id: string): Promise<void>;
}

/** Apply changes in order; stops at the first failure. */
export async function applyDnsChanges(
  provider: DnsChangeTarget,
  changes: DnsChange[],
  onApplied?: (change: DnsChange) => void
): Promise<void> {
  for (const change of changes) {
    if (change.action === 'create') {
      await provider.createRecord(change.domain, 'A', change.value, 300);
    } else if (change.action === 'delete') {
      const { record } = change;
      if (provider.deleteRecordById && record.providerRecordId) {
        await provider.deleteRecordById(record.providerRecordId);
      } else {
        await provider.deleteRecord(record.domain, record.recordType, record.value);
      }
    } else {
      const { record } = change;
      if (provider.updateRecordById && record.providerRecordId) {
        await provider.updateRecordById(record.providerRecordId, record.domain, record.recordType, change.value, record.ttl);
      } else {
        await provider.updateRecord(record.domain, record.recordType, change.value, record.ttl);
      }
    }
    onApplied?.(change);
  }
}
