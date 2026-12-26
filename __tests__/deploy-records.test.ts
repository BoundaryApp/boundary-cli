import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { openWorkspaceDatabase, type WorkspaceDb } from '../src/db/workspace-db';
import { resolveNativeBinding } from '../src/db/native-binding';
import {
  insertDeployRecord,
  finishDeployRecord,
  deleteDeployRecord,
  latestDeployRecords,
  type DeployRecordRow,
} from '../src/db/deploy-records';
import { deployRecords } from '../src/db/schema';

const T1 = new Date('2026-12-01T10:00:00Z');
const T2 = new Date('2026-12-02T10:00:00Z');

function rec(over: Partial<Omit<DeployRecordRow, 'id' | 'finishedAt' | 'outcome'>> = {}) {
  return {
    project: 'a',
    environment: 'staging',
    provider: 'vultr',
    command: 'update',
    sha: '8b65a15000000000000000000000000000000000',
    ref: 'origin/staging',
    shaSource: 'github_deployment',
    onRemote: true,
    repo: 'acme/api',
    startedAt: T1,
    ...over,
  };
}

describe('deploy records', () => {
  let dir: string;
  let handle: ReturnType<typeof openWorkspaceDatabase>;
  let db: WorkspaceDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-records-'));
    handle = openWorkspaceDatabase(join(dir, 'boundary.db'));
    db = handle.db;
  });
  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('insert then finish', () => {
    const id = insertDeployRecord(db, rec());
    const running = db.select().from(deployRecords).all();
    expect(running).toHaveLength(1);
    expect(running[0]!.outcome).toBe('running');
    expect(running[0]!.finishedAt).toBeNull();

    finishDeployRecord(db, id, 'success', T2);
    const [row] = db.select().from(deployRecords).all();
    expect(row!.id).toBe(id);
    expect(row!.outcome).toBe('success');
    expect(row!.finishedAt?.toISOString()).toBe(T2.toISOString());
    expect(row!.onRemote).toBe(true);
  });

  it('delete removes the row', () => {
    const id = insertDeployRecord(db, rec());
    deleteDeployRecord(db, id);
    expect(db.select().from(deployRecords).all()).toHaveLength(0);
  });

  it('latest per environment', () => {
    const ok = insertDeployRecord(db, rec({ startedAt: T1 }));
    finishDeployRecord(db, ok, 'success', T1);
    const bad = insertDeployRecord(db, rec({ startedAt: T2 }));
    finishDeployRecord(db, bad, 'failure', T2);
    insertDeployRecord(db, rec({ environment: 'production', startedAt: T2 }));

    const latest = latestDeployRecords(db, 'a');
    const staging = latest.get('staging')!;
    expect(staging.last.outcome).toBe('failure');
    expect(staging.lastSuccess?.startedAt.toISOString()).toBe(T1.toISOString());
    const production = latest.get('production')!;
    expect(production.last.outcome).toBe('running');
    expect(production.lastSuccess).toBeNull();
  });

  it('other projects are ignored', () => {
    insertDeployRecord(db, rec({ project: 'b' }));
    expect(latestDeployRecords(db, 'a').size).toBe(0);
    expect(latestDeployRecords(db, 'b').size).toBe(1);
  });
});

describe('migration 0005', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-records-mig-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('migrates an older database', () => {
    const src = resolve(__dirname, '../src/db/migrations');
    const old = join(dir, 'migrations');
    cpSync(src, old, { recursive: true });
    for (const f of readdirSync(old)) if (f.startsWith('0005')) unlinkSync(join(old, f));
    const journalPath = join(old, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 4);
    writeFileSync(journalPath, JSON.stringify(journal));

    const dbPath = join(dir, 'boundary.db');
    const sqlite = new Database(dbPath, { nativeBinding: resolveNativeBinding() });
    migrate(drizzle(sqlite), { migrationsFolder: old });
    sqlite
      .prepare(
        `INSERT INTO resource_ledger (id, project, environment, provider, resource_type, remote_id, created_at, source)
         VALUES ('r1', 'a', 'prod', 'vultr', 'instance', '1', 0, 'observed')`
      )
      .run();
    const before = sqlite.prepare(`SELECT name FROM sqlite_master WHERE name = 'deploy_records'`).all();
    expect(before).toHaveLength(0);
    sqlite.close();

    const h = openWorkspaceDatabase(dbPath);
    try {
      expect(h.db.select().from(deployRecords).all()).toEqual([]);
      const ledger = h.db.$client.prepare(`SELECT id FROM resource_ledger`).all();
      expect(ledger).toEqual([{ id: 'r1' }]);
    } finally {
      h.close();
    }
  });
});
