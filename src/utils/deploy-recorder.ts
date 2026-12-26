import chalk from 'chalk';
import { openWorkspaceDatabase, type WorkspaceDb } from '../db/workspace-db';
import { insertDeployRecord, finishDeployRecord, deleteDeployRecord } from '../db/deploy-records';
import type { ResolvedSha } from './deploy-sha';

export interface DeployRecorder {
  /** The row's id, or null once recording has failed. */
  readonly id: string | null;
  finish(outcome: 'success' | 'failure' | 'interrupted'): void;
  discard(): void;
}

function defaultWarn(msg: string): void {
  console.log(chalk.yellow(`  Warning: could not record this deploy in boundary.db: ${msg}`));
}

/**
 * Writes a `running` deploy record and returns a handle to finish it. Every method is
 * synchronous and never throws: a failure warns once and turns the recorder into a no-op,
 * so recording can never change a run's outcome.
 */
export function startDeployRecord(params: {
  dbPath: string;
  project: string;
  environment: string;
  provider: string;
  command: 'deploy' | 'update' | 'restore';
  resolved: ResolvedSha;
  now?: () => Date;
  warn?: (msg: string) => void;
}): DeployRecorder {
  const now = params.now ?? (() => new Date());
  const warn = params.warn ?? defaultWarn;
  let id: string | null = null;
  let done = false;

  const withDb = (fn: (db: WorkspaceDb) => void): boolean => {
    try {
      const handle = openWorkspaceDatabase(params.dbPath);
      try {
        fn(handle.db);
      } finally {
        handle.close();
      }
      return true;
    } catch (err) {
      id = null;
      done = true;
      warn(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  withDb((db) => {
    id = insertDeployRecord(db, {
      project: params.project,
      environment: params.environment,
      provider: params.provider,
      command: params.command,
      sha: params.resolved.sha,
      ref: params.resolved.ref,
      shaSource: params.resolved.shaSource,
      onRemote: params.resolved.onRemote,
      repo: params.resolved.repo,
      startedAt: now(),
    });
  });

  return {
    get id() {
      return id;
    },
    finish(outcome) {
      if (done || id === null) return;
      const rowId = id;
      done = true;
      withDb((db) => finishDeployRecord(db, rowId, outcome, now()));
    },
    discard() {
      if (done || id === null) return;
      const rowId = id;
      done = true;
      withDb((db) => deleteDeployRecord(db, rowId));
      id = null;
    },
  };
}
