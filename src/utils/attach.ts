import fs from 'fs-extra';
import path from 'path';
import { z } from 'zod';
import { findInfrastructureConfig } from './config-loader';
import { getDeploymentWorkingDir, readProjectName, validateProjectName } from './paths';
import { resolvePublicIp } from './ssh-target';
import { getEnvValue, loadUserDataEnvVars } from './user-data-substitution';

/**
 * Top-level `attach_to`: this project runs on the server of another project (the host
 * project) and owns no infrastructure.
 */
export const AttachToSchema = z
  .object({
    /** The host project's name, checked against its workspace. */
    project: z.string(),
    /** Host project's workspace, relative to this workspace. BOUNDARY_HOST_WORKSPACE wins. */
    workspace: z.string().min(1).optional(),
  })
  .strict();

export type AttachTo = z.infer<typeof AttachToSchema>;

export class AttachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachError';
  }
}

/** Settings that configure the server itself, which only the host project may set. */
const HOST_ONLY_SETTINGS: Array<[string, string[]]> = [
  ['infrastructure.compute', ['compute']],
  ['infrastructure.storage', ['storage']],
  ['infrastructure.networking', ['networking']],
  ['infrastructure.initialization.startup_script', ['initialization', 'startup_script']],
];

/**
 * Read and validate `attach_to` from a loaded (merged) infra config. Returns null when absent.
 * Throws when an attached config also sets host-only settings.
 */
export function extractAttachToFromConfig(config: unknown): AttachTo | null {
  if (!config || typeof config !== 'object') {
    return null;
  }
  const root = config as Record<string, unknown>;
  const raw = root['attach_to'];
  if (raw === undefined || raw === null) {
    return null;
  }
  const parsed = AttachToSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `attach_to.${issue.path.join('.')}` : 'attach_to';
    throw new AttachError(`Invalid ${where}: ${issue?.message ?? 'invalid value'}`);
  }
  validateProjectName(parsed.data.project, 'attach_to.project');

  const infra = root['infrastructure'] as Record<string, unknown> | undefined;
  const present = HOST_ONLY_SETTINGS.filter(([, keys]) => {
    let node: unknown = infra;
    for (const key of keys) {
      if (!node || typeof node !== 'object') {
        return false;
      }
      node = (node as Record<string, unknown>)[key];
    }
    return node !== undefined;
  }).map(([label]) => label);
  if (present.length > 0) {
    throw new AttachError(
      `A project with attach_to runs on ${parsed.data.project}'s server and can't set ${present.join(', ')}. Configure the server in ${parsed.data.project}'s infra.json instead.`
    );
  }
  return parsed.data;
}

/** Refuse commands that create or remove infrastructure on an attached project. */
export function assertNotAttached(config: unknown, command: string): void {
  const attach = extractAttachToFromConfig(config);
  if (attach) {
    throw new AttachError(
      `This project is attached to ${attach.project} (attach_to) and owns no infrastructure, so there is nothing to ${command}. Run ${command} in ${attach.project}'s workspace, or use boundary-cli update here.`
    );
  }
}

/**
 * {@link assertNotAttached} on the workspace's merged config for `environment`. A workspace
 * without infra config isn't attached, so that case is left to the command's own checks.
 */
export async function assertWorkspaceNotAttached(
  workspaceRoot: string,
  environment: string,
  command: string
): Promise<void> {
  let config: unknown;
  try {
    ({ config } = await findInfrastructureConfig({ projectRoot: workspaceRoot, environment }));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('No infrastructure configuration found')) {
      return;
    }
    throw err;
  }
  assertNotAttached(config, command);
}

/**
 * The host project's workspace: BOUNDARY_HOST_WORKSPACE (relative to cwd), then
 * `attach_to.workspace` (relative to this workspace). Undefined when neither is set.
 * Throws when the directory is missing or belongs to a different project.
 */
export function findHostWorkspace(attach: AttachTo, workspaceRoot: string): string | undefined {
  const fromEnv = process.env['BOUNDARY_HOST_WORKSPACE']?.trim();
  const hostRoot = fromEnv
    ? path.resolve(fromEnv)
    : attach.workspace
      ? path.resolve(workspaceRoot, attach.workspace)
      : undefined;
  if (!hostRoot) {
    return undefined;
  }
  const source = fromEnv ? 'BOUNDARY_HOST_WORKSPACE' : 'attach_to.workspace';
  if (!fs.existsSync(hostRoot)) {
    throw new AttachError(`Host workspace not found: ${hostRoot} (from ${source}).`);
  }
  const hostProject = readProjectName(hostRoot);
  if (hostProject !== attach.project) {
    throw new AttachError(
      `${hostRoot} (from ${source}) is the workspace of ${hostProject}, not ${attach.project} (attach_to.project).`
    );
  }
  return hostRoot;
}

export interface TargetHost {
  /** Address to SSH to. */
  host: string;
  /** Where the address came from, for output. */
  source: string;
}

/**
 * Resolve the server to update: `--host`, else the Terraform output of the host project's
 * workspace for an attached project, else this workspace's own deployment.
 */
export async function resolveTargetHost(params: {
  environment: string;
  provider: string;
  attach: AttachTo | null;
  hostWorkspace?: string | undefined;
  hostOverride?: string | undefined;
}): Promise<TargetHost> {
  const override = params.hostOverride?.trim();
  if (override) {
    return { host: override, source: '--host' };
  }

  let workingDir: string;
  let source: string;
  if (params.attach) {
    if (!params.hostWorkspace) {
      throw new AttachError(
        `Can't find ${params.attach.project}'s server: set attach_to.workspace or BOUNDARY_HOST_WORKSPACE to its workspace, or pass --host.`
      );
    }
    workingDir = path.join(params.hostWorkspace, '.boundary', params.environment, params.provider);
    source = `${params.attach.project}'s deployment`;
    if (!(await fs.pathExists(workingDir))) {
      throw new AttachError(
        `${params.attach.project} has no ${params.environment}/${params.provider} deployment (${workingDir} not found). Deploy it first, or pass --host.`
      );
    }
  } else {
    workingDir = getDeploymentWorkingDir(params.environment, params.provider);
    source = 'terraform output';
    if (!(await fs.pathExists(workingDir))) {
      throw new Error(
        `Deployment directory not found: ${workingDir}. Run deploy first for this environment/provider.`
      );
    }
  }
  return { host: await resolvePublicIp(workingDir), source };
}

/**
 * An attached project without its own `sudo_username` takes the host project's, so its
 * relative workdir lands next to the host project's. Nothing else is read from the host
 * workspace's `.env.user_data*`, which holds secrets.
 */
export async function withHostSudoUsername(params: {
  envVars: Record<string, string>;
  hostWorkspace: string | undefined;
  hostProject: string;
  environment: string;
  provider: string;
}): Promise<Record<string, string>> {
  const { envVars } = params;
  if (!params.hostWorkspace || getEnvValue(envVars, 'sudo_username') || getEnvValue(envVars, 'SUDO_USERNAME')) {
    return envVars;
  }
  const { envVars: hostVars } = await loadUserDataEnvVars(
    params.hostProject,
    params.environment,
    params.provider,
    params.hostWorkspace
  );
  const sudo = getEnvValue(hostVars, 'sudo_username') || getEnvValue(hostVars, 'SUDO_USERNAME');
  return sudo ? { ...envVars, sudo_username: sudo } : envVars;
}
