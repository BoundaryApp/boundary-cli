import fs from 'fs-extra';
import path from 'path';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { applyEnvPlaceholders, getEnvValue } from './user-data-substitution';
import { resolveGithubCloneAppDir, type UserDataSpec } from './user-data-assembler';
import { resolveWorkspaceSource, UserDataFilesError } from './user-data-files';
import { GithubDeploymentConfigSchema } from './github-deployment';

/** Per-script limit for `boundary-cli update` ephemeral uploads. */
export const MAX_UPDATE_SCRIPT_BYTES = 1 * 1024 * 1024;

const SyncFilesStepSchema = z.object({ builtin: z.literal('sync-files') }).strict();

const ShipImageBuildSchema = z
  .object({
    /**
     * "worktree" (default) builds the files on disk. "git" builds a clean
     * `git archive` of `ref`, so untracked files can never reach the image.
     */
    from: z.enum(['worktree', 'git']).optional(),
    /** Git ref to export when `from` is "git" (default HEAD). */
    ref: z.string().min(1).optional(),
    /** Build context, relative to the workspace root (default "."). */
    context: z.string().min(1).optional(),
    /** Dockerfile path, relative to the workspace root. */
    dockerfile: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
    args: z.record(z.string(), z.string()).optional(),
    /** Context-relative paths the secrets preflight should let through. */
    allow_secret_files: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine((build) => build.ref === undefined || build.from === 'git', {
    message: '"ref" requires "from": "git"',
    path: ['ref'],
  });

const ShipImageStepSchema = z
  .object({
    builtin: z.literal('ship-image'),
    /** Local image reference, e.g. "myapp:latest". Loaded on the server under the same name. */
    image: z.string().min(1),
    /** Build locally before shipping. `true` builds the workspace root with its Dockerfile. */
    build: z.union([z.literal(true), ShipImageBuildSchema]).optional(),
    /** Target platform (e.g. "linux/amd64"). Default: probed from the server's Docker daemon. */
    platform: z.string().min(1).optional(),
    /** Transfer method. "auto" uses `docker pussh` when installed, otherwise save/load over SSH. */
    method: z.enum(['auto', 'save-load', 'pussh']).optional(),
  })
  .strict();

/** Extra environment for script / run / local steps. BOUNDARY_* names are reserved. */
const StepEnvSchema = z.record(
  z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'env names must be valid shell variable names')
    .refine((name) => !name.startsWith('BOUNDARY_'), 'BOUNDARY_* env names are reserved'),
  z.string()
);

const ScriptStepSchema = z
  .object({ script: z.string().min(1), env: StepEnvSchema.optional() })
  .strict();
const RunStepSchema = z.object({ run: z.string().min(1), env: StepEnvSchema.optional() }).strict();
const LocalStepSchema = z
  .object({ local: z.string().min(1), env: StepEnvSchema.optional() })
  .strict();

export const UpdateStepSchema = z.union([
  SyncFilesStepSchema,
  ShipImageStepSchema,
  ScriptStepSchema,
  RunStepSchema,
  LocalStepSchema,
]);

const WorkdirObjectSchema = z.object({ relative_to: z.literal('github-clone') }).strict();

export const LifecycleUpdateSchema = z.object({
  workdir: z.union([WorkdirObjectSchema, z.string().min(1)]),
  steps: z.array(UpdateStepSchema).min(1),
  github_deployment: GithubDeploymentConfigSchema.optional(),
  /** TCP ports this update's processes listen on; checked against other projects on the server. */
  ports: z.array(z.number().int().min(1).max(65535)).optional(),
});

export type UpdateStep = z.infer<typeof UpdateStepSchema>;
export type ShipImageStep = z.infer<typeof ShipImageStepSchema>;
export type LifecycleUpdate = z.infer<typeof LifecycleUpdateSchema>;

/** Absolute server path, normalised without a trailing slash. Paths with `..`, `.` or spaces are refused. */
const ServerPathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9._@+/-]*$/, 'must be an absolute path of letters, digits and ._@+-/')
  .transform((p) => (p.length > 1 ? p.replace(/\/+$/, '') : p))
  .refine((p) => p !== '/' && !p.split('/').some((seg) => seg === '.' || seg === '..'), {
    message: 'must not be / or contain . or .. segments',
  });

