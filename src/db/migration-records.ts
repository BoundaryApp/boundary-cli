import { and, desc, eq, inArray } from 'drizzle-orm';
import { db, isDatabaseInitialized } from './connection';
import { migrations } from './schema';
import { generateId } from '../utils/id';
import type { WorkspaceDb } from './workspace-db';

export type MigrationKind = 'resize' | 'add-volume' | 'archive' | 'restore' | 'destroy';
/** `interrupted`: the run stopped on SIGINT or SIGTERM; `--resume` continues it. */
export type MigrationStatus = 'running' | 'failed' | 'interrupted' | 'completed' | 'rolled_back' | 'cleaned_up';

/** Statuses that still block deploy/update: the server may be mid-change. */
/** Kinds `boundary-cli migrate` runs; archive and restore records belong to their own commands. */
export const MIGRATE_KINDS: ReadonlySet<MigrationKind> = new Set(['resize', 'add-volume']);

export const ACTIVE_MIGRATION_STATUSES: ReadonlySet<MigrationStatus> = new Set(['running', 'failed', 'interrupted']);

/**
 * The records that concern an environment's own server. A `destroy <provider>` run is keyed by
 * the label of an instance Boundary didn't deploy, which may match an environment's name, but it
 * never touches that environment's server, so it doesn't block or resume anything there.
 */
export function environmentRuns(records: MigrationRecord[]): MigrationRecord[] {
  return records.filter((r) => r.kind !== 'destroy');
}

export interface MigrationRecord {
  id: string;
  project: string;
  environment: string;
  provider: string;
  kind: MigrationKind;
  status: MigrationStatus;
  completedPhases: string[];
  configSha256: string;
  snapshotIds: string[];
  details: Record<string, unknown>;
  startedAt?: Date | null;
  updatedAt?: Date | null;
}

/** What archive and restore keep in a record's details about the run itself. */
export interface RunDetails {
  /** The run log directory of the latest invocation. */
  logDir?: string;
  /** The error the run last stopped on. */
  error?: string;
}

export interface DeploymentKey {
  project: string;
  environment: string;
  provider: string;
}

function toRecord(row: typeof migrations.$inferSelect): MigrationRecord {
  return {
    id: row.id,
    project: row.projectId,
    environment: row.environmentId,
    provider: row.provider,
    kind: row.kind as MigrationKind,
    status: row.status as MigrationStatus,
    completedPhases: (row.completedPhases as string[]) ?? [],
    configSha256: row.configSha256,
    snapshotIds: (row.snapshotIds as string[]) ?? [],
    details: (row.details as Record<string, unknown>) ?? {},
    startedAt: row.startedAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

/** Most recent migration for this deployment, any status. */
export async function latestMigration(key: DeploymentKey): Promise<MigrationRecord | null> {
  const rows = await db
    .select()
    .from(migrations)
    .where(
      and(
        eq(migrations.projectId, key.project),
        eq(migrations.environmentId, key.environment),
        eq(migrations.provider, key.provider)
      )
    )
    .orderBy(desc(migrations.startedAt), desc(migrations.id))
    .limit(1);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Every archive and restore record in another workspace's database, newest first. */
export async function listArchiveRecords(workspaceDb: WorkspaceDb): Promise<MigrationRecord[]> {
  const rows = await workspaceDb
    .select()
    .from(migrations)
    .where(inArray(migrations.kind, ['archive', 'restore']))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord);
}

/** Every migration for the deployment, newest first. */
export async function listMigrations(key: DeploymentKey): Promise<MigrationRecord[]> {
  const rows = await db
    .select()
    .from(migrations)
    .where(
      and(
        eq(migrations.projectId, key.project),
        eq(migrations.environmentId, key.environment),
        eq(migrations.provider, key.provider)
      )
    )
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord);
}

/** Every migration for a project's environment on any provider, newest first. */
export async function listEnvironmentMigrations(project: string, environment: string): Promise<MigrationRecord[]> {
  const rows = await db
    .select()
    .from(migrations)
    .where(and(eq(migrations.projectId, project), eq(migrations.environmentId, environment)))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord);
}

