import fs from 'fs-extra';
import path from 'path';
import zlib from 'zlib';
import { z } from 'zod';
import { applyEnvPlaceholders, getEnvValue } from './user-data-substitution';
import { MODULE_END, CUSTOM_END } from './user-data-assembler';

export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_TOTAL_BYTES = 128 * 1024;
export const WARN_SCRIPT_BYTES = 24 * 1024;
export const HETZNER_GZIP_LIMIT = 32 * 1024;
/** Per-file limit for `boundary-cli sync-files` (not constrained by cloud-init). */
export const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024;

export const FILES_BEGIN = '# >>> BOUNDARY-FILES BEGIN';
export const FILES_END = '# <<< BOUNDARY-FILES END';

export const UserDataFileEntrySchema = z.object({
  source: z.string().min(1),
  destination: z.string().min(1),
  relative_to: z.literal('github-clone').optional(),
  mode: z
    .string()
    .regex(/^[0-7]{3,4}$/, 'mode must be an octal permission like 0600')
    .optional(),
  owner: z.string().min(1).optional(),
});

export const UserDataFilesSchema = z.array(UserDataFileEntrySchema);

export type UserDataFileEntry = z.infer<typeof UserDataFileEntrySchema>;

export interface ResolvedFileInstall {
  sourcePath: string;
  destination: string;
  mode: string;
  owner?: string | undefined;
  content: Buffer;
  size: number;
}

export interface ApplyUserDataFilesOptions {
  script: string;
  files: unknown;
  workspaceRoot: string;
  envVars: Record<string, string>;
  /** Relative app dir under /home/<user>/ (default app). */
  githubClonePath?: string | undefined;
  /** When set, enforce Hetzner gzip user_data limit after inject. */
  provider?: string | undefined;
}

export interface ApplyUserDataFilesResult {
  script: string;
  fileCount: number;
  totalBytes: number;
  destinations: string[];
  warnings: string[];
}

export class UserDataFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserDataFilesError';
  }
}

export function parseUserDataFiles(raw: unknown): UserDataFileEntry[] {
  return UserDataFilesSchema.parse(raw ?? []);
}

/** Extract files[] from a loaded infra config object (may be undefined). */
export function extractUserDataFilesFromConfig(config: unknown): UserDataFileEntry[] | null {
  if (!config || typeof config !== 'object') {
    return null;
  }
  const root = config as Record<string, unknown>;
  const infra = root['infrastructure'] as Record<string, unknown> | undefined;
  const initialization = infra?.['initialization'] as Record<string, unknown> | undefined;
  const files = initialization?.['files'];
  if (files === undefined || files === null) {
    return null;
  }
  return parseUserDataFiles(files);
}

/**
 * Resolve source to an absolute path that must remain under workspaceRoot.
 */
export async function resolveWorkspaceSource(
  workspaceRoot: string,
  source: string
): Promise<string> {
  const rootReal = await fs.realpath(workspaceRoot);
  const resolved = path.resolve(workspaceRoot, source);

  if (!(await fs.pathExists(resolved))) {
    throw new UserDataFilesError(`Local file not found: ${source}`);
  }

  const sourceReal = await fs.realpath(resolved);
  const relative = path.relative(rootReal, sourceReal);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UserDataFilesError(
      `Local file source escapes workspace root: ${source} (resolved ${sourceReal})`
    );
  }

  const stat = await fs.stat(sourceReal);
  if (!stat.isFile()) {
    throw new UserDataFilesError(`Local file source is not a regular file: ${source}`);
  }

  return sourceReal;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface DestinationContext {
  envVars: Record<string, string>;
  githubClonePath?: string | undefined;
  defaultOwner?: string | undefined;
}

/**
 * Expand destination (and apply relative_to). Returns absolute Unix path.
 */
