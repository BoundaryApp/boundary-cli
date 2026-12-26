import path from 'path';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { sshExec, quoteRemotePath, type SshRemoteOptions } from './ssh-remote';

/**
 * Per-server record of the projects that run `boundary-cli update` there, plus a server-wide
 * update lock.
 */

/** One `<project>.json` per project. Mode 1777, like /tmp: anyone adds, only owners replace. */
export const REGISTRY_DIR = '/var/lib/boundary/projects';
/** Created with mkdir (atomic). /run/lock is 1777 on Ubuntu and cleared on reboot. */
export const LOCK_DIR = '/run/lock/boundary-update';

export const HostProjectEntrySchema = z
  .object({
    project: z.string().min(1),
    attached_to: z.string().min(1).optional(),
    environment: z.string(),
    workdir: z.string().min(1),
    ssh_user: z.string(),
    ports: z.array(z.number().int()).default([]),
    status: z.enum(['running', 'succeeded', 'failed']),
    updated_at: z.string(),
    deploy_sha: z.string().optional(),
  })
  .passthrough();

export type HostProjectEntry = z.infer<typeof HostProjectEntrySchema>;

export interface LockOwner {
  project: string;
  environment: string;
  user: string;
  started_at: string;
  token: string;
  /** Command holding the lock when it isn't `update` (e.g. "migrate"). */
  command?: string | undefined;
}

export class HostRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostRegistryError';
  }
}

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
const fromB64 = (value: string) => Buffer.from(value, 'base64').toString('utf8');

/** Lines boundary prints itself, so login-shell noise before them is ignored. */
function markerLines(stdout: string, prefix: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix));
}

export function buildAcquireLockCommand(owner: LockOwner, breakLock: boolean): string {
  const lock = quoteRemotePath(LOCK_DIR);
  return [
    `lock=${lock}`,
    `if [ ! -d /run/lock ] || [ ! -w /run/lock ]; then echo 'boundary-lock:unavailable'; exit 0; fi`,
    ...(breakLock
      ? [
          `if [ -d "$lock" ]; then`,
          `  echo "boundary-lock:broken $(base64 -w0 "$lock/owner" 2>/dev/null)"`,
          `  rm -rf "$lock" 2>/dev/null`,
          `fi`,
        ]
      : []),
    `if mkdir "$lock" 2>/dev/null; then`,
    `  printf %s ${quoteRemotePath(b64(JSON.stringify(owner)))} | base64 -d > "$lock/owner"`,
    `  echo 'boundary-lock:acquired'`,
    `else`,
    `  echo "boundary-lock:held $(base64 -w0 "$lock/owner" 2>/dev/null)"`,
    `fi`,
  ].join('\n');
}

/** Remove the lock only if it is still ours. */
export function buildReleaseLockCommand(token: string): string {
  const lock = quoteRemotePath(LOCK_DIR);
  return `if grep -q ${quoteRemotePath(`"token":"${token}"`)} ${lock}/owner 2>/dev/null; then rm -rf ${lock}; fi`;
}

export type LockResult =
  | { state: 'acquired'; broken?: LockOwner | undefined }
  | { state: 'held'; owner?: LockOwner | undefined }
  | { state: 'unavailable' };

function parseOwner(encoded: string | undefined): LockOwner | undefined {
  if (!encoded) {
    return undefined;
  }
  try {
    return JSON.parse(fromB64(encoded)) as LockOwner;
  } catch {
    return undefined;
  }
}

export function parseLockOutput(stdout: string): LockResult {
  const lines = markerLines(stdout, 'boundary-lock:');
  const field = (line: string) => line.split(' ')[1];
  const broken = lines.find((l) => l.startsWith('boundary-lock:broken'));
  if (lines.includes('boundary-lock:unavailable')) {
    return { state: 'unavailable' };
  }
  if (lines.includes('boundary-lock:acquired')) {
    return { state: 'acquired', broken: broken ? parseOwner(field(broken)) : undefined };
  }
  const held = lines.find((l) => l.startsWith('boundary-lock:held'));
  if (held) {
    return { state: 'held', owner: parseOwner(field(held)) };
  }
  throw new HostRegistryError(`Unexpected output while taking the update lock: ${stdout.trim() || '(none)'}`);
}

export function describeLockOwner(owner: LockOwner | undefined): string {
  if (!owner) {
    return 'another run (owner unknown)';
  }
  const command = owner.command ? `, ${owner.command}` : '';
  return `${owner.project} (${owner.environment}${command}, as ${owner.user}, since ${owner.started_at})`;
}

