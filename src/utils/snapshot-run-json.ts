/**
 * What `archive <provider> --snapshot --json` adds to its run events and documents: the temporary
 * server, the source snapshot's outcome and what the run couldn't delete. See docs/ARCHIVE_JSON.md.
 */
import type { Provider } from '../types/index';
import type { Leftover } from '../providers/snapshot-source';
import type { RunOutcome } from './phase-runner';
import { emitJson, isJsonMode } from './json-output';
import { secretValues } from './migration-log';

/** The server a snapshot run boots the snapshot on. `id` is null until the create call returns. */
export interface TemporaryServer {
  provider: Provider;
  id: string | null;
  name: string;
  plan: string;
  region: string;
  hourly: number | null;
}

/** A resource a snapshot run created and couldn't delete. Only a server bills. */
export interface LeftoverJson {
  kind: Leftover['kind'];
  id: string;
  name: string;
  billing: boolean;
}

/** The snapshot being archived. `archiveId` is set only when the archive completed. */
export interface SourceSnapshotOutcome {
  provider: Provider;
  id: string;
  name: string;
  archiveId: string | null;
  deleted: boolean;
  error: string | null;
}

/** What one snapshot run reports on its run.end, filled in as the run goes. */
export interface SnapshotRunReport {
  temporaryServer: TemporaryServer | null;
  sourceSnapshot: SourceSnapshotOutcome | null;
  leftovers: Leftover[];
  /** The host archive's run log folder; null when the run stopped before the host archive started. */
  logDir: string | null;
  /** What earlier killed runs left, for a dry run's refused plan. Not on run.end. */
  earlierRunLeftovers: LeftoverJson[];
}

export function newSnapshotRunReport(): SnapshotRunReport {
  return { temporaryServer: null, sourceSnapshot: null, leftovers: [], logDir: null, earlierRunLeftovers: [] };
}

export function leftoverJson(l: Leftover): LeftoverJson {
  return { kind: l.kind, id: l.id, name: l.name, billing: l.kind === 'server' };
}

/** Replace secret values from the environment, as the run log does for the events it prints. */
function scrub(text: string): string {
  let out = text;
  for (const s of secretValues(process.env)) out = out.split(s).join('[redacted]');
  return out;
}

/** The run.end a snapshot run prints on stdout in JSON mode; nothing otherwise. A snapshot run is never resumable. */
export function emitSnapshotRunEnd(outcome: RunOutcome, report: SnapshotRunReport): void {
  if (!isJsonMode()) return;
  emitJson({
    schemaVersion: 1,
    t: new Date().toISOString(),
    command: 'archive',
    type: 'run.end',
    status: outcome.status,
    phase: outcome.phase,
    message: scrub(outcome.message),
    resumable: false,
    appRestarted: outcome.appRestarted,
    exitCode: outcome.exitCode,
    logDir: report.logDir,
    temporaryServer: report.temporaryServer,
    sourceSnapshot: report.sourceSnapshot,
    leftovers: report.leftovers.map(leftoverJson),
  });
}
