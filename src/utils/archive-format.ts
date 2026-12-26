/**
 * The archive format `boundary-cli archive` writes and `boundary-cli restore` reads, and the scripts that
 * run on the server to measure, create and extract each stream. Pure functions: no SSH, no disk.
 *
 * An archive is a directory: manifest.json, the resolved infra.json, user_data.tftpl, one
 * compressed tar stream per path under data/, and SHA256SUMS.
 */
import path from 'path';
import type { Provider } from '../types/index';
import { shq } from './migration-recipes';

export type Compression = 'zstd' | 'gzip';

export interface ArchiveEntry {
  index: number;
  /** The data_paths or extra_paths entry as written in infra.json. */
  source: string;
  role: 'data' | 'extra';
  kind: 'dir' | 'file';
  /** Where the data was on the archived server (a Docker volume's `_data` directory for volumes). */
  serverPath: string;
  dockerVolume?: { name: string; labels: Record<string, string> };
  bytes: number;
  /** Entries `find` counts under the path, the path itself included; a file counts 1. */
  files: number;
  /** Path of the stream inside the archive directory, e.g. `data/0.tar.zst`. */
  stream: string;
  sha256?: string;
  /** The whole root file system, not one path: `source` and `serverPath` are `/`. See WHOLE_FILESYSTEM_SOURCE. */
  wholeFilesystem?: true;
}

/** The `source` and `serverPath` of a whole-filesystem entry. ServerPathSchema refuses `/`, so the entry is built directly. */
export const WHOLE_FILESYSTEM_SOURCE = '/';
/** Left out of a whole-filesystem archive, besides the other mounts `--one-file-system` skips. */
export const WHOLE_FILESYSTEM_EXCLUDES = ['/tmp', '/swapfile', '/swap.img', '/var/swap'];

/** The provider instance a host archive was matched to. */
export interface ArchiveInstance {
  provider: Provider;
  id: string;
  label: string;
  region: string | null;
  plan: string | null;
}

/** A Docker Compose project found on an archived host. */
export interface ComposeProject {
  name: string;
  workingDir: string;
  configFiles: string[];
  /** The working directory's git HEAD, when it is a git checkout. */
  commit: string | null;
}

export interface ArchiveOwners {
  /** uid to user name. */
  users: Record<string, string>;
  /** gid to group name. */
  groups: Record<string, string>;
}

/**
 * Version 2 adds `origin` and the host fields. Version 1 manifests are read through
 * normalizeManifest, which fills them as an environment archive.
 */
export interface ArchiveManifest {
  version: 1 | 2;
  id: string;
  createdAt: string;
  cliVersion: string;
  project: string;
  environment: string;
  /** `environment`: made from a Boundary environment. `host`: made with `archive --host`. */
  origin: 'environment' | 'host';
  /** Null for a host archive with no matched provider instance. */
  provider: Provider | null;
  instance: ArchiveInstance | null;
  host: { address: string; user: string; arch: string | null } | null;
  region: string | null;
  size: string | null;
  image: string | null;
  osRelease: string | null;
  /** Null for a host archive, which has no infra.json. */
  configSha256: string | null;
  userDataSha256: string | null;
  compression: Compression;
  entries: ArchiveEntry[];
  /** Set when an entry is the whole root file system. Restore refuses such an archive. */
  wholeFilesystem?: boolean;
  /** Image reference of each container running at archive time, to its repo digest. */
  imageDigests: Record<string, string>;
  appCommit: string | null;
  owners: ArchiveOwners;
  composeProjects: ComposeProject[];
  /** Images the containers used that have no registry digest: built or loaded on the server. */
  localImages: string[];
  /** Databases that ran outside containers on a host archive's server; absent when there were none. */
  nativeDatabases?: NativeDatabaseRecord[];
}

export interface NativeDatabaseRecord {
  process: string;
  /** The systemd unit that ran it, or null. */
  unit: string | null;
  /** The version its binary reported, e.g. "16.4". */
  version: string | null;
  dataDir: string | null;
}