/** Create the registry if missing (as root, or with passwordless sudo) and report whether we can write it. */
export function buildReadRegistryCommand(): string {
  const dir = quoteRemotePath(REGISTRY_DIR);
  return [
    `dir=${dir}`,
    `if [ ! -d "$dir" ]; then mkdir -p -m 1777 "$dir" 2>/dev/null || sudo -n install -d -m 1777 "$dir" 2>/dev/null; fi`,
    `if [ -d "$dir" ] && [ -w "$dir" ]; then echo 'boundary-registry:writable'; else echo 'boundary-registry:unwritable'; fi`,
    `if [ -d "$dir" ]; then for f in "$dir"/*.json; do [ -f "$f" ] && echo "boundary-entry:$(base64 -w0 "$f")"; done; fi`,
    `true`,
  ].join('\n');
}

export interface RegistryContents {
  writable: boolean;
  entries: HostProjectEntry[];
  /** Files that didn't parse; reported, not checked. */
  invalid: string[];
}

export function parseRegistryOutput(stdout: string): RegistryContents {
  const state = markerLines(stdout, 'boundary-registry:')[0];
  if (!state) {
    throw new HostRegistryError(`Unexpected output while reading ${REGISTRY_DIR}: ${stdout.trim() || '(none)'}`);
  }
  const entries: HostProjectEntry[] = [];
  const invalid: string[] = [];
  for (const line of markerLines(stdout, 'boundary-entry:')) {
    const raw = fromB64(line.slice('boundary-entry:'.length));
    try {
      entries.push(HostProjectEntrySchema.parse(JSON.parse(raw)));
    } catch {
      invalid.push(raw.slice(0, 80));
    }
  }
  return { writable: state === 'boundary-registry:writable', entries, invalid };
}

export function buildWriteEntryCommand(entry: HostProjectEntry): string {
  const file = quoteRemotePath(path.posix.join(REGISTRY_DIR, `${entry.project}.json`));
  const tmp = quoteRemotePath(path.posix.join(REGISTRY_DIR, `.${entry.project}.json.tmp`));
  return [
    `printf %s ${quoteRemotePath(b64(JSON.stringify(entry)))} | base64 -d > ${tmp}`,
    `chmod 644 ${tmp}`,
    `mv -f ${tmp} ${file}`,
  ].join(' && ');
}

