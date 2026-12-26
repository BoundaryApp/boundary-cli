import { describe, it, expect, vi } from 'vitest';
import {
  applyDnsChanges,
  describeChange,
  detectConflicts,
  findProtectedChanges,
  planConflictResolution,
  planIpUpdate,
  type DnsChangeTarget,
} from '../src/services/dns-changes';
import type { DNSRecord } from '../src/types';

function rec(id: string, domain: string, value: string, recordType: DNSRecord['recordType'] = 'A'): DNSRecord {
  return {
    id,
    deploymentId: '',
    domain,
    recordType,
    value,
    ttl: 300,
    provider: 'cloudflare',
    providerRecordId: id,
    status: 'active',
  };
}

const prod = rec('prod', 'api.example.com', '1.1.1.1');
const stage = rec('stage', 'api.example.com', '2.2.2.2');
const www = rec('www', 'www.example.com', '1.1.1.1');

describe('detectConflicts', () => {
  it('flags domains with more than one A record only', () => {
    const conflicts = detectConflicts([prod, stage, www, rec('txt', 'www.example.com', 'v=spf1', 'TXT')]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ domain: 'api.example.com', recordType: 'A', conflictingRecords: [prod, stage] });
  });
});

describe('planConflictResolution', () => {
  const conflicts = detectConflicts([prod, stage]);

  it.each([
    ['remove_all', [{ action: 'delete', record: prod }, { action: 'delete', record: stage }]],
    [
      'replace_all',
      [
        { action: 'delete', record: prod },
        { action: 'delete', record: stage },
        { action: 'create', domain: 'api.example.com', value: '3.3.3.3' },
      ],
    ],
    ['keep_first', [{ action: 'delete', record: stage }]],
    [
      'update_all',
      [
        { action: 'update', record: prod, value: '3.3.3.3' },
        { action: 'update', record: stage, value: '3.3.3.3' },
      ],
    ],
  ] as const)('%s targets specific records', (strategy, expected) => {
    expect(planConflictResolution(conflicts, strategy, '3.3.3.3')).toEqual(expected);
  });

  it('update_all skips records already at the target IP', () => {
    expect(planConflictResolution(conflicts, 'update_all', '1.1.1.1')).toEqual([
      { action: 'update', record: stage, value: '1.1.1.1' },
    ]);
  });
});

describe('planIpUpdate', () => {
  it('updates the existing record, creates missing ones, and skips no-ops', () => {
    expect(planIpUpdate(['api.example.com', 'new.example.com', 'www.example.com'], [prod, www], '1.1.1.1')).toEqual([
      { action: 'create', domain: 'new.example.com', value: '1.1.1.1' },
    ]);
    expect(planIpUpdate(['api.example.com'], [prod], '9.9.9.9')).toEqual([
      { action: 'update', record: prod, value: '9.9.9.9' },
    ]);
  });
});

describe('findProtectedChanges', () => {
  const owners = new Map([['prod', 'production'], ['stage', 'staging']]);
  const changes = planConflictResolution(detectConflicts([prod, stage]), 'replace_all', '3.3.3.3');

  it('protects records owned by other environments, never creates', () => {
    expect(findProtectedChanges(changes, owners).map((p) => p.owner)).toEqual(['production', 'staging']);
    expect(findProtectedChanges(changes, owners, 'staging').map((p) => p.owner)).toEqual(['production']);
    expect(findProtectedChanges(changes, new Map())).toEqual([]);
  });

  it('labels owners in descriptions', () => {
    expect(changes.map((c) => describeChange(c, owners))).toEqual([
      "delete  api.example.com A 1.1.1.1 (managed by 'production')",
      "delete  api.example.com A 2.2.2.2 (managed by 'staging')",
      'create  api.example.com A 3.3.3.3',
    ]);
  });
});

describe('applyDnsChanges', () => {
  function target(withIds: boolean): DnsChangeTarget & Record<string, ReturnType<typeof vi.fn>> {
    const t: Record<string, ReturnType<typeof vi.fn>> = {
      createRecord: vi.fn(async () => undefined),
      updateRecord: vi.fn(async () => undefined),
      deleteRecord: vi.fn(async () => undefined),
    };
    if (withIds) {
      t['updateRecordById'] = vi.fn(async () => undefined);
      t['deleteRecordById'] = vi.fn(async () => undefined);
    }
    return t as any;
  }

  const changes = [
    { action: 'delete' as const, record: stage },
    { action: 'update' as const, record: prod, value: '3.3.3.3' },
    { action: 'create' as const, domain: 'new.example.com', value: '3.3.3.3' },
  ];

  it('uses record IDs when the provider supports them', async () => {
    const t = target(true);
    await applyDnsChanges(t, changes);
    expect(t['deleteRecordById']).toHaveBeenCalledWith('stage');
    expect(t['updateRecordById']).toHaveBeenCalledWith('prod', 'api.example.com', 'A', '3.3.3.3', 300);
    expect(t['createRecord']).toHaveBeenCalledWith('new.example.com', 'A', '3.3.3.3', 300);
    expect(t['deleteRecord']).not.toHaveBeenCalled();
    expect(t['updateRecord']).not.toHaveBeenCalled();
  });

  it('falls back to name/value methods otherwise', async () => {
    const t = target(false);
    await applyDnsChanges(t, changes);
    expect(t['deleteRecord']).toHaveBeenCalledWith('api.example.com', 'A', '2.2.2.2');
    expect(t['updateRecord']).toHaveBeenCalledWith('api.example.com', 'A', '3.3.3.3', 300);
  });
});
