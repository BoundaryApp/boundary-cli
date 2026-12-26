/**
 * Per-run log for `boundary-cli migrate`: timed spans, captured SSH and Terraform output, and
 * server state snapshots, written to `.boundary/logs/migrate/<run>/` as each happens so a
 * crash or Ctrl-C still leaves everything up to that point. See docs/MIGRATE_COMMAND.md#logs.
 */
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';

export interface SpanRecord {
  /** Names from the outermost span down, joined with " > ". */
  path: string;
  depth: number;
  /** Start order within the run. */
  seq: number;
  startedAt: string;
  ms: number;
  ok: boolean;
  error?: string;
}

export type OutputStream = 'stdout' | 'stderr';
export type OutputSink = (stream: OutputStream, chunk: Buffer | string) => void;

/** Lines scripts print to open and close a timed sub-span: `@@boundary begin <name>`. */
const MARKER = /^@@boundary (begin|end) (.+)$/;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
export const SECRET_NAME = /(key|token|secret|password|passwd|pass|credential)s?$/i;

/** Values of variables whose names look secret, longest first, for scrubbing. */
export function secretValues(...sources: Array<Record<string, string | undefined>>): string[] {
  const out = new Set<string>();
  for (const env of sources) {
    for (const [name, value] of Object.entries(env)) {
      if (value && value.length >= 8 && SECRET_NAME.test(name)) out.add(value);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

interface OpenSpan {
  name: string;
  started: number;
  startedAt: string;
}

export class MigrationRunLog {
  readonly dir: string;
  readonly spans: SpanRecord[] = [];
  private readonly eventsPath: string;
  private readonly outputPath: string;
  private readonly stack: OpenSpan[] = [];
  private readonly markers = new Map<string, (error?: unknown) => unknown>();
  private lastOutputAt = Date.now();
  private terraformRuns = 0;
  private spanCount = 0;
  private downSince: number | undefined;
  private downMs = 0;

  constructor(
    dir: string,
    private secrets: string[],
    private readonly heartbeatMs = 60_000
  ) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.eventsPath = path.join(dir, 'events.jsonl');
    this.outputPath = path.join(dir, 'output.log');
  }

  /** New run directory under `logsDir/migrate/`, named by start time, environment and mode. */
  static create(logsDir: string, label: string, secrets: string[]): MigrationRunLog {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
    return new MigrationRunLog(path.join(logsDir, 'migrate', `${stamp}-${label}`), secrets);
  }

  /** Scrub these values too, from now on. */
  addSecrets(values: string[]): void {
    this.secrets = [...new Set([...this.secrets, ...values])].sort((a, b) => b.length - a.length);
  }

  scrub(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join('[redacted]');
    return out;
  }

  private append(file: string, text: string): void {
    fs.appendFileSync(file, this.scrub(text), { mode: 0o600 });
  }

  private spanPath(name?: string): string {
    return [...this.stack.map((s) => s.name), ...(name ? [name] : [])].join(' > ');
  }

  event(type: string, data: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ t: new Date().toISOString(), type, span: this.spanPath() || undefined, ...data });
    this.append(this.eventsPath, `${line}\n`);
  }

  /** Write text to output.log only, as one block under a heading. */
  attach(title: string, text: string): void {
    this.append(this.outputPath, `\n===== ${new Date().toISOString()} ${title} =====\n${text.replace(ANSI, '')}\n`);
  }

  /** Open a span; the returned function closes it. Prefer `span()` unless the end isn't a callback. */
  begin(name: string): (error?: unknown) => SpanRecord {
    const open: OpenSpan = { name, started: Date.now(), startedAt: new Date().toISOString() };
    const pathName = this.spanPath(name);
    const depth = this.stack.length;
    const seq = this.spanCount++;
    this.stack.push(open);
    this.event('span.begin', { name: pathName });
    let closed: SpanRecord | undefined;
    return (error?: unknown) => {
      if (closed) return closed;
      const idx = this.stack.lastIndexOf(open);
      if (idx >= 0) this.stack.splice(idx, 1);
      closed = {
        path: pathName,
        depth,
        seq,
        startedAt: open.startedAt,
        ms: Date.now() - open.started,
        ok: error === undefined,
        ...(error !== undefined ? { error: this.scrub(errorMessage(error)) } : {}),
      };
      this.spans.push(closed);
      this.event('span.end', {
        name: pathName,
        ms: closed.ms,
        ok: closed.ok,
        ...(closed.error ? { error: closed.error } : {}),
        ...(error instanceof Error && error.stack ? { stack: this.scrub(error.stack) } : {}),
      });
      return closed;
    };
  }

  /**
   * Run `fn` as a timed span. While it's the innermost span and nothing has printed for
   * `heartbeatMs`, a "still running" line goes to the console and the log, so a hang is visible.
   */
  async span<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const end = this.begin(name);
    const self = this.stack[this.stack.length - 1]!;
    const timer = setInterval(() => {
      if (this.stack[this.stack.length - 1] !== self) return;
      const quiet = Date.now() - this.lastOutputAt;
      if (quiet < this.heartbeatMs) return;
      const elapsed = formatMs(Date.now() - self.started);
      console.log(chalk.gray(`  ... still running ${name} (${elapsed}, no output for ${formatMs(quiet)})`));
      this.event('heartbeat', { name: this.spanPath(), quietMs: quiet });
      this.lastOutputAt = Date.now();
    }, Math.min(this.heartbeatMs, 15_000));
    timer.unref?.();
    try {
      const result = await fn();
      end();
      return result;
    } catch (err) {
      end(err);
      throw err;
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Output handler for a child process: writes each line to output.log with a timestamp and
   * `source`, echoes it to the console unless `echo` is false, and turns `@@boundary` marker
   * lines into sub-spans of the current span.
   */
  sink(source: string, opts: { echo?: boolean } = {}): OutputSink & { flush(): void } {
    const echo = opts.echo !== false;
    const pending: Record<OutputStream, string> = { stdout: '', stderr: '' };
    const emit = (stream: OutputStream, line: string) => {
      this.lastOutputAt = Date.now();
      const marker = MARKER.exec(line.trim());
      if (marker) {
        const [, kind, name] = marker;
        if (kind === 'begin') this.markers.set(name!, this.begin(name!));
        else {
          this.markers.get(name!)?.();
          this.markers.delete(name!);
        }
        return;
      }
      const clean = line.replace(ANSI, '');
      this.append(this.outputPath, `${new Date().toISOString()} [${source}${stream === 'stderr' ? ' !' : ''}] ${clean}\n`);
      if (echo) (stream === 'stderr' ? process.stderr : process.stdout).write(`${line}\n`);
    };
    const handler = ((stream: OutputStream, chunk: Buffer | string) => {
      const text = pending[stream] + chunk.toString();
      const lines = text.split(/\r?\n|\r/);
      pending[stream] = lines.pop() ?? '';
      for (const line of lines) emit(stream, line);
    }) as OutputSink & { flush(): void };
    handler.flush = () => {
      for (const stream of ['stdout', 'stderr'] as const) {
        if (pending[stream]) emit(stream, pending[stream]);
        pending[stream] = '';
      }
      // A script that died between begin and end markers: close those spans as failed.
      for (const end of this.markers.values()) end(new Error('no end marker'));
      this.markers.clear();
    };
    return handler;
  }

  /** Path for the next Terraform debug log (`TF_LOG_PATH`). */
  nextTerraformLogPath(command: string): string {
    this.terraformRuns += 1;
    return path.join(this.dir, `terraform-${String(this.terraformRuns).padStart(2, '0')}-${command}.log`);
  }

  /** Replace secret values in a file another process wrote (Terraform's debug log). */
  scrubFile(file: string): void {
    if (!fs.existsSync(file)) return;
    fs.chmodSync(file, 0o600);
    const text = fs.readFileSync(file, 'utf8');
    const clean = this.scrub(text);
    if (clean !== text) fs.writeFileSync(file, clean);
  }

  /** The app was stopped (stop steps finished). */
  appDown(): void {
    if (this.downSince === undefined) this.downSince = Date.now();
    this.event('app.down');
  }

  /** The app was started again (start steps finished). */
  appUp(): void {
    if (this.downSince !== undefined) this.downMs += Date.now() - this.downSince;
    this.downSince = undefined;
    this.event('app.up');
  }

  /** Time the app has been stopped this run, including a window still open. */
  downtimeMs(): number {
    return this.downMs + (this.downSince !== undefined ? Date.now() - this.downSince : 0);
  }

  /** Durations of top-level spans, by name. */
  topLevelMs(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const s of this.spans) if (s.depth === 0) out[s.path] = (out[s.path] ?? 0) + s.ms;
    return out;
  }

  /** Indented span tree in start order, with durations. */
  summaryLines(maxDepth = 2): string[] {
    return [...this.spans]
      .filter((s) => s.depth <= maxDepth)
      .sort((a, b) => a.seq - b.seq)
      .map((s) => {
        const name = s.path.split(' > ').pop();
        return `${'  '.repeat(s.depth + 1)}${formatMs(s.ms).padStart(8)}  ${name}${s.ok ? '' : '  (failed)'}`;
      });
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