/** Read a parsed manifest of either version as a version 2 manifest. */
export function normalizeManifest(raw: unknown): ArchiveManifest {
  const m = (raw ?? {}) as Partial<ArchiveManifest> & Record<string, unknown>;
  return {
    ...(m as ArchiveManifest),
    origin: m.origin ?? 'environment',
    provider: m.provider ?? null,
    instance: m.instance ?? null,
    host: m.host ?? null,
    configSha256: m.configSha256 ?? null,
    userDataSha256: m.userDataSha256 ?? null,
    imageDigests: m.imageDigests ?? {},
    appCommit: m.appCommit ?? null,
    owners: { users: m.owners?.users ?? {}, groups: m.owners?.groups ?? {} },
    composeProjects: m.composeProjects ?? [],
    localImages: m.localImages ?? [],
  };
}

/** What a list row says an archive holds: `whole filesystem`, or the number of paths. */
export function describeArchiveContents(m: { wholeFilesystem?: boolean; entries: unknown[] }): string {
  if (m.wholeFilesystem) return 'whole filesystem';
  return `${m.entries.length} ${m.entries.length === 1 ? 'path' : 'paths'}`;
}

export interface InventoryPath {
  kind: 'dir' | 'file' | 'missing';
  bytes: number;
  files: number;
}

export interface Inventory {
  paths: Map<string, InventoryPath>;
  zstd: boolean;
  osRelease: string | null;
  /** `uname -m` on the server. */
  arch: string | null;
  imageDigests: Record<string, string>;
}

export function archiveDir(storePath: string, project: string, environment: string, id: string): string {
  return path.join(storePath, project, environment, id);
}

export function streamName(index: number, compression: Compression): string {
  return `data/${index}.tar.${compression === 'zstd' ? 'zst' : 'gz'}`;
}

/**
 * Measure each path and report what the archive needs to know about the server. One line per
 * fact, tab-separated, so the output parses without a JSON tool on the server.
 */
export function inventoryScript(paths: Array<{ serverPath: string; wholeFilesystem?: boolean }>): string {
  const list = paths.filter((p) => !p.wholeFilesystem).map((p) => shq(p.serverPath)).join(' ');
  // Same exclusions as the tar stream, so the entry count compares like with like.
  const prune = WHOLE_FILESYSTEM_EXCLUDES.map((x) => `-path ${shq(x)}`).join(' -o ');
  // du of / counts the excluded paths, so subtract each one that is on the same file system as /.
  const subtract = WHOLE_FILESYSTEM_EXCLUDES.map(
    (x) => `  if [ -e ${shq(x)} ] && [ "$(stat -c %d ${shq(x)})" = "$root_dev" ]; then total=$((total - $(du -sxb ${shq(x)} | cut -f1))); fi`
  ).join('\n');
  const whole = paths.some((p) => p.wholeFilesystem)
    ? `root_dev=$(stat -c %d /)
total=$(du -sxb / | cut -f1)
${subtract}
printf '%s\\tdir\\t%s\\t%s\\n' ${shq(WHOLE_FILESYSTEM_SOURCE)} "$total" "$(find / -xdev \\( ${prune} \\) -prune -o -print | wc -l)"\n`
    : '';
  return `set -euo pipefail
${whole}for p in ${list}; do
  if [ -d "$p" ]; then
    printf '%s\\tdir\\t%s\\t%s\\n' "$p" "$(du -sb "$p" | cut -f1)" "$(find "$p" | wc -l)"
  elif [ -e "$p" ]; then
    printf '%s\\tfile\\t%s\\t1\\n' "$p" "$(stat -c %s "$p")"
  else
    printf '%s\\tmissing\\t0\\t0\\n' "$p"
  fi
done
if command -v zstd >/dev/null 2>&1; then printf 'zstd\\tyes\\n'; else printf 'zstd\\tno\\n'; fi
. /etc/os-release 2>/dev/null && printf 'os\\t%s\\n' "\${PRETTY_NAME:-}" || true
printf 'arch\\t%s\\n' "$(uname -m)"
if command -v docker >/dev/null 2>&1; then
  docker ps --format '{{.Image}}' 2>/dev/null | sort -u | while read -r img; do
    digest=$(docker image inspect -f '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$img" 2>/dev/null || true)
    [ -n "$digest" ] && printf 'image\\t%s\\t%s\\n' "$img" "$digest"
  done || true
fi
`;
}

