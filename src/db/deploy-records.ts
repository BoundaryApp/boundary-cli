import { eq } from 'drizzle-orm';
import { deployRecords } from './schema';
import type { WorkspaceDb } from './workspace-db';
import { generateId } from '../utils/id';

export type DeployOutcome = 'running' | 'success' | 'failure' | 'interrupted';
export type ShaSource = 'github_deployment' | 'ship_image' | 'github_clone_branch';
export type DeployRecordRow = typeof deployRecords.$inferSelect;

/** Writes a `running` row and returns its id. */
export function insertDeployRecord(
  db: WorkspaceDb,
  row: Omit<DeployRecordRow, 'id' | 'finishedAt' | 'outcome'>
): string {
  const id = generateId();
  db.insert(deployRecords).values({ ...row, id, finishedAt: null, outcome: 'running' }).run();
  return id;
}

export function finishDeployRecord(
  db: WorkspaceDb,
  id: string,
  outcome: Exclude<DeployOutcome, 'running'>,
  at: Date
): void {
  db.update(deployRecords).set({ outcome, finishedAt: at }).where(eq(deployRecords.id, id)).run();
}

export function deleteDeployRecord(db: WorkspaceDb, id: string): void {
  db.delete(deployRecords).where(eq(deployRecords.id, id)).run();
}

function isLater(a: DeployRecordRow, b: DeployRecordRow): boolean {
  const d = a.startedAt.getTime() - b.startedAt.getTime();
  return d !== 0 ? d > 0 : a.id > b.id;
}

/** The latest record, and the latest successful one, per environment of `project`. */
export function latestDeployRecords(
  db: WorkspaceDb,
  project: string
): Map<string, { last: DeployRecordRow; lastSuccess: DeployRecordRow | null }> {
  const rows = db.select().from(deployRecords).where(eq(deployRecords.project, project)).all();
  const out = new Map<string, { last: DeployRecordRow; lastSuccess: DeployRecordRow | null }>();
  for (const row of rows) {
    const cur = out.get(row.environment);
    if (!cur) {
      out.set(row.environment, { last: row, lastSuccess: row.outcome === 'success' ? row : null });
      continue;
    }
    if (isLater(row, cur.last)) cur.last = row;
    if (row.outcome === 'success' && (!cur.lastSuccess || isLater(row, cur.lastSuccess))) cur.lastSuccess = row;
  }
  return out;
}
