/**
 * The events an archive or restore run reports. Each goes to the run log's events.jsonl and, in
 * JSON mode, to stdout as one line. The schema is documented in docs/ARCHIVE_JSON.md.
 */
import type { MigrationRunLog } from './migration-log';
import { emitJson, isJsonMode } from './json-output';
import type { LeftoverJson, SourceSnapshotOutcome, TemporaryServer } from './snapshot-run-json';

export type RunCommand = 'archive' | 'restore' | 'destroy';
export type RunStatus = 'completed' | 'failed' | 'interrupted' | 'refused';

export type RunEventBody =
  | {
      type: 'run.start';
      runId: string;
      mode: 'run' | 'resume';
      logDir: string;
      phases: string[];
      completedPhases: string[];
      archiveId?: string;
      restoreId?: string;
    }
  | { type: 'phase.start'; phase: string; index: number; count: number }
  | { type: 'phase.skip'; phase: string; reason: 'done earlier' }
  | { type: 'phase.end'; phase: string; ok: boolean; ms: number; error?: string }
  | { type: 'progress'; phase: 'copy' | 'extract'; path: string; bytes: number; totalBytes: number | null }
  | { type: 'warning'; message: string }
  | {
      type: 'run.end';
      status: RunStatus;
      phase: string | null;
      message: string;
      resumable: boolean;
      appRestarted: boolean;
      exitCode: number;
      /** Null when the run stopped before its log directory was created. */
      logDir: string | null;
      /** `archive --snapshot` only; see snapshot-run-json.ts. */
      temporaryServer?: TemporaryServer | null;
      sourceSnapshot?: SourceSnapshotOutcome | null;
      leftovers?: LeftoverJson[];
    };

export type RunEvent = RunEventBody & { schemaVersion: 1; t: string; command: RunCommand };

export class RunEvents {
  constructor(
    private readonly log: MigrationRunLog,
    readonly command: RunCommand,
    /**
     * stdout false: write events to the run log only, as a dry run does, whose stdout holds its plan.
     * holdEnd: write run.end to the run log only, for a run whose caller prints the last run.end itself.
     * startFields: merged into run.start.
     */
    private readonly opts: { stdout?: boolean; holdEnd?: boolean; startFields?: Record<string, unknown> | undefined } = {}
  ) {}

  emit(event: RunEventBody): void {
    const body = event.type === 'run.start' && this.opts.startFields ? { ...event, ...this.opts.startFields } : event;
    const { type, ...data } = body;
    this.log.event(type, data);
    if (!isJsonMode() || this.opts.stdout === false) return;
    if (type === 'run.end' && this.opts.holdEnd) return;
    const full = { schemaVersion: 1, t: new Date().toISOString(), command: this.command, ...body };
    emitJson(JSON.parse(this.log.scrub(JSON.stringify(full))));
  }
}

/** Call `fn` at most once per `ms`; `flush` calls it with the last arguments it skipped. */
export function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { flush(): void } {
  let last = 0;
  let pending: A | null = null;
  const wrapped = ((...args: A) => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      pending = null;
      fn(...args);
    } else {
      pending = args;
    }
  }) as ((...args: A) => void) & { flush(): void };
  wrapped.flush = () => {
    if (pending) fn(...pending);
    pending = null;
  };
  return wrapped;
}