export function parseInventory(output: string): Inventory {
  const inv: Inventory = { paths: new Map(), zstd: false, osRelease: null, arch: null, imageDigests: {} };
  for (const line of output.split('\n')) {
    const f = line.split('\t');
    if (f[0] === 'zstd') inv.zstd = f[1] === 'yes';
    else if (f[0] === 'os') inv.osRelease = f[1] || null;
    else if (f[0] === 'arch') inv.arch = f[1]?.trim() || null;
    else if (f[0] === 'image' && f[1] && f[2]) inv.imageDigests[f[1]] = f[2];
    else if (f[0]?.startsWith('/') && (f[1] === 'dir' || f[1] === 'file' || f[1] === 'missing')) {
      inv.paths.set(f[0], { kind: f[1], bytes: Number(f[2]) || 0, files: Number(f[3]) || 0 });
    }
  }
  return inv;
}

function compressCommand(compression: Compression): string {
  return compression === 'zstd' ? 'zstd -q -T0 -3 -c' : 'gzip -1 -c';
}

function decompressCommand(compression: Compression): string {
  return compression === 'zstd' ? 'zstd -q -d -c' : 'gzip -d -c';
}

const TAR_CREATE = 'tar --numeric-owner --xattrs --acls';
const TAR_EXTRACT = "tar --numeric-owner --xattrs '--xattrs-include=*' --acls";

/**
 * Stream one path as a compressed tar on stdout. A directory is archived as `.` relative to
 * itself, so its own mode and owner come back on restore; a file relative to its directory.
 * pipefail makes a tar error fail the command even though the compressor exited 0.
 * A whole filesystem is a live root, where logs and mount points change during the read: GNU tar's
 * exit 1 ("file changed as we read it") counts as success there, and only 2 and above fail.
 */
export function tarCreateCommand(entry: Pick<ArchiveEntry, 'kind' | 'serverPath' | 'wholeFilesystem'>, compression: Compression): string {
  if (entry.wholeFilesystem) {
    const excludes = WHOLE_FILESYSTEM_EXCLUDES.map((x) => shq(`--exclude=.${x}`)).join(' ');
    return `set -o pipefail; ( ${TAR_CREATE} --one-file-system --warning=no-file-changed ${excludes} -C ${shq(WHOLE_FILESYSTEM_SOURCE)} -cf - .; rc=$?; [ "$rc" -eq 1 ] && rc=0; exit "$rc" ) | ${compressCommand(compression)}`;
  }
  const source =
    entry.kind === 'dir'
      ? `-C ${shq(entry.serverPath)} -cf - .`
      : `-C ${shq(path.posix.dirname(entry.serverPath))} -cf - ${shq(path.posix.basename(entry.serverPath))}`;
  return `set -o pipefail; ${TAR_CREATE} ${source} | ${compressCommand(compression)}`;
}

/**
 * Extract one stream, read from stdin, into place. Whatever is at the target already (often
 * what user_data created on the new server) is moved to `<path>.pre-restore-<id>` first.
 * A Docker volume is found by name on the new server, and created with its recorded labels
 * when it doesn't exist, so Compose adopts it as its own.
 */
export function restoreEntryScript(params: { entry: ArchiveEntry; restoreId: string; compression: Compression }): string {
  const { entry, restoreId, compression } = params;
  const lines = ['set -euo pipefail'];
  const extract = `${decompressCommand(compression)} | ${TAR_EXTRACT}`;
  if (entry.dockerVolume) {
    const name = shq(entry.dockerVolume.name);
    const labels = Object.entries(entry.dockerVolume.labels)
      .map(([k, v]) => `--label ${shq(`${k}=${v}`)}`)
      .join(' ');
    lines.push(
      `if ! docker volume inspect ${name} >/dev/null 2>&1; then docker volume create ${labels} ${name} >/dev/null; fi`,
      `target=$(docker volume inspect -f '{{.Mountpoint}}' ${name})`,
      `aside="$target.pre-restore-${restoreId}"`,
      `if [ ! -e "$aside" ]; then mv "$target" "$aside"; else rm -rf "$target"; fi`,
      `mkdir -p "$target"`,
      `${extract} -C "$target" -xf -`
    );
  } else if (entry.kind === 'dir') {
    const target = shq(entry.serverPath);
    const aside = shq(`${entry.serverPath}.pre-restore-${restoreId}`);
    lines.push(
      `if [ -e ${target} ] && [ ! -e ${aside} ]; then mv ${target} ${aside}; else rm -rf ${target}; fi`,
      `mkdir -p ${target}`,
      `${extract} -C ${target} -xf -`
    );
  } else {
    const dir = shq(path.posix.dirname(entry.serverPath));
    const target = shq(entry.serverPath);
    const aside = shq(`${entry.serverPath}.pre-restore-${restoreId}`);
    lines.push(
      `if [ -e ${target} ] && [ ! -e ${aside} ]; then mv ${target} ${aside}; fi`,
      `mkdir -p ${dir}`,
      `${extract} -C ${dir} -xf -`
    );
  }
  return `${lines.join('\n')}\n`;
}

