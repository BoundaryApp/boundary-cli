import { describe, it, expect } from 'vitest';
import { planPickedDestroy, destroyPlanDocument } from '../src/commands/destroy-pick';
import { instanceLine } from '../src/commands/archive-host';
import { backupNote, type InstanceDetails } from '../src/providers/instances';
import type { AddressRecord } from '../src/providers/cloudflare-records';

const instance = (over: Partial<InstanceDetails> = {}): InstanceDetails => ({
  provider: 'vultr',
  id: 'v1',
  label: 'Snapshot_Builder.2',
  region: 'ewr',
  plan: 'vc2-1c-1gb',
  createdAt: '2024-01-01T00:00:00Z',
  addresses: ['192.0.2.10'],
  volumes: [{ id: 'vol-1', name: 'data', bytes: 40 * 1024 ** 3 }],
  reservedIps: ['192.0.2.50'],
  backups: true,
  ...over,
});

const record: AddressRecord = { zoneId: 'z1', zoneName: 'example.com', id: 'r1', type: 'A', name: 'www.example.com', content: '192.0.2.10', proxied: false };

const plan = (over: Partial<Parameters<typeof planPickedDestroy>[0]> = {}) =>
  planPickedDestroy({ instance: instance(), dns: [record], skipSnapshot: false, destroyVolumes: false, archivedAs: null, today: '2026-12-07', ...over });

describe('planPickedDestroy', () => {
  it('deletes the records, the instance and, with --destroy-volumes, its volumes', () => {
    const p = plan({ destroyVolumes: true });
    expect(p.destroy).toEqual(['Cloudflare A www.example.com -> 192.0.2.10 (zone example.com)', `instance ${instanceLine(instance())}`, 'volume data (vol-1)']);
    expect(p.details.deleteVolumes).toEqual(['vol-1']);
    expect(p.details.dnsRecords).toEqual([record]);
  });

  it('lists volumes, reserved IPs, the snapshot and backups as still billing', () => {
    const p = plan();
    expect(p.stillBilling).toEqual([
      'volume data (vol-1, 40 GB)',
      'reserved IP 192.0.2.50',
      'the snapshot boundary-destroy-snapshot-builder-2-2026-12-07, until `boundary-cli destroy vultr --cleanup`',
      backupNote('vultr'),
    ]);
    expect(p.details.deleteVolumes).toEqual([]);
  });

  it('names the snapshot boundary-destroy-<env>-<date>', () => {
    const p = plan();
    expect(p.environment).toBe('snapshot-builder-2');
    expect(p.details.snapshotName).toBe('boundary-destroy-snapshot-builder-2-2026-12-07');
    expect(p.details.phases).toEqual(['snapshot', 'destroy']);
  });

  it('falls back to instance-<id> when the label has no usable characters', () => {
    expect(plan({ instance: instance({ label: '___', id: 'abcdef1234567' }) }).environment).toBe('instance-abcdef12');
  });

  it("with --skip-snapshot takes none and warns the delete can't be undone", () => {
    const p = plan({ skipSnapshot: true });
    expect(p.details.snapshotName).toBeNull();
    expect(p.details.phases).toEqual(['destroy']);
    const w = p.warnings.find((x) => x.includes("can't be undone"));
    expect(w).toBeDefined();
    expect(w).toContain(backupNote('vultr'));
    expect(p.stillBilling.some((l) => l.includes('snapshot'))).toBe(false);
  });

  it('warns when the Cloudflare lookup failed and names what was not checked', () => {
    const p = plan({ dns: { error: 'HTTP 403' } });
    expect(p.details.dnsRecords).toEqual([]);
    expect(p.warnings).toContain("Couldn't list Cloudflare records (HTTP 403), so DNS records pointing at 192.0.2.10 weren't checked.");
  });

  it('warns when no Cloudflare token is set', () => {
    expect(plan({ dns: null }).warnings).toContain(
      'TF_VAR_cloudflare_api_token is not set, so no DNS records were looked up; records at other DNS providers are never checked.'
    );
  });

  it('says only Cloudflare was checked after a lookup', () => {
    expect(plan().warnings).toContain('Only Cloudflare was checked for DNS records pointing at the instance.');
  });

  it('looks up no DNS for an instance with no address', () => {
    const p = plan({ instance: instance({ addresses: [] }), dns: [] });
    expect(p.warnings).toContain('Snapshot_Builder.2 has no public address, so no DNS records were looked up.');
  });

  it('keeps the archive id it was archived as', () => {
    expect(plan({ archivedAs: 'arch-9' }).details.archivedAs).toBe('arch-9');
  });
});

describe('destroyPlanDocument', () => {
  it("carries the plan's fields", () => {
    const doc = destroyPlanDocument('proj', plan()) as Record<string, unknown>;
    expect(doc).toMatchObject({
      schemaVersion: 1,
      command: 'destroy',
      project: 'proj',
      provider: 'vultr',
      environment: 'snapshot-builder-2',
      snapshot: 'boundary-destroy-snapshot-builder-2-2026-12-07',
      dnsRecords: [{ zone: 'example.com', type: 'A', name: 'www.example.com', content: '192.0.2.10', proxied: false }],
      refusals: [],
    });
    expect(Object.keys(doc)).toEqual(
      expect.arrayContaining(['instance', 'destroy', 'stillBilling', 'warnings', 'archivedAs'])
    );
    expect(doc['instance']).toMatchObject({ id: 'v1', label: 'Snapshot_Builder.2', volumes: [{ id: 'vol-1' }], reservedIps: ['192.0.2.50'] });
  });
});
