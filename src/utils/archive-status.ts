/**
 * Archive state across workspaces, for `boundary-cli archives`: each environment with archive or
 * restore records or archives in its store, read from the workspace's database and store. Opening
 * a workspace database applies its pending migrations, as `cost --all` does; nothing else is
 * written. The schema is documented in docs/ARCHIVE_JSON.md.
 */
import { existsSync } from 'fs';
import path from 'path';
import { openWorkspaceDatabase } from '../db/workspace-db';
import { archivedFrom, listArchiveRecords, type MigrationRecord, type MigrationStatus } from '../db/migration-records';
import { findInfrastructureConfig } from './config-loader';
import { resolveStore, type LocalArchiveStore } from './archive-store';
import type { ArchiveManifest } from './archive-format';

export type EnvironmentState = 'archived' | 'active' | 'running' | 'failed' | 'interrupted';

export interface ArchiveSummary {
  id: string;
  createdAt: string;
  provider: string;
  region: string | null;
  size: string | null;
  /** Summed over the manifest's entries, before compression. */
  bytes: number;
  files: number;
  cliVersion: string;
  appCommit: string | null;
  /** Present, and true, only for an archive of a whole root file system. */
  wholeFilesystem?: true;
}

export interface LastRun {
  id: string;
  kind: 'archive' | 'restore';
  status: MigrationStatus;
  completedPhases: string[];
  startedAt: string | null;
  updatedAt: string | null;
  /** `updatedAt`, unless the run is still `running`. */
  endedAt: string | null;
  logDir: string | null;
  error: string | null;
}

export interface EnvironmentArchives {
  environment: string;
  provider: string;
  state: EnvironmentState;
  currentArchiveId: string | null;
  archives: ArchiveSummary[];
  /** Snapshots that completed archives kept, which are billed until `archive --cleanup`. */
  snapshotIds: string[];
  lastRun: LastRun | null;
  store: { type: 'local'; root: string } | null;
}

export interface WorkspaceArchives {
  workspace: string;
  project: string;
  store: { type: 'local'; root: string } | null;
  environments: EnvironmentArchives[];
}

export interface ArchiveGap {
  kind: 'workspace_missing' | 'workspace_unreadable' | 'store_unreadable';
  workspace?: string;
  project?: string;
  message: string;
  fix?: string;
}

export interface ArchivesReport {
  schemaVersion: 1;
  generatedAt: string;
  workspaces: WorkspaceArchives[];
  gaps: ArchiveGap[];
}

const UNFINISHED: ReadonlySet<MigrationStatus> = new Set(['running', 'failed', 'interrupted']);

