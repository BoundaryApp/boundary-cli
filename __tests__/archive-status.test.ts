import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { environmentState, collectArchiveStatus, archiveSummary } from '../src/utils/archive-status';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { migrations } from '../src/db/schema';
import { LocalArchiveStore } from '../src/utils/archive-store';
import type { MigrationRecord } from '../src/db/migration-records';
import type { ArchiveManifest } from '../src/utils/archive-format';
import { renderArchivesTable } from '../src/commands/archives';
import { skipsLocalState } from '../src/utils/local-state-argv';

let n = 0;
const rec = (kind: MigrationRecord['kind'], status: MigrationRecord['status'], archiveId = 'a1'): MigrationRecord => ({
  id: `r${++n}`, project: 'p', environment: 'prod', provider: 'hetzner', kind, status,
  completedPhases: [], configSha256: 'x', snapshotIds: [], details: { archiveId },
});

describe('environmentState', () => {
  it('follows the latest archive or restore record', () => {
    expect(environmentState([])).toBe('active');
    expect(environmentState([rec('archive', 'completed')])).toBe('archived');
    expect(environmentState([rec('restore', 'completed'), rec('archive', 'completed')])).toBe('active');
    expect(environmentState([rec('restore', 'failed'), rec('archive', 'completed')])).toBe('failed');
    expect(environmentState([rec('archive', 'interrupted')])).toBe('interrupted');
    expect(environmentState([rec('archive', 'running')])).toBe('running');
    expect(environmentState([rec('archive', 'cleaned_up')])).toBe('active');
  });
});