export async function createMigration(
  key: DeploymentKey & { kind: MigrationKind; configSha256: string; details: Record<string, unknown> }
): Promise<MigrationRecord> {
  const record: MigrationRecord = {
    id: generateId(),
    project: key.project,
    environment: key.environment,
    provider: key.provider,
    kind: key.kind,
    status: 'running',
    completedPhases: [],
    configSha256: key.configSha256,
    snapshotIds: [],
    details: key.details,
  };
  const now = new Date();
  await db.insert(migrations).values({
    id: record.id,
    projectId: record.project,
    environmentId: record.environment,
    provider: record.provider,
    kind: record.kind,
    status: record.status,
    completedPhases: record.completedPhases,
    configSha256: record.configSha256,
    snapshotIds: record.snapshotIds,
    details: record.details,
    startedAt: now,
    updatedAt: now,
  });
  return record;
}

/** Write the record's mutable fields back. Called after every phase. */
export async function saveMigration(record: MigrationRecord): Promise<void> {
  await db
    .update(migrations)
    .set({
      status: record.status,
      completedPhases: record.completedPhases,
      snapshotIds: record.snapshotIds,
      details: record.details,
      updatedAt: new Date(),
    })
    .where(eq(migrations.id, record.id));
}

/**
 * Throw when a migration for this deployment is running or failed, so `deploy` and `update`
 * don't change a server that's half migrated. No-op when the database isn't available.
 */
export async function assertNoActiveMigration(key: DeploymentKey, command: string): Promise<void> {
  if (process.env['SKIP_DB_INIT'] || !isDatabaseInitialized()) return;
  const records = environmentRuns(await listMigrations(key));
  const archived = archivedFrom(records);
  if (archived) throw new Error(archivedMessage(key, archived.archiveId));
  // A host archive is keyed by the provider it was found at, or none, so look across providers.
  const host = hostArchivedFrom(await listEnvironmentMigrations(key.project, key.environment));
  if (host) throw new Error(hostArchivedMessage(key.environment, host.archiveId));
  const latest = records[0] ?? null;
  if (latest && ACTIVE_MIGRATION_STATUSES.has(latest.status)) {
    throw new Error(
      latest.kind === 'archive' || latest.kind === 'restore'
        ? `A ${latest.kind} run (${latest.id}) is ${latest.status} for ${key.environment} on ${key.provider}. ` +
          `Finish it with \`boundary-cli ${latest.kind} ${key.environment} ${key.provider} --resume\` before running ${command}.`
        : `A ${latest.kind} migration (${latest.id}) is ${latest.status} for ${key.environment} on ${key.provider}. ` +
          `Finish it with \`boundary-cli migrate ${key.environment} ${key.provider} --resume\` or undo it with ` +
          `\`--rollback\` before running ${command}.`
    );
  }
}

/**
 * Whether these records (newest first) leave the deployment archived: its latest archive or
 * restore record is a completed archive. A failed restore leaves it archived; a failed archive
 * doesn't make it so.
 */
export function archivedFrom(records: MigrationRecord[]): { archiveId: string; recordId: string } | null {
  const last = records.find(
    (r) => (r.kind === 'archive' && r.status === 'completed') || (r.kind === 'restore' && r.status === 'completed')
  );
  if (!last || last.kind !== 'archive') return null;
  return { archiveId: String(last.details['archiveId'] ?? last.id), recordId: last.id };
}

/**
 * Whether an environment's records on every provider (newest first) leave it archived by
 * `archive --host`. A host archive is keyed by the matched provider, or `none`, so it is found
 * across providers; a completed restore on any provider after it ends it.
 */
export function hostArchivedFrom(records: MigrationRecord[]): { archiveId: string; recordId: string; provider: string } | null {
  const last = records.find((r) => (r.kind === 'archive' || r.kind === 'restore') && r.status === 'completed');
  if (!last || last.kind !== 'archive' || last.details['origin'] !== 'host') return null;
  return { archiveId: String(last.details['archiveId'] ?? last.id), recordId: last.id, provider: last.provider };
}

/**
 * The instances host archives in these records (newest first) leave archived: instance ID to
 * archive id. Each environment is judged as `hostArchivedFrom` judges it.
 */