function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u === 0 ? n : n.toFixed(1)} ${units[u]}`;
}

/** The shell commands that put one stream back, run as root from the archive directory. */
function extractCommands(e: ArchiveEntry, compression: Compression): string[] {
  const extract = `${decompressCommand(compression)} ${e.stream} | ${TAR_EXTRACT}`;
  // Never into `/` of a running server: extract beside it and move what is needed.
  if (e.wholeFilesystem) return ['mkdir -p /mnt/restored-root', `${extract} -C /mnt/restored-root -xf -`];
  if (e.dockerVolume) {
    const name = shq(e.dockerVolume.name);
    const labels = Object.entries(e.dockerVolume.labels).map(([k, v]) => `--label ${shq(`${k}=${v}`)} `).join('');
    return [`docker volume create ${labels}${name}`, `${extract} -C "$(docker volume inspect -f '{{.Mountpoint}}' ${name})" -xf -`];
  }
  if (e.kind === 'dir') return [`mkdir -p ${shq(e.serverPath)}`, `${extract} -C ${shq(e.serverPath)} -xf -`];
  const dir = shq(path.posix.dirname(e.serverPath));
  return [`mkdir -p ${dir}`, `${extract} -C ${dir} -xf -`];
}

/**
 * RESTORE.md for a host archive: where it came from, how to put each stream back by hand, and
 * the `boundary-cli restore` route. Paths, names, sizes and commands only, never file contents.
 */
export function restoreGuide(m: ArchiveManifest): string {
  const lines: string[] = [`# Restoring archive ${m.id}`, ''];
  const i = m.instance;
  lines.push(
    `Archived ${m.createdAt} by Boundary ${m.cliVersion} from ${m.host ? `${m.host.address}` : 'a server'}` +
      (i ? `, ${i.provider} instance ${i.label} (${i.id}), plan ${i.plan ?? 'unknown'} in ${i.region ?? 'unknown'}` : '') +
      '.',
    '',
    `Architecture: ${m.host?.arch ?? 'unknown'}. OS: ${m.osRelease ?? 'unknown'}. Streams are tar archives compressed with ${m.compression}, with numeric owners, extended attributes and ACLs.`,
    '',
    '## By hand',
    '',
    'Copy this directory to the new server, `cd` into it, and run each block as root. The commands extract over whatever is already at each path, so move anything there aside first.',
    ''
  );
  for (const e of m.entries) {
    if (e.wholeFilesystem) {
      lines.push(
        `### whole filesystem`, '',
        `The whole root file system, ${sizeText(e.bytes)} in ${e.files} entries. Other mounts (/proc, /sys, /dev, /run) and /tmp, /swapfile, /swap.img and /var/swap were left out. Extract it beside the running root, never over it, and move what you need. Recreate /tmp with \`mkdir -m 1777 /tmp\` if you use the tree as a root.`, '',
        '```sh'
      );
      lines.push(...extractCommands(e, m.compression), '```', '');
      continue;
    }
    lines.push(`### ${e.source}`, '', `${e.role === 'extra' ? 'Files needed to run the app' : 'Data'}, ${sizeText(e.bytes)} in ${e.files} entries, from \`${e.serverPath}\`.`, '', '```sh');
    lines.push(...extractCommands(e, m.compression), '```', '');
  }
  if (m.nativeDatabases && m.nativeDatabases.length > 0) {
    lines.push('## Databases that ran outside containers', '');
    for (const db of m.nativeDatabases) {
      lines.push(
        `- ${db.process}${db.version ? ` ${db.version}` : ''}${db.unit ? ` (${db.unit})` : ''}${db.dataDir ? `, data in ${db.dataDir}` : ''}`
      );
    }
    lines.push(
      '',
      'Install the same database before starting it on the extracted files. A postgres, MySQL or MariaDB data folder opens only with the same major version of the server that wrote it.',
      ''
    );
  }
  if (m.localImages.length > 0) {
    lines.push('## Images built on the server', '', 'These images had no registry digest, so they have to be built again from the archived project directories:', '');
    for (const img of m.localImages) lines.push(`- ${img}`);
    lines.push('');
  }
  lines.push(
    '## With boundary-cli',
    '',
    `Print the lifecycle block with \`boundary-cli archive ${m.environment} --host root@${m.host?.address ?? '<address>'} --list\` and paste it into the infra.json of the environment you restore into. Then run, from a workspace whose archive store holds this directory:`,
    '',
    '```sh',
    `boundary-cli restore <environment> <provider> --archive ${m.id} --from ${m.project}/${m.environment}`,
    '```',
    ''
  );
  return lines.join('\n');
}