export const DOCKER_VOLUME_PREFIX = 'docker-volume:';

/** `docker-volume:<name>`: a Docker volume's data, resolved on the server by `boundary-cli migrate`. */
const DockerVolumeRefSchema = z
  .string()
  .regex(/^docker-volume:[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'must be docker-volume:<name> with letters, digits and _.-');

/** Picked by prefix rather than z.union, so the error is about the form the user wrote. */
const DataPathSchema = z.string().transform((p, ctx) => {
  const result = (isDockerVolumeRef(p) ? DockerVolumeRefSchema : ServerPathSchema).safeParse(p);
  if (result.success) return result.data;
  for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', message: issue.message });
  return z.NEVER;
});

export function isDockerVolumeRef(p: string): boolean {
  return p.startsWith(DOCKER_VOLUME_PREFIX);
}

export function dockerVolumeName(ref: string): string {
  return ref.slice(DOCKER_VOLUME_PREFIX.length);
}

/** The directory name a move path gets on the volume: a Docker volume's name, else the basename. */
export function moveTargetName(p: string): string {
  if (isDockerVolumeRef(p)) return dockerVolumeName(p);
  const parts = p.split('/');
  const base = parts.pop()!;
  return base === '_data' && parts.length > 1 ? parts.pop()! : base;
}

/** `infrastructure.lifecycle.migrate`: what `boundary-cli migrate` needs beyond the target infra. */
export const LifecycleMigrateSchema = z
  .object({
    workdir: z.union([WorkdirObjectSchema, z.string().min(1)]).optional(),
    data_paths: z.array(DataPathSchema).default([]),
    move_to_volume: z.array(DataPathSchema).default([]),
    stop: z.array(UpdateStepSchema).default([]),
    start: z.array(UpdateStepSchema).default([]),
    verify: z.array(UpdateStepSchema).default([]),
  })
  .strict()
  .superRefine((m, ctx) => {
    for (const p of m.move_to_volume) {
      if (!m.data_paths.includes(p)) {
        ctx.addIssue({ code: 'custom', path: ['move_to_volume'], message: `${p} is not listed in data_paths` });
      }
    }
    const names = new Map<string, string>();
    for (const p of m.move_to_volume) {
      const name = moveTargetName(p);
      const prev = names.get(name);
      if (prev) {
        ctx.addIssue({
          code: 'custom',
          path: ['move_to_volume'],
          message: `${prev} and ${p} would both land at <mount_directory>/${name}`,
        });
      }
      names.set(name, p);
    }
    for (const a of m.data_paths) {
      for (const b of m.data_paths) {
        if (a !== b && !isDockerVolumeRef(a) && b.startsWith(`${a}/`)) {
          ctx.addIssue({ code: 'custom', path: ['data_paths'], message: `${b} is inside ${a}` });
        }
      }
    }
  });

export type LifecycleMigrate = z.infer<typeof LifecycleMigrateSchema>;

/** Read `infrastructure.lifecycle.migrate`; an absent block parses to the defaults. */
export function extractLifecycleMigrateFromConfig(config: unknown): LifecycleMigrate {
  const infra = (config as Record<string, unknown> | null)?.['infrastructure'] as
    | Record<string, unknown>
    | undefined;
  const lifecycle = infra?.['lifecycle'] as Record<string, unknown> | undefined;
  return LifecycleMigrateSchema.parse(lifecycle?.['migrate'] ?? {});
}

/** `infrastructure.lifecycle.archive`: where `boundary-cli archive` stores archives and what else it keeps. */
export const LifecycleArchiveSchema = z
  .object({
    store: z
      .object({ type: z.literal('local'), path: z.string().min(1).optional() })
      .strict()
      .default({ type: 'local' }),
    /** Files and directories that aren't application data but are needed to run it again. */
    extra_paths: z.array(ServerPathSchema).default([]),
    encrypt_to: z.string().min(1).optional(),
  })
  .strict();

export type LifecycleArchive = z.infer<typeof LifecycleArchiveSchema>;

/** Read `infrastructure.lifecycle.archive`; an absent block parses to the defaults. */
export function extractLifecycleArchiveFromConfig(config: unknown): LifecycleArchive {
  const infra = (config as Record<string, unknown> | null)?.['infrastructure'] as
    | Record<string, unknown>
    | undefined;
  const lifecycle = infra?.['lifecycle'] as Record<string, unknown> | undefined;
  return LifecycleArchiveSchema.parse(lifecycle?.['archive'] ?? {});
}

export class LifecycleUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LifecycleUpdateError';
  }
}