export function resolveDestination(
  entry: UserDataFileEntry,
  ctx: DestinationContext
): string {
  let dest = applyEnvPlaceholders(entry.destination, ctx.envVars).trim();
  if (!dest) {
    throw new UserDataFilesError(`Empty destination after substitution for source ${entry.source}`);
  }

  if (entry.relative_to === 'github-clone') {
    const sudo =
      ctx.defaultOwner ||
      getEnvValue(ctx.envVars, 'sudo_username') ||
      getEnvValue(ctx.envVars, 'SUDO_USERNAME');
    if (!sudo) {
      throw new UserDataFilesError(
        `relative_to "github-clone" requires sudo_username (set in .env.user_data) for source ${entry.source}`
      );
    }
    const clonePath = (ctx.githubClonePath || 'app').replace(/^\/+|\/+$/g, '');
    if (path.posix.isAbsolute(dest)) {
      throw new UserDataFilesError(
        `destination must be relative when relative_to is "github-clone": ${entry.destination}`
      );
    }
    // Normalize away leading ./
    dest = dest.replace(/^\.\//, '');
    if (dest.includes('..')) {
      throw new UserDataFilesError(
        `destination must not contain "..": ${entry.destination}`
      );
    }
    dest = path.posix.join('/home', sudo, clonePath, dest);
  } else {
    if (!path.posix.isAbsolute(dest) && !dest.startsWith('/')) {
      throw new UserDataFilesError(
        `destination must be an absolute path (or set relative_to: "github-clone"): ${entry.destination}`
      );
    }
    if (dest.includes('..')) {
      throw new UserDataFilesError(`destination must not contain "..": ${entry.destination}`);
    }
  }

  return dest;
}

export function resolveOwner(
  entry: UserDataFileEntry,
  ctx: DestinationContext
): string | undefined {
  if (entry.owner) {
    const expanded = applyEnvPlaceholders(entry.owner, ctx.envVars).trim();
    return expanded || undefined;
  }
  return (
    ctx.defaultOwner ||
    getEnvValue(ctx.envVars, 'sudo_username') ||
    getEnvValue(ctx.envVars, 'SUDO_USERNAME')
  );
}

export function buildFilesInstallSnippet(entries: ResolvedFileInstall[]): string {
  const lines: string[] = [
    FILES_BEGIN,
    'echo "=== Installing Boundary-managed local files ==="',
    // Create a directory and its missing parents, giving only the ones it
    // created to the owner: `sync-files` later needs to write in them, and
    // existing directories (/etc, a home dir) must keep their owner and mode.
    'boundary_files_dir() {',
    '  _bd_dir=$1; _bd_top=',
    '  while [ ! -d "$_bd_dir" ]; do _bd_top=$_bd_dir; _bd_dir=$(dirname "$_bd_dir"); done',
    '  (umask 022 && mkdir -p "$1")',
    '  if [ -n "$_bd_top" ] && [ -n "$2" ]; then chown -R "$2:$2" "$_bd_top"; fi',
    '}',
  ];

  for (const entry of entries) {
    const destQ = shellSingleQuote(entry.destination);
    const dirQ = shellSingleQuote(path.posix.dirname(entry.destination));
    const modeQ = shellSingleQuote(entry.mode);
    const b64 = entry.content.toString('base64');
    lines.push(`boundary_files_dir ${dirQ} ${shellSingleQuote(entry.owner ?? '')}`);
    lines.push(`printf '%s' '${b64}' | base64 -d | tee ${destQ} >/dev/null`);
    if (entry.owner) {
      const ownerQ = shellSingleQuote(entry.owner);
      lines.push(`chown ${ownerQ}:${ownerQ} ${destQ}`);
    }
    lines.push(`chmod ${modeQ} ${destQ}`);
    lines.push(`echo "Installed ${entry.destination} (${entry.size} bytes)"`);
  }

  lines.push('echo "✅ Boundary-managed local files installed"');
  lines.push(FILES_END);
  return lines.join('\n');
}

/**
 * Insert or replace the BOUNDARY-FILES block.
 * Prefer after github-clone module END; else before CUSTOM END; else append.
 */
export function injectFilesSnippet(script: string, snippet: string): string {
  const blockRe = new RegExp(
    `${escapeRegExp(FILES_BEGIN)}[\\s\\S]*?${escapeRegExp(FILES_END)}\\n?`,
    'm'
  );

  if (blockRe.test(script)) {
    return script.replace(blockRe, `${snippet}\n`);
  }

  const ghEnd = MODULE_END('github-clone');
  const ghIdx = script.indexOf(ghEnd);
  if (ghIdx !== -1) {
    const insertAt = ghIdx + ghEnd.length;
    // skip trailing newline once
    const after = script[insertAt] === '\n' ? insertAt + 1 : insertAt;
    return `${script.slice(0, after)}\n${snippet}\n${script.slice(after)}`;
  }

  const customEndIdx = script.indexOf(CUSTOM_END);
  if (customEndIdx !== -1) {
    return `${script.slice(0, customEndIdx)}${snippet}\n${script.slice(customEndIdx)}`;
  }

  const trimmed = script.replace(/\s*$/, '');
  return `${trimmed}\n\n${snippet}\n`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ValidateUserDataFilesOptions {
  files: unknown;
  workspaceRoot: string;
  envVars: Record<string, string>;
  githubClonePath?: string | undefined;
  /** When true, require github-clone path context if any entry uses relative_to. */
  requireGithubCloneForRelative?: boolean | undefined;
  provider?: string | undefined;
  /**
   * false when the files are pushed over SSH (files_delivery "ssh"): the per-file limit is
   * {@link MAX_SYNC_FILE_BYTES} and there is no total limit. Default true (embedded in user_data).
   */
  embedded?: boolean | undefined;
}

export interface ValidateUserDataFilesResult {
  entries: UserDataFileEntry[];
  errors: string[];
  warnings: string[];
  totalBytes: number;
}

/**
 * Validate files[] without mutating a script (reads sources for size checks).
 */
export async function validateUserDataFiles(
  options: ValidateUserDataFilesOptions
): Promise<ValidateUserDataFilesResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  let entries: UserDataFileEntry[] = [];
  let totalBytes = 0;

  try {
    entries = parseUserDataFiles(options.files);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return { entries: [], errors, warnings, totalBytes: 0 };
  }

  if (entries.length === 0) {
    return { entries, errors, warnings, totalBytes: 0 };
  }

  const usesRelative = entries.some((e) => e.relative_to === 'github-clone');
  if (usesRelative && options.requireGithubCloneForRelative !== false) {
    // githubClonePath may still default to "app"; warn if options were never declared
    if (!options.githubClonePath) {
      warnings.push(
        'files[] uses relative_to "github-clone" but initialization.user_data.options.github-clone is unset; defaulting clone path to "app"'
      );
    }
  }

  const ctx: DestinationContext = {
    envVars: options.envVars,
    githubClonePath: options.githubClonePath,
  };

  const embedded = options.embedded !== false;
  const maxFileBytes = embedded ? MAX_FILE_BYTES : MAX_SYNC_FILE_BYTES;

  for (const entry of entries) {
    try {
      const sourcePath = await resolveWorkspaceSource(options.workspaceRoot, entry.source);
      const stat = await fs.stat(sourcePath);
      if (stat.size > maxFileBytes) {
        errors.push(
          `File exceeds ${maxFileBytes} byte limit: ${entry.source} (${stat.size} bytes)`
        );
      }
      totalBytes += stat.size;
      resolveDestination(entry, ctx);
      resolveOwner(entry, ctx);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (embedded && totalBytes > MAX_TOTAL_BYTES) {
    errors.push(
      `Total embedded file content exceeds ${MAX_TOTAL_BYTES} bytes (${totalBytes} bytes)`
    );
  }

  return { entries, errors, warnings, totalBytes };
}

/**
 * Read local files, embed install snippet into the startup script.
 */
export async function applyUserDataFiles(
  options: ApplyUserDataFilesOptions
): Promise<ApplyUserDataFilesResult> {
  const warnings: string[] = [];
  let entries: UserDataFileEntry[];
  try {
    entries = parseUserDataFiles(options.files);
  } catch (err) {
    throw new UserDataFilesError(err instanceof Error ? err.message : String(err));
  }

  if (entries.length === 0) {
    return {
      script: options.script,
      fileCount: 0,
      totalBytes: 0,
      destinations: [],
      warnings,
    };
  }

  const ctx: DestinationContext = {
    envVars: options.envVars,
    githubClonePath: options.githubClonePath,
  };

  const resolved: ResolvedFileInstall[] = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const sourcePath = await resolveWorkspaceSource(options.workspaceRoot, entry.source);
    const content = await fs.readFile(sourcePath);
    if (content.length > MAX_FILE_BYTES) {
      throw new UserDataFilesError(
        `File exceeds ${MAX_FILE_BYTES} byte limit: ${entry.source} (${content.length} bytes)`
      );
    }
    totalBytes += content.length;
    const destination = resolveDestination(entry, ctx);
    const owner = resolveOwner(entry, ctx);
    resolved.push({
      sourcePath,
      destination,
      mode: entry.mode || '0600',
      owner,
      content,
      size: content.length,
    });
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new UserDataFilesError(
      `Total embedded file content exceeds ${MAX_TOTAL_BYTES} bytes (${totalBytes} bytes)`
    );
  }

  const snippet = buildFilesInstallSnippet(resolved);
  const script = injectFilesSnippet(options.script, snippet);

  if (Buffer.byteLength(script, 'utf8') > WARN_SCRIPT_BYTES) {
    warnings.push(
      `user_data script is ${Buffer.byteLength(script, 'utf8')} bytes (warn threshold ${WARN_SCRIPT_BYTES}); provider metadata limits may apply`
    );
  }

  const provider = (options.provider || '').toLowerCase();
  if (provider === 'hetzner' || provider === 'hcloud') {
    const gzipped = zlib.gzipSync(Buffer.from(script, 'utf8'));
    if (gzipped.length > HETZNER_GZIP_LIMIT) {
      throw new UserDataFilesError(
        `Hetzner user_data gzip exceeds ${HETZNER_GZIP_LIMIT} bytes (${gzipped.length} bytes after embedding ${resolved.length} file(s))`
      );
    }
  }

  return {
    script,
    fileCount: resolved.length,
    totalBytes,
    destinations: resolved.map((r) => r.destination),
    warnings,
  };
}

export interface ResolvedSyncFile {
  sourcePath: string;
  destination: string;
  mode: string;
  owner?: string | undefined;
  size: number;
}

export interface ResolveUserDataFilesForSyncOptions {
  files: unknown;
  workspaceRoot: string;
  envVars: Record<string, string>;
  githubClonePath?: string | undefined;
}

/**
 * Resolve initialization.files for `boundary-cli sync-files` (paths + metadata only; no embed).
 * Uses {@link MAX_SYNC_FILE_BYTES} instead of boot-time user_data size caps.
 */
export async function resolveUserDataFilesForSync(
  options: ResolveUserDataFilesForSyncOptions
): Promise<ResolvedSyncFile[]> {
  let entries: UserDataFileEntry[];
  try {
    entries = parseUserDataFiles(options.files);
  } catch (err) {
    throw new UserDataFilesError(err instanceof Error ? err.message : String(err));
  }

  if (entries.length === 0) {
    return [];
  }

  const ctx: DestinationContext = {
    envVars: options.envVars,
    githubClonePath: options.githubClonePath,
  };

  const resolved: ResolvedSyncFile[] = [];

  for (const entry of entries) {
    const sourcePath = await resolveWorkspaceSource(options.workspaceRoot, entry.source);
    const stat = await fs.stat(sourcePath);
    if (stat.size > MAX_SYNC_FILE_BYTES) {
      throw new UserDataFilesError(
        `File exceeds sync limit of ${MAX_SYNC_FILE_BYTES} bytes: ${entry.source} (${stat.size} bytes)`
      );
    }
    const destination = resolveDestination(entry, ctx);
    const owner = resolveOwner(entry, ctx);
    resolved.push({
      sourcePath,
      destination,
      mode: entry.mode || '0600',
      owner,
      size: stat.size,
    });
  }

  return resolved;
}
