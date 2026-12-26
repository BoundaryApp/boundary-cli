import fs from 'fs-extra';
import { existsSync } from 'fs';
import { join, resolve, sep } from 'path';
import { getUserConfigDir, getWorkspaceConfigPaths, readProjectName } from '../utils/paths';

export interface WorkspaceEntry {
  path: string;
  project: string;
  /** ISO timestamp of the last CLI run in this workspace. */
  lastSeen: string;
}

function workspacesFile(): string {
  return join(getUserConfigDir(), 'workspaces.json');
}

export function readWorkspaces(): WorkspaceEntry[] {
  const file = workspacesFile();
  if (!existsSync(file)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || !Array.isArray(parsed.workspaces)) {
      throw new Error('expected { "workspaces": [...] }');
    }
    return parsed.workspaces as WorkspaceEntry[];
  } catch (error) {
    throw new Error(
      `Failed to read workspace list ${file}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Upsert `root` into the user-level workspace list. No-op without infra config. */
export function registerWorkspace(root: string, now: Date = new Date()): void {
  const abs = resolve(root);
  if (!getWorkspaceConfigPaths(abs).some((p) => existsSync(p))) {
    return;
  }
  const entry: WorkspaceEntry = {
    path: abs,
    project: readProjectName(abs),
    lastSeen: now.toISOString(),
  };
  const others = readWorkspaces().filter((w) => w.path !== abs);
  writeWorkspaces([...others, entry]);
}

/**
 * Remove `dir` and every workspace inside it from the list, as a throwaway test run does when it
 * is finished with its workspaces. Returns how many entries were removed.
 */
export function forgetWorkspaces(dir: string): number {
  if (!existsSync(workspacesFile())) return 0;
  const abs = resolve(dir);
  const entries = readWorkspaces();
  const kept = entries.filter((w) => w.path !== abs && !w.path.startsWith(abs + sep));
  if (kept.length !== entries.length) writeWorkspaces(kept);
  return entries.length - kept.length;
}

function writeWorkspaces(workspaces: WorkspaceEntry[]): void {
  const file = workspacesFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.ensureDirSync(getUserConfigDir());
  fs.writeFileSync(tmp, JSON.stringify({ workspaces }, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** A listed workspace that can't be used, and how to fix the list. */
export interface WorkspaceProblem {
  workspace?: string;
  project?: string;
  message: string;
  fix: string;
}

/**
 * The listed workspaces that still exist under the project name they were listed with. The
 * others, and an unreadable list, are returned as problems; entries are never removed.
 */
export function resolveListedWorkspaces(): { workspaces: Array<{ root: string; project: string }>; problems: WorkspaceProblem[] } {
  const file = workspacesFile();
  const problems: WorkspaceProblem[] = [];
  const workspaces: Array<{ root: string; project: string }> = [];
  let entries: WorkspaceEntry[] = [];
  try {
    entries = readWorkspaces();
  } catch (e) {
    problems.push({
      message: e instanceof Error ? e.message : String(e),
      fix: `Fix or delete ${file}; any boundary-cli command run in a workspace adds it back.`,
    });
  }
  for (const w of entries) {
    if (!existsSync(w.path)) {
      problems.push({
        workspace: w.path, project: w.project,
        message: `Workspace ${w.path} (${w.project}) no longer exists.`,
        fix: `Remove its entry from ${file}.`,
      });
      continue;
    }
    let current: string;
    try {
      current = readProjectName(w.path);
    } catch (e) {
      problems.push({
        workspace: w.path, project: w.project,
        message: `Could not read the project name of ${w.path}: ${e instanceof Error ? e.message : String(e)}`,
        fix: `Fix its infra.json, or remove its entry from ${file}.`,
      });
      continue;
    }
    if (current !== w.project) {
      problems.push({
        workspace: w.path, project: w.project,
        message: `Workspace ${w.path} is now project "${current}", not "${w.project}".`,
        fix: `Edit or remove its entry in ${file}.`,
      });
      continue;
    }
    workspaces.push({ root: w.path, project: w.project });
  }
  return { workspaces, problems };
}
