/**
 * JSON mode for commands whose stdout a parent process reads as JSON (`archive --json`,
 * `restore --json`, `archives --json`, `projects --json`, `destroy --json`, `snapshots --json`). Everything that would reach stdout, including
 * `console.log`, the logger and child processes started through `childStdout()`, goes to
 * stderr instead, and only `emitJson` writes to the real stdout.
 */
import { routeLogsToStderr } from './logger';
import { commandName } from './local-state-argv';

type Write = NodeJS.WriteStream['write'];

let active: { stdout: NodeJS.WriteStream; original: Write } | null = null;

export function enterJsonMode(io: { stdout: NodeJS.WriteStream; stderr: NodeJS.WriteStream } = { stdout: process.stdout, stderr: process.stderr }): void {
  if (active) return;
  const original = io.stdout.write.bind(io.stdout) as Write;
  io.stdout.write = io.stderr.write.bind(io.stderr) as Write;
  active = { stdout: io.stdout, original };
  routeLogsToStderr();
}

export function isJsonMode(): boolean {
  return active !== null;
}

/** Write one JSON value and a newline to the real stdout. */
export function emitJson(value: unknown, opts: { pretty?: boolean } = {}): void {
  const text = `${JSON.stringify(value, null, opts.pretty ? 2 : undefined)}\n`;
  if (active) active.original(text);
  else process.stdout.write(text);
}

/** The stdio entry for a child's stdout: inherited normally, stderr's fd in JSON mode. */
export function childStdout(): 'inherit' | 2 {
  return active ? 2 : 'inherit';
}

export function resetJsonModeForTests(): void {
  if (active) active.stdout.write = active.original;
  active = null;
}

const JSON_COMMANDS = new Set(['archive', 'restore', 'archives', 'projects', 'destroy', 'snapshots']);

/** True when argv runs `archive`, `restore`, `archives`, `projects`, `destroy` or `snapshots` with `--json`. */
export function jsonModeFor(argv: string[]): boolean {
  const name = commandName(argv);
  return name !== undefined && JSON_COMMANDS.has(name) && argv.slice(2).includes('--json');
}