export function parseLifecycleUpdate(raw: unknown): LifecycleUpdate {
  return LifecycleUpdateSchema.parse(raw);
}

/** Read `infrastructure.lifecycle.update` from a loaded infra config object. */
export function extractLifecycleUpdateFromConfig(config: unknown): LifecycleUpdate | null {
  if (!config || typeof config !== 'object') {
    return null;
  }
  const root = config as Record<string, unknown>;
  const infra = root['infrastructure'] as Record<string, unknown> | undefined;
  const lifecycle = infra?.['lifecycle'] as Record<string, unknown> | undefined;
  const update = lifecycle?.['update'];
  if (update === undefined || update === null) {
    return null;
  }
  return parseLifecycleUpdate(update);
}

/**
 * Resolve remote working directory for update steps.
 */
export function resolveUpdateWorkdir(params: {
  workdir: LifecycleUpdate['workdir'];
  envVars: Record<string, string>;
  userDataOptions?: UserDataSpec['options'] | undefined;
}): string {
  const { workdir, envVars, userDataOptions } = params;

  if (typeof workdir === 'object' && workdir.relative_to === 'github-clone') {
    const sudo =
      getEnvValue(envVars, 'sudo_username') || getEnvValue(envVars, 'SUDO_USERNAME');
    if (!sudo) {
      throw new LifecycleUpdateError(
        'workdir.relative_to "github-clone" requires sudo_username in .env.user_data'
      );
    }
    const appRel = resolveGithubCloneAppDir(userDataOptions ?? {}).replace(/^\/+|\/+$/g, '');
    return `/home/${sudo}/${appRel}`;
  }

  const expanded = applyEnvPlaceholders(String(workdir), envVars).trim();
  if (!expanded) {
    throw new LifecycleUpdateError('workdir is empty after env substitution');
  }
  if (path.posix.isAbsolute(expanded)) {
    return expanded;
  }

  const sudo =
    getEnvValue(envVars, 'sudo_username') || getEnvValue(envVars, 'SUDO_USERNAME');
  if (!sudo) {
    throw new LifecycleUpdateError(
      `Relative workdir "${workdir}" requires sudo_username in .env.user_data (or use an absolute path)`
    );
  }
  const rel = expanded.replace(/^\/+|\/+$/g, '');
  return `/home/${sudo}/${rel}`;
}

/**
 * Resolve a local update script under the workspace and enforce size limit.
 */
export async function resolveUpdateScriptPath(
  workspaceRoot: string,
  script: string
): Promise<{ sourcePath: string; size: number }> {
  let sourcePath: string;
  try {
    sourcePath = await resolveWorkspaceSource(workspaceRoot, script);
  } catch (err) {
    if (err instanceof UserDataFilesError) {
      throw new LifecycleUpdateError(err.message);
    }
    throw err;
  }

  const stat = await fs.stat(sourcePath);
  if (stat.size > MAX_UPDATE_SCRIPT_BYTES) {
    throw new LifecycleUpdateError(
      `Update script exceeds ${MAX_UPDATE_SCRIPT_BYTES} bytes (${stat.size} bytes): ${script}`
    );
  }

  return { sourcePath, size: stat.size };
}

