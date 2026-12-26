import { resolve, dirname, basename, join, isAbsolute } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';
import fs from 'fs-extra';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Get the CLI package root directory (the directory containing package.json).
 * Used for bundled assets (versions.tf, migrations), not infrastructure workspace paths.
 */
export function getProjectRoot(): string {
  // Start from the current file's directory and walk up until we find package.json
  let currentDir = __dirname;

  while (currentDir !== dirname(currentDir)) {
    // Stop at filesystem root
    if (existsSync(resolve(currentDir, 'package.json'))) {
      return currentDir;
    }
    currentDir = dirname(currentDir);
  }

  // Fallback to process.cwd() if we can't find package.json
  return process.cwd();
}

/**
 * Resolve a path relative to the CLI package root
 */
export function resolveFromProjectRoot(relativePath: string): string {
  return resolve(getProjectRoot(), relativePath);
}

/**
 * Get the CLI package root directory (cached version for performance)
 */
let cachedProjectRoot: string | null = null;
export function getProjectRootCached(): string {
  if (cachedProjectRoot === null) {
    cachedProjectRoot = getProjectRoot();
  }
  return cachedProjectRoot;
}

/**
 * Root for config, env files, user_data, and `.boundary/` storage.
 *
 * - If `BOUNDARY_WORKSPACE_ROOT` is set, that path is used (absolute or relative to cwd).
 * - Otherwise uses **`process.cwd()`** (the directory you ran the command from).
 *
 * Does not use the CLI install path — that would point at empty storage under node_modules.
 */
export function getInfrastructureWorkspaceRoot(): string {
  const fromEnv = process.env['BOUNDARY_WORKSPACE_ROOT']?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }
  return resolve(process.cwd());
}

/** Apply CLI `--workspace-root` by setting BOUNDARY_WORKSPACE_ROOT. */
export function setWorkspaceRoot(path: string): void {
  process.env['BOUNDARY_WORKSPACE_ROOT'] = resolve(path);
}

/** Allowed `project` values: they end up in resource labels, hostnames and Terraform strings. */
const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/**
 * Validate a top-level `project` value from infra JSON. Returns it, or throws naming `source`.
 */
export function validateProjectName(value: unknown, source: string): string {
  if (typeof value !== 'string' || !PROJECT_NAME_PATTERN.test(value)) {
    throw new Error(
      `Invalid "project" in ${source}: ${JSON.stringify(value)}. Use 1-63 letters, digits, ".", "_" or "-", starting with a letter or digit.`
    );
  }
  return value;
}

/**
 * Project name for the workspace: the top-level `project` field of the root infra.json /
 * infrastructure-config.json when set, otherwise the workspace directory basename.
 */
export function inferProjectName(): string {
  return readProjectName(getInfrastructureWorkspaceRoot());
}

/** {@link inferProjectName} for any workspace root, e.g. the host project of an attached one. */
export function readProjectName(workspaceRoot: string): string {
  for (const configPath of getWorkspaceConfigPaths(workspaceRoot)) {
    if (!existsSync(configPath)) {
      continue;
    }
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(configPath, 'utf-8'));
    } catch (error) {
      throw new Error(
        `Failed to parse configuration file ${configPath}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const project = (config as Record<string, unknown> | null)?.['project'];
    return project === undefined ? basename(workspaceRoot) : validateProjectName(project, configPath);
  }
  return basename(workspaceRoot);
}

/**
 * User-level config directory: `$XDG_CONFIG_HOME/boundary`, else `~/.config/boundary`.
 * Holds `.env` and `.env.<provider>` files shared by all workspaces. Not created here.
 */
export function getUserConfigDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  // The XDG spec says a relative path is invalid and must be ignored.
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(base, 'boundary');
}

/** `<workspace>/.boundary` — created on first use. */
export function getBoundaryDir(): string {
  const dir = resolve(getInfrastructureWorkspaceRoot(), '.boundary');
  fs.ensureDirSync(dir);
  return dir;
}

/** `<workspace>/.boundary/boundary.db` */
export function getBoundaryDbPath(): string {
  return resolve(getBoundaryDir(), 'boundary.db');
}

/** `<workspace>/.boundary/logs` — created on first use. */
export function getBoundaryLogsDir(): string {
  const dir = resolve(getBoundaryDir(), 'logs');
  fs.ensureDirSync(dir);
  return dir;
}

/** `<workspace>/.boundary/config.json` */
export function getBoundaryConfigPath(): string {
  return resolve(getBoundaryDir(), 'config.json');
}

/**
 * Terraform working directory for an environment/provider pair:
 * `<workspace>/.boundary/<environment>/<provider>`
 */
export function getDeploymentWorkingDir(environment: string, provider: string): string {
  return resolve(getBoundaryDir(), environment, provider);
}

/** Candidate paths for flat root infrastructure config files. */
export function getWorkspaceConfigPaths(root: string = getInfrastructureWorkspaceRoot()): string[] {
  return [
    resolve(root, 'infra.json'),
    resolve(root, 'infrastructure-config.json'),
  ];
}

/**
 * Bundled `versions.tf` for Terraform generation.
 * Prefer package-root copy (dev / full checkout), then `dist/versions.tf` (published install).
 */
export function getBundledVersionsTfPath(): string | null {
  const root = getProjectRootCached();
  const candidates = [
    resolve(root, 'versions.tf'),
    resolve(root, 'dist', 'versions.tf'),
    // When this module is loaded from dist/utils/, sibling dist/versions.tf
    resolve(__dirname, '..', 'versions.tf'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Drizzle SQL migrations folder next to the compiled/runtime db module.
 * Callers typically pass `import.meta.url` of `connection.ts` / `connection.js`.
 */
export function resolveMigrationsDir(fromModuleUrl: string): string {
  const moduleDir = dirname(fileURLToPath(fromModuleUrl));
  return resolve(moduleDir, 'migrations');
}
