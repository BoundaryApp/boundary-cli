import { execFile, spawn, spawnSync, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { childStdout } from './json-output';
import { trackChild } from './run-signals';

const execFileTracked = promisify(execFile);

/** execFile, with the child tracked so an archive or restore interrupt can stop it. */
function execFileAsync(command: string, args: string[], options: { encoding: 'utf8'; maxBuffer: number }): Promise<{ stdout: string; stderr: string }> {
  const p = execFileTracked(command, args, options);
  trackChild(p.child);
  return p;
}

export interface SshRemoteOptions {
  /** Path to private key (-i). */
  identity?: string | undefined;
  /** BatchMode=yes by default (no password prompts). */
  batchMode?: boolean | undefined;
  /** ConnectTimeout seconds (default 15). */
  connectTimeout?: number | undefined;
  /** Extra -o options as "Key=Value". */
  extraOptions?: string[] | undefined;
  /**
   * sshSpawn / sshSpawnWithInput only: receive stdout and stderr instead of inheriting them.
   * The handler is responsible for printing them.
   */
  onOutput?: ((stream: 'stdout' | 'stderr', chunk: Buffer) => void) | undefined;
}

/**
 * OpenSSH before 7.3 leaves a backgrounded master's stderr open, so the first command of a run
 * would not finish until the master exited. Returns false for those versions and for an
 * unrecognised `ssh -V`.
 */
export function opensshSupportsMultiplexing(versionText: string): boolean {
  const m = /OpenSSH_(\d+)\.(\d+)/.exec(versionText);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 7 || (major === 7 && minor >= 3);
}

/** How long a master stays up after its last command, in seconds. */
const CONTROL_PERSIST_SECONDS = 60;
/**
 * A unix socket path holds at most 104 bytes on macOS. ssh appends a 17-byte random suffix while
 * it creates the socket, and %C expands to 40 hex characters.
 */
const MAX_CONTROL_DIR_LENGTH = 104 - 1 - 1 - 40 - 17;

let controlDir: string | null | undefined;

function closeControlMasters(dir: string): void {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    spawnSync('ssh', ['-O', 'exit', '-o', `ControlPath=${path.join(dir, name)}`, 'boundary'], {
      stdio: 'ignore',
      timeout: 5000,
    });
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * The folder for this process's control sockets, or null when connections are not reused:
 * on Windows, with BOUNDARY_SSH_MULTIPLEX=0, with an OpenSSH older than 7.3, or when the folder
 * can't be created as a new private folder. The folder is per process, so a later run never
 * reuses a master whose server was deleted and whose IP now belongs to a new server.
 */
function sshControlDir(): string | null {
  if (controlDir !== undefined) return controlDir;
  controlDir = null;
  if (process.platform === 'win32' || process.env['BOUNDARY_SSH_MULTIPLEX'] === '0') return null;
  const version = spawnSync('ssh', ['-V'], { encoding: 'utf8', timeout: 5000 });
  if (!opensshSupportsMultiplexing(`${version.stderr ?? ''}${version.stdout ?? ''}`)) return null;
  const dir = `/tmp/boundary-ssh-${process.getuid?.() ?? 0}-${process.pid}`;
  if (dir.length > MAX_CONTROL_DIR_LENGTH) return null;
  try {
    // Not recursive: an existing folder, possibly made by another user, is never used.
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch {
    return null;
  }
  process.once('exit', () => closeControlMasters(dir));
  controlDir = dir;
  return dir;
}

/** Test hook: forget the cached decision so the next call checks again. */
export function resetSshControlDirForTests(): void {
  controlDir = undefined;
}

/**
 * Build common OpenSSH client args (shared by ssh and scp via -o / -i).
 *
 * Commands to the same user@host share one TCP connection: the first one starts a master, later
 * ones run over its socket, and the master exits when the CLI exits (or after 60 idle seconds).
 * Without this, every step opens a new connection, and servers that rate-limit new SSH
 * connections (Cloudron's firewall, `ufw limit`) drop them partway through a run.
 */
export function buildSshBaseArgs(opts: SshRemoteOptions = {}): string[] {
  const args: string[] = [];
  const batchMode = opts.batchMode !== false;
  if (batchMode) {
    args.push('-o', 'BatchMode=yes');
  }
  const timeout = opts.connectTimeout ?? 15;
  args.push('-o', `ConnectTimeout=${timeout}`);
  // A connection a firewall or a NAT drops mid-command fails after two minutes, not at TCP keepalive's two hours.
  args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8');
  if (opts.identity) {
    args.push('-i', opts.identity);
  }
  for (const opt of opts.extraOptions ?? []) {
    args.push('-o', opt);
  }
  // After extraOptions: ssh keeps the first value given for an option, so a caller can turn this off.
  const dir = sshControlDir();
  if (dir) {
    args.push(
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${dir}/%C`,
      '-o', `ControlPersist=${CONTROL_PERSIST_SECONDS}`
    );
  }
  return args;
}

export function buildRemoteTarget(user: string, host: string, remotePath?: string): string {
  const base = `${user}@${host}`;
  if (remotePath === undefined) {
    return base;
  }
  return `${base}:${remotePath}`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Characters every login shell reads as plain word text. */
const PLAIN_COMMAND = /^[A-Za-z0-9_./:=@%+, -]*$/;

/**
 * sshd hands the command to the user's login shell (fish on hosts built with
 * the fish module, and on some root accounts), so every command boundary sends
 * is run by bash instead. Anything beyond plain words goes base64-encoded: the
 * login shell then parses only letters, digits and a fixed single-quoted
 * wrapper with no quote or backslash inside, so its quoting rules never touch
 * the script. Quoting the script itself for fish and sh at once still failed
 * on a fish root shell (2026-12-12).
 */
export function bashCommand(command: string): string {
  if (PLAIN_COMMAND.test(command)) {
    return `bash -c '${command}'`;
  }
  const encoded = Buffer.from(command, 'utf8').toString('base64');
  return `bash -c 'eval "$(printf %s ${encoded} | base64 -d)"'`;
}

/**
 * Probe SSH connectivity with a no-op remote command.
 */
export async function probeSsh(
  host: string,
  user: string,
  opts: SshRemoteOptions = {}
): Promise<void> {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`, 'true'];
  try {
    await execFileAsync('ssh', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`SSH probe failed for ${user}@${host}: ${msg}`);
  }
}

/**
 * Run a remote command over SSH. Returns combined stdout.
 */
export async function sshExec(
  host: string,
  user: string,
  remoteCommand: string,
  opts: SshRemoteOptions = {}
): Promise<string> {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`, bashCommand(remoteCommand)];
  try {
    const { stdout } = await execFileAsync('ssh', args, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    // execFile's message repeats the whole ssh command line, which is the encoded script.
    const e = err as { code?: unknown; signal?: unknown; stderr?: unknown; message?: string };
    const detail =
      typeof e.code === 'number'
        ? `exit code ${e.code}`
        : typeof e.signal === 'string'
          ? `signal ${e.signal}`
          : (e.message ?? String(err));
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    throw new Error(`SSH command failed on ${user}@${host}: ${detail}${stderr ? `\n${stderr}` : ''}`);
  }
}

function forwardOutput(child: ChildProcess, onOutput: SshRemoteOptions['onOutput']): void {
  if (!onOutput) return;
  child.stdout?.on('data', (chunk: Buffer) => onOutput('stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => onOutput('stderr', chunk));
}

/**
 * Run a remote command over SSH with inherited stdio (for long-running scripts).
 * Resolves on exit code 0; rejects otherwise.
 */
export async function sshSpawn(
  host: string,
  user: string,
  remoteCommand: string,
  opts: SshRemoteOptions = {}
): Promise<void> {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`, bashCommand(remoteCommand)];
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: opts.onOutput ? ['inherit', 'pipe', 'pipe'] : ['inherit', childStdout(), 'inherit'] });
    trackChild(child);
    forwardOutput(child, opts.onOutput);
    child.on('error', (err) => {
      reject(new Error(`SSH spawn failed on ${user}@${host}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail =
        code !== null && code !== undefined
          ? `exit code ${code}`
          : signal
            ? `signal ${signal}`
            : 'unknown failure';
      reject(new Error(`SSH command failed on ${user}@${host}: ${detail}`));
    });
  });
}

/**
 * Run a remote command over SSH and hand its stdout over as a byte stream, for commands that
 * produce data (a tar stream) rather than output to show. `done` resolves on exit 0 and rejects
 * otherwise, with the end of the remote stderr in the message. Consume `stdout` fully, or ssh
 * blocks on a full pipe and `done` never settles.
 */
export function sshStream(
  host: string,
  user: string,
  remoteCommand: string,
  opts: SshRemoteOptions = {}
): { stdout: NodeJS.ReadableStream; done: Promise<void> } {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`, bashCommand(remoteCommand)];
  const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  trackChild(child);
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    opts.onOutput?.('stderr', chunk);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`SSH spawn failed on ${user}@${host}: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = code !== null && code !== undefined ? `exit code ${code}` : signal ? `signal ${signal}` : 'unknown failure';
      const tail = stderr.trim() ? `: ${stderr.trim().split('\n').slice(-5).join('; ')}` : '';
      reject(new Error(`SSH command failed on ${user}@${host}: ${detail}${tail}`));
    });
  });
  // Callers may read the stream first; keep an early rejection from going unhandled meanwhile.
  done.catch(() => undefined);
  return { stdout: child.stdout!, done };
}

/**
 * Run a remote command over SSH, streaming `input` into its stdin.
 * stdout/stderr are inherited. Resolves on exit code 0; rejects otherwise.
 */
export async function sshSpawnWithInput(
  host: string,
  user: string,
  remoteCommand: string,
  input: NodeJS.ReadableStream,
  opts: SshRemoteOptions = {}
): Promise<void> {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`, bashCommand(remoteCommand)];
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: opts.onOutput ? 'pipe' : ['pipe', childStdout(), 'inherit'] });
    trackChild(child);
    forwardOutput(child, opts.onOutput);
    let settled = false;
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(err);
      }
    };
    input.on('error', (err: Error) => {
      fail(new Error(`Input stream failed while piping to ${user}@${host}: ${err.message}`));
    });
    // EPIPE when the remote side exits early; the exit code carries the real error.
    const stdin = child.stdin!;
    stdin.on('error', () => undefined);
    input.pipe(stdin);
    child.on('error', (err) => {
      fail(new Error(`SSH spawn failed on ${user}@${host}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      if (code === 0) {
        resolve();
        return;
      }
      const detail =
        code !== null && code !== undefined
          ? `exit code ${code}`
          : signal
            ? `signal ${signal}`
            : 'unknown failure';
      reject(new Error(`SSH command failed on ${user}@${host}: ${detail}`));
    });
  });
}

/**
 * Shell wrapper that runs `ssh` with boundary's options against a fixed target,
 * so local scripts can do `"$BOUNDARY_SSH" docker ps` without re-deriving them.
 */
export function buildSshWrapperScript(
  host: string,
  user: string,
  opts: SshRemoteOptions = {}
): string {
  const args = [...buildSshBaseArgs(opts), `${user}@${host}`].map(shellSingleQuote);
  return `#!/bin/sh\nexec ssh ${args.join(' ')} "$@"\n`;
}

/**
 * Write a local file to a remote path and apply mode/owner over one connection.
 * The bytes go over ssh stdin rather than scp/SFTP, so output from the login
 * shell's startup files can't corrupt them.
 *
 * When the SSH user can write to the directory, the file is written next to
 * the destination and renamed into place (atomic). Hosts whose boot created
 * the directory as root only allow writing the existing file, so it is
 * received into a private temp file first and then copied over the
 * destination; a dropped connection still can't truncate it.
 */
export function buildPushFileCommand(params: {
  remotePath: string;
  mode: string;
  owner?: string | undefined;
}): string {
  const remoteDir = params.remotePath.includes('/')
    ? params.remotePath.slice(0, params.remotePath.lastIndexOf('/')) || '/'
    : '.';
  const modeQ = shellSingleQuote(params.mode);
  const ownerQ = params.owner ? shellSingleQuote(params.owner) : undefined;
  const finish = (file: string) =>
    `chmod ${modeQ} ${file}${ownerQ ? ` && chown ${ownerQ}:${ownerQ} ${file}` : ''}`;
  return [
    `dir=${shellSingleQuote(remoteDir)}`,
    `dest=${shellSingleQuote(params.remotePath)}`,
    `if ! mkdir -p "$dir"; then`,
    `  echo "boundary-cli: $(id -un) can't create $dir. Create it on the server, owned by $(id -un)." >&2`,
    `  exit 1`,
    `fi`,
    `if [ -w "$dir" ]; then`,
    `  tmp="$dest.boundary-tmp.$$"`,
    `  trap 'rm -f "$tmp"' EXIT`,
    `  cat > "$tmp" && ${finish('"$tmp"')} && mv -f "$tmp" "$dest"`,
    `elif [ -w "$dest" ]; then`,
    `  tmp=$(mktemp) || exit 1`,
    `  trap 'rm -f "$tmp"' EXIT`,
    `  cat > "$tmp" && cat "$tmp" > "$dest" && ${finish('"$dest"')}`,
    `else`,
    `  echo "boundary-cli: $(id -un) can't write $dest: the file isn't writable and $dir doesn't allow creating files. Fix with: sudo chown $(id -un): \\"$dir\\"" >&2`,
    `  exit 1`,
    `fi`,
  ].join('\n');
}

export async function pushFileOverSsh(params: {
  localPath: string;
  host: string;
  user: string;
  remotePath: string;
  mode: string;
  owner?: string | undefined;
  opts?: SshRemoteOptions | undefined;
}): Promise<void> {
  try {
    await sshSpawnWithInput(
      params.host,
      params.user,
      buildPushFileCommand(params),
      fs.createReadStream(params.localPath),
      params.opts
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Upload failed (${params.localPath} → ${params.user}@${params.host}:${params.remotePath}): ${msg}`
    );
  }
}

export { shellSingleQuote as quoteRemotePath };
