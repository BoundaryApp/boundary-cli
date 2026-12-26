import crypto from 'crypto';
import path from 'path';
import { CUSTOM_BEGIN } from './user-data-assembler';
import { pushFileOverSsh, sshExec, quoteRemotePath, type SshRemoteOptions } from './ssh-remote';
import { pickSshUser } from './ssh-target';
import { getEnvValue } from './user-data-substitution';
import {
  applyUserDataFiles,
  resolveUserDataFilesForSync,
  type ResolvedSyncFile,
} from './user-data-files';

/**
 * Delivery of initialization.files at first boot.
 *
 * "ssh" (default): user_data carries only a gate block with the file list (destination, mode,
 * owner). At boot the gate creates a staging directory owned by sudo_username, waits for
 * `boundary-cli deploy` to push the files into it over SSH, then installs them as root and lets the
 * rest of user_data (BOUNDARY-CUSTOM) run.
 *
 * "user_data": the file contents are embedded base64 in user_data (BOUNDARY-FILES block), where
 * the provider's panel and API, the instance metadata endpoint and terraform.tfstate expose them.
 */
export type FilesDelivery = 'ssh' | 'user_data';

export const FILES_GATE_BEGIN = '# >>> BOUNDARY-FILES-GATE BEGIN';
export const FILES_GATE_END = '# <<< BOUNDARY-FILES-GATE END';
/** A line a hand-written script can use to say where the gate goes. */
export const FILES_GATE_PLACEHOLDER = '# BOUNDARY-FILES-GATE';

export const BOOT_STATE_DIR = '/var/lib/boundary';
export const FILES_GATE_TIMEOUT_SECONDS = 1800;

export const USER_DATA_DELIVERY_WARNING =
  'initialization.files_delivery is "user_data": file contents are embedded in user_data, which ' +
  "the provider stores and shows in its panel and API, the instance metadata endpoint " +
  '(169.254.169.254) serves to any process on the server, Docker containers included, and ' +
  'Terraform keeps in terraform.tfstate. Remove files_delivery to push the files over SSH instead.';

export class FilesGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilesGateError';
  }
}

/** Read infrastructure.initialization.files_delivery (default "ssh"). */
export function resolveFilesDelivery(config: unknown): FilesDelivery {
  const root = (config ?? {}) as Record<string, any>;
  const value = root['infrastructure']?.['initialization']?.['files_delivery'];
  if (value === undefined || value === null || value === 'ssh') {
    return 'ssh';
  }
  if (value === 'user_data') {
    return 'user_data';
  }
  throw new FilesGateError(
    `initialization.files_delivery must be "ssh" or "user_data" (got ${JSON.stringify(value)})`
  );
}

export interface BootPaths {
  incoming: string;
  wanted: string;
  ready: string;
  delivered: string;
}

export function bootPaths(stateDir: string = BOOT_STATE_DIR): BootPaths {
  const incoming = path.posix.join(stateDir, 'files-incoming');
  return {
    incoming,
    wanted: path.posix.join(incoming, 'wanted'),
    ready: path.posix.join(incoming, '.ready'),
    delivered: path.posix.join(stateDir, 'files-ready'),
  };
}

/** Name a file is staged under: derived from its destination, so deploy and sync-files agree. */
export function stagedName(destination: string): string {
  return crypto.createHash('sha256').update(destination).digest('hex').slice(0, 16);
}

export interface GateEntry {
  destination: string;
  mode: string;
  owner?: string | undefined;
}

export interface BuildFilesGateOptions {
  entries: GateEntry[];
  /** Owner of the staging directory: the user deploy pushes as (sudo_username). */
  stagingOwner?: string | undefined;
  environment: string;
  stateDir?: string | undefined;
  timeoutSeconds?: number | undefined;
  pollSeconds?: number | undefined;
}

/**
 * The gate block. It ends up in user_data.tftpl, so it uses no `${` (Terraform interpolation)
 * and no `%{` (template directive).
 */