/** Records newest first, for one environment and provider. */
export function environmentState(records: MigrationRecord[]): EnvironmentState {
  const latest = records.find((r) => r.kind === 'archive' || r.kind === 'restore');
  if (latest && UNFINISHED.has(latest.status)) return latest.status as EnvironmentState;
  return archivedFrom(records) ? 'archived' : 'active';
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function lastRun(r: MigrationRecord | undefined): LastRun | null {
  if (!r) return null;
  const updatedAt = iso(r.updatedAt);
  return {
    id: r.id,
    kind: r.kind as 'archive' | 'restore',
    status: r.status,
    completedPhases: r.completedPhases,
    startedAt: iso(r.startedAt),
    updatedAt,
    endedAt: r.status === 'running' ? null : updatedAt,
    logDir: typeof r.details['logDir'] === 'string' ? r.details['logDir'] : null,
    error: typeof r.details['error'] === 'string' ? r.details['error'] : null,
  };
}

export function archiveSummary(m: ArchiveManifest): ArchiveSummary {
  return {
    id: m.id,
    createdAt: m.createdAt,
    provider: m.provider ?? 'none',
    region: m.region,
    size: m.size,
    bytes: m.entries.reduce((n, e) => n + e.bytes, 0),
    files: m.entries.reduce((n, e) => n + e.files, 0),
    cliVersion: m.cliVersion,
    appCommit: m.appCommit,
    ...(m.wholeFilesystem ? { wholeFilesystem: true as const } : {}),
  };
}

const storeInfo = (s: LocalArchiveStore) => ({ type: 'local' as const, root: s.root });

async function readRecords(root: string): Promise<MigrationRecord[]> {
  const dbPath = path.join(root, '.boundary', 'boundary.db');
  // Opening a database that doesn't exist would create it.
  if (!existsSync(dbPath)) return [];
  const handle = openWorkspaceDatabase(dbPath);
  try {
    return await listArchiveRecords(handle.db);
  } finally {
    handle.close();
  }
}

async function workspaceArchives(root: string, project: string, gaps: ArchiveGap[]): Promise<WorkspaceArchives> {
  const base = resolveStore(root, (await findInfrastructureConfig({ projectRoot: root })).config);
  const out: WorkspaceArchives = { workspace: root, project, store: storeInfo(base), environments: [] };

  let records: MigrationRecord[];
  try {
    records = await readRecords(root);
  } catch (e) {
    gaps.push({ kind: 'workspace_unreadable', workspace: root, project, message: `Could not read ${path.join(root, '.boundary', 'boundary.db')}: ${e instanceof Error ? e.message : String(e)}` });
    return out;
  }

  // Environments come from the records and from the default store's directories.
  const envNames = new Set(records.map((r) => r.environment));
  let baseManifests: ArchiveManifest[] = [];
  try {
    baseManifests = await base.list(project);
  } catch (e) {
    gaps.push({ kind: 'store_unreadable', workspace: root, project, message: `Could not read the archive store ${base.root}: ${e instanceof Error ? e.message : String(e)}` });
  }
  for (const m of baseManifests) envNames.add(m.environment);

  for (const environment of [...envNames].sort()) {
    // An environment's own config can point its archives at another store.
    const store = resolveStore(root, (await findInfrastructureConfig({ projectRoot: root, environment })).config);
    let manifests = baseManifests.filter((m) => m.environment === environment);
    if (store.root !== base.root) {
      try {
        manifests = await store.list(project, environment);
      } catch (e) {
        gaps.push({ kind: 'store_unreadable', workspace: root, project, message: `Could not read the archive store ${store.root}: ${e instanceof Error ? e.message : String(e)}` });
        manifests = [];
      }
    }
    const envRecords = records.filter((r) => r.environment === environment);
    const providers = new Set([...envRecords.map((r) => r.provider), ...manifests.map((m) => m.provider ?? 'none')]);
    for (const provider of [...providers].sort()) {
      const own = envRecords.filter((r) => r.provider === provider);
      const archived = archivedFrom(own);
      out.environments.push({
        environment,
        provider,
        state: environmentState(own),
        currentArchiveId: archived?.archiveId ?? null,
        archives: manifests.filter((m) => (m.provider ?? 'none') === provider).map(archiveSummary),
        snapshotIds: own.filter((r) => r.kind === 'archive' && r.status === 'completed').flatMap((r) => r.snapshotIds),
        lastRun: lastRun(own[0]),
        store: storeInfo(store),
      });
    }
  }
  return out;
}

export async function collectArchiveStatus(
  targets: Array<{ root: string; project: string }>,
  deps: { now?: Date } = {}
): Promise<ArchivesReport> {
  const gaps: ArchiveGap[] = [];
  const workspaces: WorkspaceArchives[] = [];
  for (const t of [...targets].sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0))) {
    try {
      workspaces.push(await workspaceArchives(t.root, t.project, gaps));
    } catch (e) {
      gaps.push({ kind: 'workspace_unreadable', workspace: t.root, project: t.project, message: `Could not read ${t.root}: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  return { schemaVersion: 1, generatedAt: (deps.now ?? new Date()).toISOString(), workspaces, gaps };
}
