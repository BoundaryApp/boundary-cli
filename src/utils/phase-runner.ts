/**
 * The phase loop archive and restore share: run each phase in order, skip those a resumed run
 * finished earlier, save the record after each, and report the run's outcome, which sets the
 * exit code.
 */
import chalk from 'chalk';
import type { MigrationRecord, RunDetails } from '../db/migration-records';
import { errorMessage } from './migration-log';
import type { RunCommand, RunEvents, RunStatus } from './run-events';
import { emitJson, isJsonMode } from './json-output';
import { isInterrupting, handOverToInterrupt } from './interrupt-state';

/** A check failed before the run changed anything. Exits 3. */
export class RunRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunRefusal';
  }
}

export const EXIT = { completed: 0, failed: 1, refused: 3, SIGINT: 130, SIGTERM: 143 } as const;

export interface RunOutcome {
  status: RunStatus;
  /** The phase the run stopped in, or null when it completed or no phase started. */
  phase: string | null;
  message: string;
  resumable: boolean;
  /** Archive started the app again after stop, copy or verify-archive failed. */
  appRestarted: boolean;
  exitCode: number;
  /** The message was already printed on stderr by the run that produced it. */
  reported?: boolean;
  /** A host archive's id, set when its record phase completed. */
  archiveId?: string;
  /** The run log folder of a host archive. */
  logDir?: string | null;
}

export const COMPLETED: RunOutcome = { status: 'completed', phase: null, message: 'completed', resumable: false, appRestarted: false, exitCode: 0 };

/**
 * The outcome of an error thrown outside the phase loop. Before any phase of this invocation
 * started, nothing changed, so it's a refusal whatever its type.
 */
/** `resumable` says whether a run record is left for `--resume`, such as the one a refused resume found. */
export function outcomeFromError(err: unknown, startedPhase: boolean, resumable = false): RunOutcome {
  const message = errorMessage(err);
  if (err instanceof RunRefusal || !startedPhase) {
    return { status: 'refused', phase: null, message, resumable, appRestarted: false, exitCode: EXIT.refused };
  }
  return { status: 'failed', phase: null, message, resumable, appRestarted: false, exitCode: EXIT.failed };
}

export function endRun(events: RunEvents, outcome: RunOutcome, logDir: string): void {
  events.emit({ type: 'run.end', ...outcome, logDir });
}

/** For a refusal before the run log exists: print `run.end` in JSON mode, with no log folder. */
export function endRunWithoutLog(command: RunCommand, err: unknown): RunOutcome {
  const outcome = outcomeFromError(err, false);
  if (isJsonMode()) emitJson({ schemaVersion: 1, t: new Date().toISOString(), command, type: 'run.end', ...outcome, logDir: null });
  return outcome;
}

export async function runPhaseList<P extends string>(params: {
  record: MigrationRecord;
  phases: P[];
  events: RunEvents;
  mode: 'run' | 'resume';
  logDir: string;
  ids: { archiveId?: string; restoreId?: string };
  run: (phase: P) => Promise<void>;
  save: () => Promise<void>;
  /** Called after a phase fails and the record is saved as failed. */
  onFailure?: (phase: P) => Promise<{ appRestarted: boolean }>;
  /** The command that continues the run, for the failure message; null for a run that can't be resumed. */
  resumeCommand: string | null;
  /** Wraps each phase, for the run log's span. */
  span?: (phase: P, fn: () => Promise<void>) => Promise<void>;
}): Promise<RunOutcome> {
  const { record, phases, events } = params;
  const d = record.details as Record<string, unknown> & RunDetails & { inProgressPhase?: string };
  d.logDir = params.logDir;
  delete d.error;
  await params.save();
  events.emit({
    type: 'run.start',
    runId: record.id,
    mode: params.mode,
    logDir: params.logDir,
    phases,
    completedPhases: [...record.completedPhases],
    ...params.ids,
  });

  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i]!;
    if (isInterrupting()) await handOverToInterrupt();
    if (record.completedPhases.includes(phase)) {
      console.log(chalk.gray(`\n[${i + 1}/${phases.length}] ${phase}: done earlier`));
      events.emit({ type: 'phase.skip', phase, reason: 'done earlier' });
      continue;
    }
    console.log(chalk.blue.bold(`\n[${i + 1}/${phases.length}] ${phase}`));
    events.emit({ type: 'phase.start', phase, index: i, count: phases.length });
    d.inProgressPhase = phase;
    await params.save();
    const started = Date.now();
    try {
      const fn = () => params.run(phase);
      await (params.span ? params.span(phase, fn) : fn());
    } catch (err) {
      // The interrupt handler marks the run, releases the lock and exits; don't record this as a failure.
      if (isInterrupting()) await handOverToInterrupt();
      const message = errorMessage(err);
      events.emit({ type: 'phase.end', phase, ok: false, ms: Date.now() - started, error: message });
      record.status = 'failed';
      d.error = message;
      await params.save();
      console.error(chalk.red(`\n✗ ${phase} failed: ${message}`));
      const { appRestarted } = params.onFailure ? await params.onFailure(phase) : { appRestarted: false };
      if (isInterrupting()) await handOverToInterrupt();
      console.error(chalk.red(params.resumeCommand ? `Stopped at ${phase}. Fix the cause and run \`${params.resumeCommand}\`.` : `Stopped at ${phase}.`));
      const outcome: RunOutcome = { status: 'failed', phase, message, resumable: true, appRestarted, exitCode: EXIT.failed };
      endRun(events, outcome, params.logDir);
      return outcome;
    }
    events.emit({ type: 'phase.end', phase, ok: true, ms: Date.now() - started });
    record.completedPhases.push(phase);
    delete d.inProgressPhase;
    await params.save();
  }
  if (isInterrupting()) await handOverToInterrupt();
  record.status = 'completed';
  await params.save();
  endRun(events, COMPLETED, params.logDir);
  return COMPLETED;
}
