import fs from 'fs-extra';
import { randomBytes } from 'crypto';
import { join } from 'path';
import type { Provider } from '../types/index';
import { RESOURCE_PREFIX, type Leftover } from '../providers/snapshot-source';
import { getUserConfigDir } from './paths';

export interface SnapshotRunFile {
  runId: string;
  pid: number;
  provider: Provider;
  startedAt: string;
  resources: Leftover[];
}

export function newRunId(): string {
  return randomBytes(4).toString('hex');
}

export function resourceName(runId: string): string {
  return `${RESOURCE_PREFIX}${runId}`;
}

/** The run id in a resource name, or null when the name isn't one of ours. */
export function runIdOf(name: string): string | null {
  if (!name.startsWith(RESOURCE_PREFIX)) return null;
  const id = name.slice(RESOURCE_PREFIX.length);
  return /^[0-9a-f]{8}$/.test(id) ? id : null;
}

export function runsDir(): string {
  return join(getUserConfigDir(), 'snapshot-runs');
}

/** Writes to a temp name and renames, so a reader never sees half a file. */
export function writeRunFile(dir: string, f: SnapshotRunFile): void {
  fs.ensureDirSync(dir);
  const target = join(dir, `${f.runId}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2));
  fs.renameSync(tmp, target);
}

export function removeRunFile(dir: string, runId: string): void {
  fs.removeSync(join(dir, `${runId}.json`));
}

function readRunFile(dir: string, runId: string): SnapshotRunFile | null {
  try {
    const parsed = fs.readJsonSync(join(dir, `${runId}.json`));
    return parsed && Number.isInteger(parsed.pid) && parsed.pid > 0 ? (parsed as SnapshotRunFile) : null;
  } catch {
    return null;
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Leftovers whose run has no file, or whose file's pid isn't alive. */
export function orphaned(
  leftovers: Leftover[],
  dir: string,
  isAlive: (pid: number) => boolean = defaultIsAlive,
): Leftover[] {
  return leftovers.filter((l) => {
    const runId = runIdOf(l.name);
    if (!runId) return true;
    const run = readRunFile(dir, runId);
    return !run || !isAlive(run.pid);
  });
}