export function sha256SumsText(entries: ArchiveEntry[]): string {
  return entries
    .filter((e) => e.sha256)
    .map((e) => `${e.sha256}  ${e.stream}\n`)
    .join('');
}

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (m) sums.set(m[2]!, m[1]!);
  }
  return sums;
}

/**
 * Whether an archive can be restored into the current config. Errors stop the restore; warnings
 * are shown before the confirmation. Any provider can restore any archive: entries are absolute
 * paths or Docker volume names, which nothing ties to a provider.
 */
export function checkRestore(
  manifest: ArchiveManifest,
  current: {
    provider: Provider;
    configSha256: string;
    userDataSha256: string | null;
    dataPaths: string[];
    extraPaths: string[];
    /** `uname -m` on the new server, once it exists. */
    arch?: string | null;
    /** The uids and gids the new server has, once it exists. */
    serverOwners?: { uids: Set<string>; gids: Set<string> };
    appSteps?: 'config' | 'docker' | undefined;
  }
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (manifest.wholeFilesystem || manifest.entries.some((e) => e.wholeFilesystem)) {
    errors.push(
      'This archive holds a whole filesystem, which restore cannot put into an environment. ' +
        'Extract it by hand on a server you control: `zstd -d -c <stream> | tar -x` (gzip archives: `gzip -d -c <stream> | tar -x`), run as root from the target directory.'
    );
    return { errors, warnings };
  }
  const configured = new Set([...current.dataPaths, ...current.extraPaths]);
  const archived = new Set(manifest.entries.map((e) => e.source));
  for (const e of manifest.entries) {
    if (!configured.has(e.source)) {
      errors.push(`${e.source} is in the archive but no longer in data_paths or extra_paths; add it back to restore it.`);
    }
  }
  for (const p of configured) {
    if (!archived.has(p)) errors.push(`${p} is configured but not in the archive, so restore has nothing to put there.`);
  }
  if (manifest.configSha256 && manifest.configSha256 !== current.configSha256) {
    warnings.push('infra.json changed since the archive was made; the new server is built from the current one.');
  }
  if (manifest.userDataSha256 && current.userDataSha256 && manifest.userDataSha256 !== current.userDataSha256) {
    warnings.push('The rendered user_data changed since the archive was made.');
  }
  const archivedArch = manifest.host?.arch;
  if (archivedArch && current.arch && archivedArch !== current.arch) {
    warnings.push(`The archived server was ${archivedArch} and the new one is ${current.arch}; its images may not run there.`);
  }
  if (manifest.localImages.length > 0) {
    const list = manifest.localImages.join(', ');
    if (current.appSteps === 'docker') {
      errors.push(
        `These images were built or loaded on the archived server and can't be pulled: ${list}. ` +
          'Set lifecycle.migrate stop and start steps, with a start step that builds them (for example `docker compose up -d --build` in the restored project directory).'
      );
    } else {
      warnings.push(`These images were built or loaded on the archived server and can't be pulled: ${list}. The start steps must build them.`);
    }
  }
  if (current.serverOwners) {
    for (const [uid, name] of Object.entries(manifest.owners.users)) {
      if (!current.serverOwners.uids.has(uid)) {
        warnings.push(`Files owned by uid ${uid} (${name} on the archived server) come back with that uid, and the new server has no user ${uid}.`);
      }
    }
    for (const [gid, name] of Object.entries(manifest.owners.groups)) {
      if (!current.serverOwners.gids.has(gid)) {
        warnings.push(`Files owned by gid ${gid} (${name} on the archived server) come back with that gid, and the new server has no group ${gid}.`);
      }
    }
  }
  for (const c of manifest.composeProjects) {
    if (c.commit) {
      warnings.push(`${c.workingDir} is a git checkout at ${c.commit}; a build uses that archived tree, not the remote's.`);
    }
  }
  return { errors, warnings };
}

