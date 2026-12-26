import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { childStdout } from './json-output';
import { trackChild } from './run-signals';

const execFileAsync = promisify(execFile);

export interface LocalRunOptions {
  cwd?: string | undefined;
  /** Merged over process.env. */
  env?: Record<string, string> | undefined;
  /** Kill the command after this many milliseconds (localExec only). */
  timeoutMs?: number | undefined;
}

function mergedEnv(env: Record<string, string> | undefined): NodeJS.ProcessEnv {
  return env ? { ...process.env, ...env } : process.env;
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) {
    return `exit code ${code}`;
  }
  return signal ? `signal ${signal}` : 'unknown failure';
}

/**
 * Run a local command with inherited stdio. Resolves on exit code 0; rejects otherwise.
 */
export async function localSpawn(
  command: string,
  args: string[],
  opts: LocalRunOptions = {}
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: mergedEnv(opts.env),
      stdio: ['inherit', childStdout(), 'inherit'],
    });
    trackChild(child);
    child.on('error', (err) => {
      reject(new Error(`Failed to start ${command}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Local command failed (${command}): ${describeExit(code, signal)}`));
    });
  });
}

/**
 * Run a local command and capture stdout. Rejects on non-zero exit.
 */
export async function localExec(
  command: string,
  args: string[],
  opts: LocalRunOptions = {}
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: opts.cwd,
      env: mergedEnv(opts.env),
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    });
    return stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Local command failed (${command} ${args.join(' ')}): ${msg}`);
  }
}

/**
 * Start a local command whose stdout is consumed by the caller (stderr inherited).
 * `done` resolves on exit code 0 and rejects otherwise.
 */
export function localSpawnStdout(
  command: string,
  args: string[],
  opts: LocalRunOptions = {}
): { stdout: NodeJS.ReadableStream; done: Promise<void> } {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: mergedEnv(opts.env),
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  trackChild(child);
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (err) => {
      reject(new Error(`Failed to start ${command}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Local command failed (${command}): ${describeExit(code, signal)}`));
    });
  });
  return { stdout: child.stdout, done };
}