export function buildFilesGateSnippet(options: BuildFilesGateOptions): string {
  const q = quoteRemotePath;
  const p = bootPaths(options.stateDir);
  const timeout = options.timeoutSeconds ?? FILES_GATE_TIMEOUT_SECONDS;
  const poll = options.pollSeconds ?? 5;
  const owner = options.stagingOwner?.trim();
  const lines: string[] = [
    FILES_GATE_BEGIN,
    `echo "=== Waiting for ${options.entries.length} Boundary-managed local file(s) from boundary-cli deploy ==="`,
    'boundary_files_dir() {',
    '  _bd_dir=$1; _bd_top=',
    '  while [ ! -d "$_bd_dir" ]; do _bd_top=$_bd_dir; _bd_dir=$(dirname "$_bd_dir"); done',
    '  (umask 022 && mkdir -p "$1")',
    '  if [ -n "$_bd_top" ] && [ -n "$2" ]; then chown -R "$2:$2" "$_bd_top"; fi',
    '}',
    `BOUNDARY_INCOMING=${q(p.incoming)}`,
    // Built under another name and renamed, so deploy never sees it half set up (root-owned).
    'rm -rf "$BOUNDARY_INCOMING" "$BOUNDARY_INCOMING.new"',
    '(umask 022 && mkdir -p "$(dirname "$BOUNDARY_INCOMING")")',
    'mkdir -m 0700 "$BOUNDARY_INCOMING.new" || exit 1',
    'touch "$BOUNDARY_INCOMING.new/wanted"',
  ];
  if (owner) {
    lines.push(
      `if id -u ${q(owner)} >/dev/null 2>&1; then chown -R ${q(owner)} "$BOUNDARY_INCOMING.new"; fi`
    );
  }
  lines.push(
    'mv "$BOUNDARY_INCOMING.new" "$BOUNDARY_INCOMING" || exit 1',
    '_bf_waited=0',
    'while [ ! -e "$BOUNDARY_INCOMING/.ready" ]; do',
    `  if [ "$_bf_waited" -ge ${timeout} ]; then`,
    `    echo "ERROR: boundary-cli deploy did not deliver initialization.files within ${timeout} seconds; the rest of user_data (BOUNDARY-CUSTOM) will not run."`,
    `    echo "ERROR: Push the files with: boundary-cli sync-files ${options.environment}, then run the remaining user_data steps by hand, or redeploy the server."`,
    '    exit 1',
    '  fi',
    `  sleep ${poll}`,
    `  _bf_waited=$((_bf_waited + ${poll}))`,
    'done'
  );
  for (const entry of options.entries) {
    const staged = `"$BOUNDARY_INCOMING"/${stagedName(entry.destination)}`;
    const destQ = q(entry.destination);
    lines.push(
      `if [ ! -f ${staged} ]; then echo "ERROR: boundary-cli deploy did not deliver ${entry.destination}"; exit 1; fi`,
      `boundary_files_dir ${q(path.posix.dirname(entry.destination))} ${q(entry.owner ?? '')}`,
      `(umask 077 && cat ${staged} > ${destQ}) || exit 1`
    );
    if (entry.owner) {
      lines.push(`chown ${q(`${entry.owner}:${entry.owner}`)} ${destQ}`);
    }
    lines.push(`chmod ${q(entry.mode)} ${destQ}`, `echo "Installed ${entry.destination}"`);
  }
  lines.push(
    'rm -rf "$BOUNDARY_INCOMING"',
    `touch ${q(p.delivered)}`,
    'echo "✅ Boundary-managed local files installed"',
    FILES_GATE_END
  );
  return lines.join('\n');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Put the gate where the script's own bootstrap starts: replace an existing gate block, else the
 * placeholder line, else just before BOUNDARY-CUSTOM BEGIN. Anywhere else would either run after
 * the bootstrap or before the ssh-keys module, so a script with none of these is refused.
 */
export function injectFilesGate(script: string, snippet: string): string {
  const blockRe = new RegExp(
    `${escapeRegExp(FILES_GATE_BEGIN)}[\\s\\S]*?${escapeRegExp(FILES_GATE_END)}`,
    'm'
  );
  if (blockRe.test(script)) {
    return script.replace(blockRe, () => snippet);
  }
  const placeholderRe = new RegExp(`^[ \\t]*${escapeRegExp(FILES_GATE_PLACEHOLDER)}[ \\t]*$`, 'm');
  if (placeholderRe.test(script)) {
    return script.replace(placeholderRe, () => snippet);
  }
  const customIdx = script.indexOf(CUSTOM_BEGIN);
  if (customIdx !== -1) {
    return `${script.slice(0, customIdx)}${snippet}\n\n${script.slice(customIdx)}`;
  }
  throw new FilesGateError(
    `user_data has no place for the initialization.files gate. Add a "${CUSTOM_BEGIN}" line ` +
      `before your app bootstrap (boundary-cli user-data generate writes one), or a ` +
      `"${FILES_GATE_PLACEHOLDER}" line where the files must be in place, or set ` +
      'infrastructure.initialization.files_delivery to "user_data" (embeds the contents in user_data).'
  );
}

/**
 * What the server's first boot is doing with files:
 * - waiting: the gate is waiting for files
 * - delivered: the files were pushed (or installed) already
 * - finished: cloud-init ended without a gate waiting (not a fresh boot, or no gate in user_data)
 * - forbidden: the staging directory exists but this SSH user can't use it
 * - booting: cloud-init is still running and hasn't reached the gate
 */
export type GateState = 'waiting' | 'delivered' | 'finished' | 'forbidden' | 'booting';

export function buildGateStateCommand(stateDir: string = BOOT_STATE_DIR): string {
  const p = bootPaths(stateDir);
  const q = quoteRemotePath;
  return [
    `if [ -d ${q(p.incoming)} ] && { [ ! -r ${q(p.incoming)} ] || [ ! -w ${q(p.incoming)} ]; }; then echo forbidden`,
    `elif [ -e ${q(p.ready)} ] || [ -e ${q(p.delivered)} ]; then echo delivered`,
    `elif [ -e ${q(p.wanted)} ]; then echo waiting`,
    `else case "$(cloud-init status 2>/dev/null)" in *done*|*error*|*disabled*) echo finished ;; *) echo booting ;; esac`,
    'fi',
  ].join('\n');
}

export function parseGateState(output: string): GateState {
  const word = output.trim().split(/\s+/).pop() ?? '';
  if (['waiting', 'delivered', 'finished', 'forbidden', 'booting'].includes(word)) {
    return word as GateState;
  }
  throw new FilesGateError(`Unexpected reply while checking the files gate: ${output.trim()}`);
}

export async function readGateState(
  host: string,
  user: string,
  opts: SshRemoteOptions,
  stateDir: string = BOOT_STATE_DIR
): Promise<GateState> {
  return parseGateState(await sshExec(host, user, buildGateStateCommand(stateDir), opts));
}

/** Push files into the staging directory, then write `.ready` so the gate installs them. */
export async function stageBootFiles(params: {
  files: ResolvedSyncFile[];
  host: string;
  user: string;
  opts: SshRemoteOptions;
  stateDir?: string | undefined;
  log?: ((message: string) => void) | undefined;
}): Promise<void> {
  const p = bootPaths(params.stateDir);
  for (const f of params.files) {
    params.log?.(`Uploading → ${f.destination} (${f.size} bytes, staged)`);
    await pushFileOverSsh({
      localPath: f.sourcePath,
      host: params.host,
      user: params.user,
      remotePath: path.posix.join(p.incoming, stagedName(f.destination)),
      mode: '0600',
      opts: params.opts,
    });
  }
  await sshExec(params.host, params.user, `touch ${quoteRemotePath(p.ready)}`, params.opts);
}

export interface WaitAndDeliverOptions {
  files: ResolvedSyncFile[];
  host: string;
  /** SSH users to try, in order (sudo_username first); the first that connects is kept. */
  candidates: string[];
  opts: SshRemoteOptions;
  environment: string;
  stateDir?: string | undefined;
  timeoutSeconds?: number | undefined;
  pollSeconds?: number | undefined;
  log?: ((message: string) => void) | undefined;
  delay?: ((ms: number) => Promise<void>) | undefined;
}

export type DeliveryOutcome = 'delivered' | 'already-delivered' | 'not-waiting';

/**
 * Poll until the gate is waiting, then stage the files. Returns without pushing when the server
 * isn't waiting for files (an apply that didn't create the server); throws on timeout.
 */
export async function waitAndDeliverBootFiles(
  options: WaitAndDeliverOptions
): Promise<{ outcome: DeliveryOutcome; user: string }> {
  const timeout = options.timeoutSeconds ?? FILES_GATE_TIMEOUT_SECONDS;
  const poll = options.pollSeconds ?? 10;
  const delay = options.delay ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let waited = 0;
  let lastError: string | undefined;
  let user: string | undefined;
  for (;;) {
    let state: GateState | undefined;
    try {
      // The server's SSH comes up partway through boot, and the sudo user's key later still.
      user ??= await pickSshUser(options.host, options.candidates, options.opts);
      state = await readGateState(options.host, user, options.opts, options.stateDir);
      lastError = undefined;
    } catch (err) {
      // SSH can drop while sshd restarts during boot; keep polling.
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (user && state === 'waiting') {
      await stageBootFiles({ ...options, user });
      return { outcome: 'delivered', user };
    }
    if (user && state === 'delivered') {
      return { outcome: 'already-delivered', user };
    }
    if (user && state === 'finished') {
      return { outcome: 'not-waiting', user };
    }
    if (state === 'forbidden') {
      throw new FilesGateError(
        `${user} can't write the staging directory ${bootPaths(options.stateDir).incoming} on ${options.host}; ` +
          'it belongs to sudo_username. Set sudo_username in .env.user_data so deploy connects as that user.'
      );
    }
    if (waited >= timeout) {
      throw new FilesGateError(
        `Server ${options.host} did not ask for initialization.files within ${timeout} seconds` +
          (lastError ? ` (last SSH error: ${lastError})` : '') +
          `. Once it does, push them with: boundary-cli sync-files ${options.environment}`
      );
    }
    options.log?.(`Waiting for the server to ask for files (${state ?? 'no SSH yet'}, ${waited}s)...`);
    await delay(poll * 1000);
    waited += poll;
  }
}

export interface ApplyInitializationFilesOptions {
  script: string;
  /** The loaded infra config (reads initialization.files and files_delivery). */
  config: unknown;
  files: unknown;
  workspaceRoot: string;
  envVars: Record<string, string>;
  githubClonePath?: string | undefined;
  provider: string;
  environment: string;
}

export interface ApplyInitializationFilesResult {
  script: string;
  delivery: FilesDelivery;
  /** Files deploy pushes after boot ("ssh" delivery); empty for "user_data". */
  bootFiles: ResolvedSyncFile[];
  fileCount: number;
  totalBytes: number;
  destinations: string[];
  warnings: string[];
}

/**
 * Prepare user_data for initialization.files: insert the gate (default) or embed the contents
 * ("user_data" delivery, with a warning about where user_data is exposed).
 */
export async function applyInitializationFiles(
  options: ApplyInitializationFilesOptions
): Promise<ApplyInitializationFilesResult> {
  const delivery = resolveFilesDelivery(options.config);
  if (delivery === 'user_data') {
    const result = await applyUserDataFiles({
      script: options.script,
      files: options.files,
      workspaceRoot: options.workspaceRoot,
      envVars: options.envVars,
      githubClonePath: options.githubClonePath,
      provider: options.provider,
    });
    return {
      script: result.script,
      delivery,
      bootFiles: [],
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      destinations: result.destinations,
      warnings: [USER_DATA_DELIVERY_WARNING, ...result.warnings],
    };
  }

  const bootFiles = await resolveUserDataFilesForSync({
    files: options.files,
    workspaceRoot: options.workspaceRoot,
    envVars: options.envVars,
    githubClonePath: options.githubClonePath,
  });
  if (bootFiles.length === 0) {
    return {
      script: options.script,
      delivery,
      bootFiles,
      fileCount: 0,
      totalBytes: 0,
      destinations: [],
      warnings: [],
    };
  }
  const snippet = buildFilesGateSnippet({
    entries: bootFiles,
    stagingOwner:
      getEnvValue(options.envVars, 'sudo_username') || getEnvValue(options.envVars, 'SUDO_USERNAME'),
    environment: options.environment,
  });
  return {
    script: injectFilesGate(options.script, snippet),
    delivery,
    bootFiles,
    fileCount: bootFiles.length,
    totalBytes: bootFiles.reduce((sum, f) => sum + f.size, 0),
    destinations: bootFiles.map((f) => f.destination),
    warnings: [],
  };
}