function isWithin(child: string, parent: string): boolean {
  const c = path.posix.normalize(child).replace(/\/+$/, '');
  const p = path.posix.normalize(parent).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

/**
 * Reasons this project can't update next to `others`: overlapping workdirs, shared declared
 * ports, or files synced into another project's workdir.
 */
export function findHostConflicts(params: {
  workdir: string;
  ports: number[];
  others: HostProjectEntry[];
}): string[] {
  const conflicts: string[] = [];
  for (const other of params.others) {
    if (isWithin(params.workdir, other.workdir) || isWithin(other.workdir, params.workdir)) {
      conflicts.push(
        `workdir ${params.workdir} overlaps ${other.project}'s workdir ${other.workdir}`
      );
    }
    const shared = params.ports.filter((port) => other.ports.includes(port));
    if (shared.length > 0) {
      conflicts.push(`port${shared.length > 1 ? 's' : ''} ${shared.join(', ')} already used by ${other.project}`);
    }
  }
  return conflicts;
}

/** Sync destinations that land in another project's workdir. */
export function findSyncConflicts(destinations: string[], others: HostProjectEntry[]): string[] {
  const conflicts: string[] = [];
  for (const destination of destinations) {
    const owner = others.find((other) => isWithin(destination, other.workdir));
    if (owner) {
      conflicts.push(`${destination} is inside ${owner.project}'s workdir ${owner.workdir}`);
    }
  }
  return conflicts;
}

/** Paths `migrate` would move that overlap another project's workdir, in either direction. */
export function findMoveConflicts(paths: string[], others: HostProjectEntry[]): string[] {
  const conflicts: string[] = [];
  for (const p of paths) {
    for (const other of others) {
      if (isWithin(p, other.workdir)) {
        conflicts.push(`${p} is inside ${other.project}'s workdir ${other.workdir}`);
      } else if (isWithin(other.workdir, p)) {
        conflicts.push(`${p} contains ${other.project}'s workdir ${other.workdir}`);
      }
    }
  }
  return conflicts;
}

/** `storefront-api` → `BOUNDARY_PROJECT_DIR_STOREFRONT_API`. */
export function projectDirVarName(project: string): string {
  return `BOUNDARY_PROJECT_DIR_${project.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** BOUNDARY_PROJECT_DIR_<NAME> for every project. Throws when two names map to one variable. */
export function buildProjectDirEnv(projects: Array<{ project: string; workdir: string }>): Record<string, string> {
  const env: Record<string, string> = {};
  const owners: Record<string, string> = {};
  for (const { project, workdir } of projects) {
    const name = projectDirVarName(project);
    if (owners[name] && owners[name] !== project) {
      throw new HostRegistryError(
        `Projects ${owners[name]} and ${project} both map to ${name}. Rename one of them.`
      );
    }
    owners[name] = project;
    env[name] = workdir;
  }
  return env;
}

export interface HostSession {
  /** Registry entries for every other project on the server. */
  others: HostProjectEntry[];
  /** Whether {@link HostSession.record} writes anything. */
  registryWritable: boolean;
  /** Write this project's entry; a no-op when the registry isn't writable. */
  record(entry: HostProjectEntry): Promise<void>;
  /** Release the lock if we hold it. Never throws. */
  release(): Promise<void>;
}

/**
 * Take the server-wide update lock and read the registry. With `required` (attached projects)
 * a missing lock directory or unwritable registry is an error; otherwise each is a warning,
 * because no other project can have registered on that server.
 */
export async function openHostSession(params: {
  host: string;
  user: string;
  sshOpts: SshRemoteOptions;
  project: string;
  environment: string;
  required: boolean;
  breakLock?: boolean | undefined;
  /** Recorded in the lock owner when the command isn't `update`. */
  command?: string | undefined;
  warn: (message: string) => void;
}): Promise<HostSession> {
  const { host, user, sshOpts } = params;
  const token = randomBytes(12).toString('hex');
  const owner: LockOwner = {
    project: params.project,
    environment: params.environment,
    user,
    started_at: new Date().toISOString(),
    token,
    ...(params.command ? { command: params.command } : {}),
  };

  const lock = parseLockOutput(
    await sshExec(host, user, buildAcquireLockCommand(owner, Boolean(params.breakLock)), sshOpts)
  );
  if (lock.state === 'held') {
    throw new HostRegistryError(
      `${host} is being updated by ${describeLockOwner(lock.owner)}. Wait for it to finish, or pass --break-lock if that run is gone.`
    );
  }
  if (lock.state === 'unavailable') {
    if (params.required) {
      throw new HostRegistryError(
        `/run/lock on ${host} isn't writable by ${user}, so boundary-cli can't take the update lock that attached projects need.`
      );
    }
    params.warn(`/run/lock isn't writable by ${user}; updating without the server-wide lock.`);
  }
  if (lock.state === 'acquired' && lock.broken) {
    params.warn(`Broke the update lock held by ${describeLockOwner(lock.broken)}.`);
  }

  const held = lock.state === 'acquired';
  const release = async () => {
    if (!held) {
      return;
    }
    try {
      await sshExec(host, user, buildReleaseLockCommand(token), sshOpts);
    } catch (err) {
      params.warn(
        `Couldn't release the update lock (${err instanceof Error ? err.message : String(err)}). Remove ${LOCK_DIR} on the server, or pass --break-lock next time.`
      );
    }
  };

  try {
    const registry = parseRegistryOutput(await sshExec(host, user, buildReadRegistryCommand(), sshOpts));
    if (!registry.writable) {
      if (params.required) {
        throw new HostRegistryError(
          `${REGISTRY_DIR} on ${host} doesn't exist or isn't writable by ${user}. Create it once on the server with: sudo install -d -m 1777 ${REGISTRY_DIR}`
        );
      }
      params.warn(`${REGISTRY_DIR} isn't writable by ${user}; this update won't be recorded on the server.`);
    }
    for (const bad of registry.invalid) {
      params.warn(`Ignoring an unreadable entry in ${REGISTRY_DIR}: ${bad}`);
    }
    return {
      others: registry.entries.filter((entry) => entry.project !== params.project),
      registryWritable: registry.writable,
      async record(entry) {
        if (registry.writable) {
          await sshExec(host, user, buildWriteEntryCommand(entry), sshOpts);
        }
      },
      release,
    };
  } catch (err) {
    await release();
    throw err;
  }
}
