import fs from 'fs-extra';
import path from 'path';
import { applyConfigTemplates, applyVarOverrides } from './config-template';
import { validateProjectName } from './paths';

export interface ConfigFileOptions {
  /** Workspace root (directory containing infrastructure-config.json). */
  projectRoot?: string;
  /** When set, deep-merge `infra.<environment>.json` (or matching long name) onto the base. */
  environment?: string;
  /**
   * Value for {{project}} placeholders. Defaults to the config's top-level `project`, then the
   * workspace directory name.
   */
  project?: string;
  /**
   * Validate placeholders but return the config with them unresolved. For output that is
   * resolved later per environment, such as the modules `user-data generate` writes.
   */
  keepPlaceholders?: boolean;
  /**
   * Per-run `vars` values (`--var name=value`). They win over infra.json and infra.<env>.json.
   * Each name must already be defined in the merged `vars`.
   */
  varOverrides?: Record<string, string> | undefined;
}

export interface InfrastructureConfigResult {
  filePath: string;
  overridePath?: string;
  config: any;
}

/**
 * Deep-merge override onto base.
 * - Plain objects merge recursively
 * - Arrays and primitives from override replace base
 */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) {
    return base;
  }
  if (Array.isArray(override)) {
    return override as T;
  }
  if (typeof override !== 'object' || typeof base !== 'object' || base === null || Array.isArray(base)) {
    return override as T;
  }

  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    if (value === undefined) {
      continue;
    }
    const existing = result[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

async function readJsonConfig(configPath: string): Promise<any> {
  try {
    const configContent = await fs.readFile(configPath, 'utf-8');
    return JSON.parse(configContent);
  } catch (error) {
    throw new Error(
      `Failed to parse configuration file ${configPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function overrideCandidates(projectRoot: string, environment: string): string[] {
  return [
    path.join(projectRoot, `infra.${environment}.json`),
    path.join(projectRoot, `infrastructure-config.${environment}.json`),
  ];
}

/**
 * Environment names that have an override file in the workspace root
 * (infra.<env>.json / infrastructure-config.<env>.json).
 */
export async function listEnvironmentOverrides(projectRoot: string): Promise<string[]> {
  if (!(await fs.pathExists(projectRoot))) {
    return [];
  }
  const names = new Set<string>();
  for (const entry of await fs.readdir(projectRoot)) {
    const match = /^(?:infra|infrastructure-config)\.(.+)\.json$/.exec(entry);
    if (match?.[1]) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

/**
 * Find and load infrastructure configuration from the workspace root.
 * Supports both infrastructure-config.json and infra.json.
 * Optional per-environment override: infra.<env>.json / infrastructure-config.<env>.json.
 * `varOverrides` then replace `vars` values, and `{{environment}}`, `{{project}}` and
 * `{{vars.<name>}}` placeholders are resolved after merging, unless `keepPlaceholders` is set.
 */
export async function findInfrastructureConfig(
  options: ConfigFileOptions
): Promise<InfrastructureConfigResult> {
  const { projectRoot, environment } = options;

  if (!projectRoot) {
    throw new Error('Project root is required');
  }

  const configFileNames = ['infra.json', 'infrastructure-config.json'];
  const pathsToCheck = configFileNames.map((fileName) => path.join(projectRoot, fileName));

  let filePath: string | null = null;
  let config: any = null;

  for (const configPath of pathsToCheck) {
    if (await fs.pathExists(configPath)) {
      config = await readJsonConfig(configPath);
      filePath = configPath;
      break;
    }
  }

  if (!filePath || config === null) {
    const searchedPaths = pathsToCheck.map((p) => `  - ${p}`).join('\n');
    throw new Error(`No infrastructure configuration found. Searched paths:\n${searchedPaths}`);
  }

  const configuredProject =
    config?.project === undefined ? undefined : validateProjectName(config.project, filePath);
  const project = options.project ?? configuredProject ?? path.basename(path.resolve(projectRoot));
  const env = environment?.trim() || undefined;

  let overridePath: string | undefined;
  if (env) {
    for (const candidate of overrideCandidates(projectRoot, env)) {
      if (await fs.pathExists(candidate)) {
        const override = await readJsonConfig(candidate);
        if (override?.project !== undefined && override.project !== config?.project) {
          throw new Error(
            `"project" can only be set in ${path.basename(filePath)}, not in ${path.basename(candidate)}: it names the project in every environment.`
          );
        }
        config = deepMerge(config, override);
        overridePath = candidate;
        break;
      }
    }
  }

  if (options.varOverrides && Object.keys(options.varOverrides).length > 0) {
    config = applyVarOverrides(config, options.varOverrides);
  }

  try {
    const resolved = applyConfigTemplates(config, { project, environment: env });
    if (!options.keepPlaceholders) {
      config = resolved;
    }
  } catch (error) {
    const source = overridePath ? `${filePath} + ${overridePath}` : filePath;
    throw new Error(
      `Invalid placeholder in ${source}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return overridePath ? { filePath, overridePath, config } : { filePath, config };
}

/**
 * Get the preferred config file name for new configurations
 */
export function getPreferredConfigFileName(): string {
  return 'infra.json';
}