describe('collectArchiveStatus', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-status-'));
  });
  afterEach(() => fs.removeSync(tmp));

  function workspace(name: string, project = name): string {
    const root = path.join(tmp, name);
    fs.ensureDirSync(root);
    fs.writeJsonSync(path.join(root, 'infra.json'), { project });
    return root;
  }

  async function writeRecords(root: string, rows: Array<Partial<typeof migrations.$inferInsert> & { id: string; kind: string; status: string }>) {
    fs.ensureDirSync(path.join(root, '.boundary'));
    const h = openWorkspaceDatabase(path.join(root, '.boundary', 'boundary.db'));
    try {
      for (const [i, r] of rows.entries()) {
        await h.db.insert(migrations).values({
          projectId: 'atlas', environmentId: 'production', provider: 'hetzner', completedPhases: [], configSha256: 'x',
          snapshotIds: [], details: {}, startedAt: new Date(Date.UTC(2026, 11, 1 + i)), updatedAt: new Date(Date.UTC(2026, 11, 1 + i, 1)),
          ...r,
        });
      }
    } finally {
      h.close();
    }
  }

  async function writeArchive(root: string, id: string, createdAt: string, entries: Array<{ bytes: number; files: number }>) {
    const store = new LocalArchiveStore(path.join(root, '.boundary', 'archives'));
    const manifest = {
      version: 1, id, createdAt, cliVersion: '0.0.1', project: 'atlas', environment: 'production', provider: 'hetzner',
      region: 'fsn1', size: 'cx22', image: 'ubuntu-24.04', osRelease: null, configSha256: 'x', userDataSha256: null,
      compression: 'zstd', imageDigests: {}, appCommit: null,
      entries: entries.map((e, index) => ({ index, source: `/srv/${index}`, role: 'data', kind: 'dir', serverPath: `/srv/${index}`, stream: `data/${index}.tar.zst`, ...e })),
    } as unknown as ArchiveManifest;
    await store.writeFile('atlas', 'production', id, 'manifest.json', JSON.stringify(manifest));
  }

  it('reports an archived environment with its archives, snapshots and last run', async () => {
    const root = workspace('atlas');
    await writeRecords(root, [
      { id: 'run-1', kind: 'archive', status: 'completed', completedPhases: ['snapshot', 'stop', 'copy', 'verify-archive', 'destroy', 'record'],
        snapshotIds: ['snap-9'], details: { archiveId: '2026-12-02-bbbb', logDir: '/logs/run-1' } },
    ]);
    await writeArchive(root, '2026-11-01-aaaa', '2026-11-01T10:00:00.000Z', [{ bytes: 100, files: 3 }]);
    await writeArchive(root, '2026-12-02-bbbb', '2026-12-02T10:00:00.000Z', [{ bytes: 1000, files: 10 }, { bytes: 24, files: 1 }]);

    const report = await collectArchiveStatus([{ root, project: 'atlas' }], { now: new Date('2026-12-04T10:00:00.000Z') });
    expect(report.gaps).toEqual([]);
    const env = report.workspaces[0]!.environments[0]!;
    expect(env).toMatchObject({
      environment: 'production', provider: 'hetzner', state: 'archived', currentArchiveId: '2026-12-02-bbbb',
      snapshotIds: ['snap-9'], store: { type: 'local', root: path.join(root, '.boundary', 'archives') },
    });
    expect(env.archives.map((a) => [a.id, a.bytes, a.files])).toEqual([['2026-12-02-bbbb', 1024, 11], ['2026-11-01-aaaa', 100, 3]]);
    expect(env.lastRun).toMatchObject({ id: 'run-1', kind: 'archive', status: 'completed', logDir: '/logs/run-1', error: null, endedAt: '2026-12-01T01:00:00.000Z' });

    const sample = JSON.parse(JSON.stringify(report).split(tmp).join('/Users/example/work')) as unknown;
    await expect(`${JSON.stringify(sample, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/archives.json');
  });

  it('reports a failed restore with its error, and keeps listing the archive', async () => {
    const root = workspace('atlas');
    await writeRecords(root, [
      { id: 'run-1', kind: 'archive', status: 'completed', details: { archiveId: 'a1' } },
      { id: 'run-2', kind: 'restore', status: 'failed', completedPhases: ['deploy'], details: { archiveId: 'a1', logDir: '/logs/run-2', error: 'cloud-init failed' } },
    ]);
    const report = await collectArchiveStatus([{ root, project: 'atlas' }]);
    const env = report.workspaces[0]!.environments[0]!;
    expect(env.state).toBe('failed');
    expect(env.currentArchiveId).toBe('a1');
    expect(env.lastRun).toMatchObject({ id: 'run-2', kind: 'restore', status: 'failed', error: 'cloud-init failed', completedPhases: ['deploy'] });
  });

  it('reports a workspace whose database cannot be read, and still lists the others', async () => {
    const bad = workspace('broken');
    fs.ensureDirSync(path.join(bad, '.boundary'));
    fs.writeFileSync(path.join(bad, '.boundary', 'boundary.db'), 'not a database');
    const good = workspace('atlas');
    await writeRecords(good, [{ id: 'run-1', kind: 'archive', status: 'completed', details: { archiveId: 'a1' } }]);

    const report = await collectArchiveStatus([{ root: bad, project: 'broken' }, { root: good, project: 'atlas' }]);
    expect(report.gaps).toEqual([expect.objectContaining({ kind: 'workspace_unreadable', workspace: bad })]);
    expect(report.workspaces.find((w) => w.workspace === good)!.environments[0]!.state).toBe('archived');
  });

  it('lists a workspace with no database from its store, and creates no database there', async () => {
    const root = workspace('atlas');
    await writeArchive(root, 'a1', '2026-11-01T10:00:00.000Z', [{ bytes: 5, files: 1 }]);
    fs.removeSync(path.join(root, '.boundary', 'boundary.db'));
    const report = await collectArchiveStatus([{ root, project: 'atlas' }]);
    expect(report.workspaces[0]!.environments[0]).toMatchObject({ state: 'active', currentArchiveId: null, lastRun: null });
    expect(fs.existsSync(path.join(root, '.boundary', 'boundary.db'))).toBe(false);
  });
});

describe('whole-filesystem archives', () => {
  const base = {
    version: 2, id: 'w1', createdAt: '2026-12-02T10:00:00.000Z', cliVersion: '0.0.1', project: 'p', environment: 'prod', origin: 'host',
    provider: 'hetzner', region: null, size: null, compression: 'zstd',
    entries: [{ index: 0, source: '/', role: 'data', kind: 'dir', serverPath: '/', bytes: 5, files: 2, stream: 'data/0.tar.zst' }],
  } as unknown as ArchiveManifest;

  it('flags the summary only for a whole-filesystem archive', () => {
    expect(archiveSummary({ ...base, wholeFilesystem: true }).wholeFilesystem).toBe(true);
    expect('wholeFilesystem' in archiveSummary(base)).toBe(false);
  });

  it('labels the environment line in the table', () => {
    const summary = archiveSummary({ ...base, wholeFilesystem: true });
    const report = {
      schemaVersion: 1, generatedAt: 'x', gaps: [],
      workspaces: [{ workspace: '/w', project: 'p', store: null, environments: [{
        environment: 'prod', provider: 'hetzner', state: 'archived', currentArchiveId: 'w1', archives: [summary], snapshotIds: [], lastRun: null, store: null,
      }] }],
    } as const;
    expect(renderArchivesTable(report as never)).toContain('1 archive, 5 B, 1 whole filesystem');
  });
});

describe('skipsLocalState for archives', () => {
  it('skips local state only with --all', () => {
    expect(skipsLocalState(['node', 'boundary', 'archives', '--all', '--json'])).toBe(true);
    expect(skipsLocalState(['node', 'boundary', 'archives', '--json'])).toBe(false);
  });
});