export function hostArchivedInstancesFrom(records: MigrationRecord[]): Map<string, string> {
  const byEnvironment = new Map<string, MigrationRecord[]>();
  for (const r of records) byEnvironment.set(r.environment, [...(byEnvironment.get(r.environment) ?? []), r]);
  const out = new Map<string, string>();
  for (const list of byEnvironment.values()) {
    const archived = hostArchivedFrom(list);
    if (!archived) continue;
    const record = list.find((r) => r.id === archived.recordId)!;
    const id = (record.details['instance'] as { id?: unknown } | null | undefined)?.id;
    if (id) out.set(String(id), archived.archiveId);
  }
  return out;
}

/**
 * The provider snapshots these records (newest first) leave archived by `archive --snapshot`:
 * source snapshot ID to archive id. Each environment is judged as `hostArchivedFrom` judges it.
 */
export function hostArchivedSnapshotsFrom(records: MigrationRecord[]): Map<string, string> {
  const byEnvironment = new Map<string, MigrationRecord[]>();
  for (const r of records) byEnvironment.set(r.environment, [...(byEnvironment.get(r.environment) ?? []), r]);
  const out = new Map<string, string>();
  for (const list of byEnvironment.values()) {
    const archived = hostArchivedFrom(list);
    if (!archived) continue;
    const record = list.find((r) => r.id === archived.recordId)!;
    const id = (record.details['sourceSnapshot'] as { id?: unknown } | null | undefined)?.id;
    if (id) out.set(String(id), archived.archiveId);
  }
  return out;
}

/** Snapshot IDs the project's records still keep (taken by archive or migrate, not yet cleaned up), to the environment. */
export function keptSnapshotsFrom(records: MigrationRecord[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of records) {
    if (r.status === 'cleaned_up') continue;
    for (const id of r.snapshotIds ?? []) if (!out.has(id)) out.set(String(id), r.environment);
  }
  return out;
}

async function projectRecords(project: string): Promise<MigrationRecord[]> {
  const rows = await db
    .select()
    .from(migrations)
    .where(eq(migrations.projectId, project))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord);
}

export async function hostArchivedSnapshots(project: string): Promise<Map<string, string>> {
  return hostArchivedSnapshotsFrom((await projectRecords(project)).filter((r) => r.kind === 'archive' || r.kind === 'restore'));
}

export async function keptSnapshots(project: string): Promise<Map<string, string>> {
  return keptSnapshotsFrom(await projectRecords(project));
}

/** Every `destroy <provider>` run of the project at this provider, newest first. */
export async function listDestroyRecords(project: string, provider: string): Promise<MigrationRecord[]> {
  const rows = await db
    .select()
    .from(migrations)
    .where(and(eq(migrations.projectId, project), eq(migrations.provider, provider), eq(migrations.kind, 'destroy')))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord);
}

/** Every run at this provider, of any project and kind, that still holds a snapshot ID; newest first. */
export async function listSnapshotHolders(provider: string): Promise<MigrationRecord[]> {
  const rows = await db
    .select()
    .from(migrations)
    .where(eq(migrations.provider, provider))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return rows.map(toRecord).filter((r) => r.snapshotIds.length > 0);
}

/** `hostArchivedInstancesFrom` over every archive and restore record of the project. */
export async function hostArchivedInstances(project: string): Promise<Map<string, string>> {
  const rows = await db
    .select()
    .from(migrations)
    .where(and(eq(migrations.projectId, project), inArray(migrations.kind, ['archive', 'restore'])))
    .orderBy(desc(migrations.startedAt), desc(migrations.id));
  return hostArchivedInstancesFrom(rows.map(toRecord));
}

export function hostArchivedMessage(environment: string, archiveId: string): string {
  return (
    `${environment} was archived from a server Boundary didn't deploy (${archiveId}). ` +
    `Run \`boundary-cli restore ${environment} <provider> --archive ${archiveId}\` first, or forget it with \`boundary-cli archive ${environment} --host <address> --forget\`.`
  );
}

export function archivedMessage(key: DeploymentKey, archiveId: string): string {
  return (
    `${key.environment} on ${key.provider} is archived (${archiveId}). ` +
    `Run \`boundary-cli restore ${key.environment} ${key.provider}\` first.`
  );
}

/** The archive this deployment is in, or null. No-op (null) when the database isn't available. */
export async function archivedState(key: DeploymentKey): Promise<{ archiveId: string; recordId: string } | null> {
  if (process.env['SKIP_DB_INIT'] || !isDatabaseInitialized()) return null;
  return archivedFrom(await listMigrations(key));
}
