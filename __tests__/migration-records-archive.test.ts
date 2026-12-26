import { describe, it, expect } from 'vitest';
import { archivedFrom, archivedMessage, hostArchivedFrom, hostArchivedMessage, listArchiveRecords, ACTIVE_MIGRATION_STATUSES, type MigrationRecord } from '../src/db/migration-records';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { migrations } from '../src/db/schema';

let n = 0;
const rec = (kind: MigrationRecord['kind'], status: MigrationRecord['status'], archiveId = 'a1'): MigrationRecord => ({
  id: `r${++n}`,
  project: 'p',
  environment: 'prod',
  provider: 'hetzner',
  kind,
  status,
  completedPhases: [],
  configSha256: 'x',
  snapshotIds: [],
  details: { archiveId },
});

/** archivedFrom takes records newest first, as listMigrations returns them. */
describe('archivedFrom', () => {
  it('is null with no records', () => {
    expect(archivedFrom([])).toBeNull();
  });

  it('returns the archive after a completed archive', () => {
    const a = rec('archive', 'completed', 'arch-1');
    expect(archivedFrom([a])).toEqual({ archiveId: 'arch-1', recordId: a.id });
  });

  it('is null after a later completed restore', () => {
    expect(archivedFrom([rec('restore', 'completed'), rec('archive', 'completed')])).toBeNull();
  });

  it('stays archived while a later restore has not completed', () => {
    const a = rec('archive', 'completed', 'arch-2');
    expect(archivedFrom([rec('restore', 'failed'), a])).toEqual({ archiveId: 'arch-2', recordId: a.id });
  });

  it('ignores a failed archive', () => {
    expect(archivedFrom([rec('archive', 'failed')])).toBeNull();
  });

  it('ignores resize and add-volume records', () => {
    expect(archivedFrom([rec('resize', 'completed'), rec('archive', 'completed', 'arch-3')])?.archiveId).toBe('arch-3');
  });
});

describe('archivedMessage', () => {
  it('names the archive and the restore command', () => {
    expect(archivedMessage({ project: 'p', environment: 'prod', provider: 'hetzner' }, 'arch-1')).toBe(
      'prod on hetzner is archived (arch-1). Run `boundary-cli restore prod hetzner` first.'
    );
  });
});

describe('interrupted runs', () => {
  it('count as active, so deploy, update and migrate refuse to run', () => {
    expect(ACTIVE_MIGRATION_STATUSES.has('interrupted')).toBe(true);
  });

  it('leave the environment archived when a restore was interrupted', () => {
    const a = rec('archive', 'completed', 'arch-4');
    expect(archivedFrom([rec('restore', 'interrupted'), a])).toEqual({ archiveId: 'arch-4', recordId: a.id });
  });
});

describe('listArchiveRecords', () => {
  it('returns archive and restore records from that database, newest first, with their times', async () => {
    const h = openWorkspaceDatabase(':memory:');
    try {
      const row = (id: string, kind: string, at: number) => ({
        id, projectId: 'p', environmentId: 'prod', provider: 'hetzner', kind, status: 'completed',
        completedPhases: [], configSha256: 'x', snapshotIds: [], details: {},
        startedAt: new Date(at * 1000), updatedAt: new Date(at * 1000 + 5000),
      });
      await h.db.insert(migrations).values([row('m1', 'resize', 100), row('m2', 'archive', 200), row('m3', 'restore', 300)]);
      const records = await listArchiveRecords(h.db);
      expect(records.map((r) => r.id)).toEqual(['m3', 'm2']);
      expect(records[0]!.startedAt).toEqual(new Date(300_000));
      expect(records[0]!.updatedAt).toEqual(new Date(305_000));
    } finally {
      h.close();
    }
  });
});

describe('hostArchivedFrom', () => {
  const host = (status: MigrationRecord['status'], provider = 'none') => ({ ...rec('archive', status, 'h1'), provider, details: { archiveId: 'h1', origin: 'host' } });

  it('finds a host archive under any provider key', () => {
    const a = host('completed');
    expect(hostArchivedFrom([a])).toEqual({ archiveId: 'h1', recordId: a.id, provider: 'none' });
  });

  it('ignores an environment archive', () => {
    expect(hostArchivedFrom([rec('archive', 'completed')])).toBeNull();
  });

  it('ends with a completed restore on another provider', () => {
    expect(hostArchivedFrom([{ ...rec('restore', 'completed'), provider: 'hetzner' }, host('completed', 'vultr')])).toBeNull();
  });

  it('names the restore command in the deploy refusal', () => {
    expect(hostArchivedMessage('api', 'h1')).toMatch(/boundary-cli restore api <provider> --archive h1/);
  });
});

import { hostArchivedInstancesFrom } from '../src/db/migration-records';

describe('hostArchivedInstancesFrom', () => {
  const host = (env: string, kind: MigrationRecord['kind'], status: MigrationRecord['status'], instanceId: string | null, archiveId: string): MigrationRecord => ({
    ...rec(kind, status, archiveId),
    environment: env,
    details: { archiveId, origin: 'host', instance: instanceId ? { id: instanceId } : null },
  });
  it('maps each archived instance to its archive, newest record first per environment', () => {
    const m = hostArchivedInstancesFrom([
      host('a', 'archive', 'completed', 'v2', 'arch-2'),
      host('b', 'archive', 'running', 'v3', 'arch-3'),
      host('c', 'restore', 'completed', null, 'arch-4'),
      host('c', 'archive', 'completed', 'v4', 'arch-4'),
      host('d', 'archive', 'cleaned_up', 'v5', 'arch-5'),
    ]);
    expect([...m.entries()]).toEqual([['v2', 'arch-2']]);
  });
});

import { environmentRuns } from '../src/db/migration-records';

describe('environmentRuns', () => {
  it('leaves out destroy <provider> runs, which belong to an instance outside the environment', () => {
    const d = rec('destroy', 'failed');
    const a = rec('archive', 'failed');
    expect(environmentRuns([d, a])).toEqual([a]);
  });
});
