/**
 * Interrupting an archive or restore run, from a terminal (Ctrl-C) or from a parent process
 * (SIGINT or SIGTERM to the CLI's pid). Child processes the CLI starts are tracked, so an
 * interrupt can stop them and wait for them before the lock is released and the run is marked
 * interrupted. See docs/ARCHIVE_JSON.md#stopping-a-run.
 */
import chalk from 'chalk';
import type { ChildProcess } from 'child_process';
import { ACTIVE_MIGRATION_STATUSES, type MigrationRecord } from '../db/migration-records';
import type { RunEvents } from './run-events';
import { EXIT, endRun, type RunOutcome } from './phase-runner';
import { isInterrupting, setInterrupting } from './interrupt-state';

export { isInterrupting };

export type RunSignal = 'SIGINT' | 'SIGTERM';

const children = new Set<ChildProcess>();

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** Track a child so an interrupt can stop it. It drops out of the set when it exits. */
export function trackChild(child: ChildProcess | undefined): void {
  if (!child || !running(child)) return;
  children.add(child);
  const drop = () => children.delete(child);
  child.once('exit', drop);
  child.once('error', drop);
}

/**
 * Send `forward` (unless null) to every tracked child, wait up to `timeoutMs` for them to exit,
 * then SIGKILL any still running. Returns how many had to be killed.
 */
export async function stopChildren(params: { forward: NodeJS.Signals | null; timeoutMs: number }): Promise<{ stillRunning: number }> {
  const live = [...children].filter(running);
  if (params.forward) for (const c of live) c.kill(params.forward);
  const exited = (c: ChildProcess) => new Promise<void>((r) => (running(c) ? c.once('exit', () => r()) : r()));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(live.map(exited)),
    new Promise<void>((r) => (timer = setTimeout(r, params.timeoutMs))),
  ]);
  clearTimeout(timer);
  const left = live.filter(running);
  for (const c of left) c.kill('SIGKILL');
  return { stillRunning: left.length };
}

/**
 * Handle SIGINT and SIGTERM for a run. The first signal goes to `onInterrupt`, which ends the
 * process itself; a second one exits at once. The CLI-wide handler in shutdown.ts stands aside
 * while these are registered.
 */
export function installRunSignals(params: { onInterrupt: (signal: RunSignal) => Promise<void>; exit?: (code: number) => void }): () => void {
  const exit = params.exit ?? ((code: number) => process.exit(code));
  const handler = (signal: RunSignal) => () => {
    if (isInterrupting()) {
      exit(signal === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM);
      return;
    }
    setInterrupting(true);
    void params.onInterrupt(signal);
  };
  const onInt = handler('SIGINT');
  const onTerm = handler('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return () => {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  };
}

/**
 * The signal to pass on to children. A Ctrl-C in a terminal already reached them through the
 * process group, and a second SIGINT makes Terraform abandon an apply, so with a terminal on
 * stdin SIGINT isn't forwarded; the children are only waited for.
 */
export function forwardFor(signal: RunSignal, stdinIsTTY = Boolean(process.stdin.isTTY)): NodeJS.Signals | null {
  return signal === 'SIGTERM' || !stdinIsTTY ? 'SIGINT' : null;
}

/** Stop the children, mark the run interrupted, release the lock and report the end. */
export async function handleInterrupt(params: {
  signal: RunSignal;
  record: MigrationRecord | undefined;
  save: (record: MigrationRecord) => Promise<void>;
  release: () => Promise<void>;
  events: RunEvents;
  logDir: string;
  forward: NodeJS.Signals | null;
  timeoutMs: number;
  /**
   * Start the app again when the interrupted phase left it stopped and the server untouched
   * (archive's stop, copy and verify-archive). Returns whether it is running again.
   */
  restart?: (phase: string) => Promise<boolean>;
}): Promise<RunOutcome> {
  const { stillRunning } = await stopChildren({ forward: params.forward, timeoutMs: params.timeoutMs });
  if (stillRunning > 0) console.error(chalk.yellow(`  ${stillRunning} child ${stillRunning === 1 ? 'process' : 'processes'} didn't stop within ${params.timeoutMs / 1000}s and ${stillRunning === 1 ? 'was' : 'were'} killed.`));
  const record = params.record;
  const phase = (record?.details['inProgressPhase'] as string | undefined) ?? null;
  const appRestarted = record && record.status === 'running' && phase && params.restart ? await params.restart(phase) : false;
  let saveError: string | null = null;
  if (record && record.status === 'running') {
    record.status = 'interrupted';
    try {
      await params.save(record);
    } catch (err) {
      // The stored record still says running, which a resume also picks up; keep the object in step with it.
      record.status = 'running';
      saveError = String(err);
      console.error(chalk.red(`  Couldn't mark the run interrupted: ${saveError}`));
    }
  }
  await params.release();
  // A record that is running, failed or interrupted is one `--resume` picks up again.
  const resumable = Boolean(record && ACTIVE_MIGRATION_STATUSES.has(record.status));
  const during = resumable && phase ? ` during ${phase}` : '';
  const unsaved = saveError ? `; the run is still recorded as running: couldn't save it as interrupted (${saveError})` : '';
  const outcome: RunOutcome = {
    status: 'interrupted',
    phase: resumable ? phase : null,
    message: `Interrupted by ${params.signal}${during}${unsaved}`,
    resumable,
    appRestarted,
    exitCode: params.signal === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM,
  };
  endRun(params.events, outcome, params.logDir);
  return outcome;
}

export function resetRunSignalsForTests(): void {
  children.clear();
  setInterrupting(false);
}