/**
 * Archive phases to keep after the app was started again following a failed stop, copy or
 * verification. The app wrote to its paths in between, so every copied stream is stale: clear
 * their checksums (in place) and send the run back through stop, copy and verification.
 */
export function phasesAfterRestart(completed: string[], entries: ArchiveEntry[]): string[] {
  for (const e of entries) delete e.sha256;
  return completed.filter((p) => p !== 'stop' && p !== 'copy' && p !== 'verify-archive');
}

/**
 * Start the app again after a failed stop, copy or verification. The record goes back through
 * stop, copy and verification and is saved first, so a run killed during or after the start
 * (Ctrl-C) leaves a record that makes `--resume` stop the app again rather than copy it live.
 */
export async function restartAfterFailure(
  record: { completedPhases: string[] },
  entries: ArchiveEntry[],
  io: { save: () => Promise<void>; start: () => Promise<void> }
): Promise<void> {
  record.completedPhases = phasesAfterRestart(record.completedPhases, entries);
  await io.save();
  await io.start();
}

/**
 * Deleting the archive the environment is archived as would leave nothing to restore, while
 * deploy and update still refuse to run. That takes `--forget`, which also marks the
 * environment no longer archived.
 */
export function deleteArchiveDecision(params: {
  archivedId: string | null;
  id: string;
  forget: boolean;
}): 'refuse' | 'delete' | 'delete-and-forget' {
  if (params.archivedId !== params.id) return 'delete';
  return params.forget ? 'delete-and-forget' : 'refuse';
}

/** A restore whose default Docker stop found nothing running would "verify" an app that never started. */
export function restoreStopProblem(params: { appSteps: 'config' | 'docker' | undefined; containers: number }): string | null {
  if (params.appSteps !== 'docker' || params.containers > 0) return null;
  return (
    'The new server runs no containers after cloud-init, so there is no app to restore into. ' +
    'Check that user_data starts it, or set lifecycle.migrate stop and start steps.'
  );
}

/** `cloud-init status` output that means user_data failed on the new server. */
export function cloudInitProblem(output: string): string | null {
  return /^status:\s*error/m.test(output)
    ? 'cloud-init reports an error on the new server; check /var/log/cloud-init-output.log there.'
    : null;
}

/**
 * What `archive` and `restore` print on Ctrl-C. A run or resume may have stopped the app, and
 * the record keeps the phase it reached, so `--resume` continues from there.
 */
/**
 * Whether a resumed run must take the server lock before its first phase. The `stop` phase takes
 * it, so a run resumed after `stop` would otherwise go on with the app stopped and no lock held,
 * through archive's `copy` and `verify-archive` or restore's `extract`.
 */
export function lockOnResume(command: 'archive' | 'restore', completedPhases: string[]): boolean {
  if (!completedPhases.includes('stop')) return false;
  // Archive's destroy releases the lock first, and the server may already be gone.
  return command === 'archive' ? !completedPhases.includes('verify-archive') : !completedPhases.includes('start');
}

export function interruptedMessage(command: 'archive' | 'restore', environment: string, provider: string, mode: string): string[] {
  const lines = ['Interrupted. Releasing the server lock before exiting.'];
  if (mode === 'run' || mode === 'resume') {
    lines.push(`The app may still be stopped. \`boundary-cli ${command} ${environment} ${provider} --resume\` continues from the interrupted phase.`);
  }
  return lines;
}

export type ImageMode = 'pull' | 'check';

export interface ImageResult {
  image: string;
  /** ok: pulled, or found in its registry. local: the pull failed but the server has an image by that name. */
  status: 'ok' | 'local' | 'failed';
  /** RepoDigests of the image on the server after the pull. */
  digests: string[];
  message: string;
}