/** Build a unique remote temp path under /tmp for an ephemeral update script. */
export function buildRemoteTempScriptPath(environment: string): string {
  const safeEnv = environment.replace(/[^a-zA-Z0-9_-]/g, '_');
  const nonce = randomBytes(8).toString('hex');
  return `/tmp/boundary-update-${safeEnv}-${nonce}.sh`;
}

export function describeUpdateStep(step: UpdateStep): string {
  if ('builtin' in step) {
    if (step.builtin === 'ship-image') {
      return `builtin: ship-image (${step.image})`;
    }
    return `builtin: ${step.builtin}`;
  }
  if ('script' in step) {
    return `script: ${step.script}`;
  }
  if ('local' in step) {
    return `local: ${step.local}`;
  }
  return `run: ${step.run}`;
}

/**
 * Environment for remote `script` and `run` steps: which deployment is being updated,
 * plus the step's own `env`.
 */
export function buildRemoteStepEnv(params: {
  environment: string;
  provider: string;
  project: string;
  workdir: string;
  stepEnv?: Record<string, string> | undefined;
  /** Commit recorded by github_deployment, when configured. */
  deploySha?: string | undefined;
  /** BOUNDARY_PROJECT_DIR_* for the projects registered on the server. */
  projectDirs?: Record<string, string> | undefined;
}): Record<string, string> {
  return {
    ...params.stepEnv,
    BOUNDARY_ENV: params.environment,
    BOUNDARY_PROVIDER: params.provider,
    BOUNDARY_PROJECT: params.project,
    BOUNDARY_WORKDIR: params.workdir,
    ...(params.deploySha ? { BOUNDARY_DEPLOY_SHA: params.deploySha } : {}),
    ...params.projectDirs,
  };
}

/**
 * Last line of a remote command's stdout. The login shell's startup files may
 * print before the command runs (e.g. a fish greeting on older boundary hosts).
 */
export function lastOutputLine(stdout: string): string {
  return stdout.trim().split('\n').pop()!.trim();
}

/** `export K='v' ...` for a remote shell; names are validated by the step schema. */
export function formatRemoteEnvExport(
  env: Record<string, string>,
  quote: (value: string) => string
): string {
  const assignments = Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`);
  return assignments.length > 0 ? `export ${assignments.join(' ')}` : '';
}

/**
 * Environment for `local` steps: the SSH target boundary resolved, so local
 * scripts don't need to duplicate host/user config.
 */
export function buildLocalStepEnv(params: {
  host: string;
  user: string;
  identity?: string | undefined;
  sshWrapperPath: string;
  workdir: string;
  environment: string;
  provider: string;
  project: string;
  workspaceRoot: string;
  /** Commit recorded by github_deployment, when configured. */
  deploySha?: string | undefined;
  /** BOUNDARY_PROJECT_DIR_* for the projects registered on the server. */
  projectDirs?: Record<string, string> | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {
    BOUNDARY_HOST: params.host,
    BOUNDARY_USER: params.user,
    BOUNDARY_SSH_TARGET: `${params.user}@${params.host}`,
    BOUNDARY_SSH: params.sshWrapperPath,
    BOUNDARY_WORKDIR: params.workdir,
    BOUNDARY_ENV: params.environment,
    BOUNDARY_PROVIDER: params.provider,
    BOUNDARY_PROJECT: params.project,
    BOUNDARY_WORKSPACE: params.workspaceRoot,
  };
  if (params.identity) {
    env['BOUNDARY_SSH_IDENTITY'] = params.identity;
  }
  if (params.deploySha) {
    env['BOUNDARY_DEPLOY_SHA'] = params.deploySha;
  }
  return { ...env, ...params.projectDirs };
}