export interface ImageReport {
  docker: boolean;
  /** False when the server's Docker has no `docker manifest` command, so check mode couldn't run. */
  manifest: boolean;
  results: ImageResult[];
}

/**
 * Pull each image on the server (`pull`), or ask its registry for the manifest without pulling
 * (`check`). One tab-separated line per image: `image`, the reference, the status, the image's
 * RepoDigests separated by spaces, and the first 300 characters of Docker's error.
 */
export function imageScript(images: string[], mode: ImageMode): string {
  const list = images.map(shq).join(' ');
  const attempt =
    mode === 'pull'
      ? `if out=$(docker pull -q "$img" 2>&1); then st=ok
  elif docker image inspect "$img" >/dev/null 2>&1; then st=local
  else st=failed; fi`
      : `if out=$(docker manifest inspect "$img" 2>&1 >/dev/null); then st=ok; else st=failed; fi`;
  const manifestCheck = mode === 'check' ? `docker manifest --help >/dev/null 2>&1 || { echo no-manifest; exit 0; }\n` : '';
  return `command -v docker >/dev/null 2>&1 || { echo no-docker; exit 0; }
${manifestCheck}for img in ${list}; do
  ${attempt}
  [ "$st" = ok ] && out=
  d=$(docker image inspect -f '{{join .RepoDigests " "}}' "$img" 2>/dev/null || true)
  msg=$(printf '%s' "$out" | tr '\\t\\n' '  ' | cut -c1-300)
  printf 'image\\t%s\\t%s\\t%s\\t%s\\n' "$img" "$st" "$d" "$msg"
done
`;
}

export function parseImageReport(output: string): ImageReport {
  const report: ImageReport = { docker: true, manifest: true, results: [] };
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd();
    if (line === 'no-docker') report.docker = false;
    else if (line === 'no-manifest') report.manifest = false;
    const f = line.split('\t');
    if (f[0] !== 'image' || !f[1] || !['ok', 'local', 'failed'].includes(f[2] ?? '')) continue;
    report.results.push({
      image: f[1],
      status: f[2] as ImageResult['status'],
      digests: (f[3] ?? '').split(' ').filter(Boolean),
      message: (f[4] ?? '').trim(),
    });
  }
  return report;
}

function digestOf(ref: string): string {
  return ref.slice(ref.indexOf('@') + 1);
}

/**
 * What a pull (restore's `wait`) or a registry check (archive's plan) found. A restore stops on an
 * image that can't be pulled and isn't on the server; archive only warns, since the old server
 * still runs from its cached copy. `recorded` maps each image to the digest the manifest holds.
 */
export function imageReportProblems(
  report: ImageReport,
  recorded: Record<string, string>,
  mode: ImageMode
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const images = Object.keys(recorded);
  if (images.length === 0) return { errors, warnings };
  if (!report.docker) {
    warnings.push(
      mode === 'pull'
        ? `Docker isn't installed on the new server after cloud-init, so ${images.length} image(s) from the archive weren't pulled.`
        : "Docker isn't installed on the server, so the archive's images weren't checked against their registries."
    );
    return { errors, warnings };
  }
  if (!report.manifest) {
    warnings.push(
      "The server's Docker has no `docker manifest` command, so the images weren't checked against their registries."
    );
    return { errors, warnings };
  }
  for (const r of report.results) {
    const was = recorded[r.image];
    const why = r.message ? `: ${r.message}` : '';
    if (r.status === 'failed') {
      if (mode === 'check') {
        warnings.push(
          `${r.image} can't be pulled from its registry now${why}. The server runs a cached copy (${was}); a restore will stop at wait unless that image is available under the same name.`
        );
      } else {
        errors.push(`${r.image} can't be pulled${why}. At archive time it was ${was}.`);
      }
      continue;
    }
    if (r.status === 'local') warnings.push(`${r.image} couldn't be pulled${why}; using the copy already on the server.`);
    if (mode === 'pull' && was && !r.digests.some((dg) => digestOf(dg) === digestOf(was))) {
      warnings.push(`${r.image} is now a different image than at archive time (${was}).`);
    }
  }
  return { errors, warnings };
}
