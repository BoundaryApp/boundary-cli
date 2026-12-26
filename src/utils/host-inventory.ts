/**
 * What `archive --host` learns about a server Boundary didn't deploy, and the entries it proposes
 * to keep. The script is read-only and reports structure, names and sizes, never file contents:
 * env files and user_data only ever travel inside archive streams.
 */
import type { Provider } from '../types/index';
import { DOCKER_VOLUME_PREFIX } from './lifecycle-update';
import { shq } from './migration-recipes';
import type { ArchiveOwners, ComposeProject } from './archive-format';

export type MetadataProvider = 'vultr' | 'hetzner' | 'digitalocean' | 'scaleway';

/**
 * Where each provider's link-local metadata service gives the instance's API ID. Vultr's
 * `instance-v2-id` was checked on a live server against the API's ID. Scaleway's `/conf` is a
 * shell-style file with many keys; the script keeps only its `ID=` line.
 */
export const METADATA_ENDPOINTS: Record<MetadataProvider, string> = {
  vultr: 'http://169.254.169.254/latest/meta-data/instance-v2-id',
  hetzner: 'http://169.254.169.254/hetzner/v1/metadata/instance-id',
  digitalocean: 'http://169.254.169.254/metadata/v1/id',
  scaleway: 'http://169.254.42.42/conf',
};

const NATIVE_DATABASES = ['postgres', 'mysqld', 'mariadbd', 'redis-server', 'mongod'] as const;
export type NativeDatabaseProcess = (typeof NATIVE_DATABASES)[number];
const NATIVE_WEB = ['nginx', 'apache2', 'caddy'];

/** Bind-mount sources that are part of the host, not data. */
const SYSTEM_PATHS = ['/proc', '/sys', '/dev', '/run', '/var/run', '/var/lib/docker', '/tmp', '/etc/localtime', '/etc/timezone', '/etc/hosts'];

export interface HostContainer {
  name: string;
  image: string;
  state: string;
  restartPolicy: string;
  composeProject: string | null;
  workingDir: string | null;
  configFiles: string[];
}

export interface HostMount {
  container: string;
  type: string;
  /** The volume name for a volume mount, else null. */
  name: string | null;
  source: string;
  destination: string;
}

export interface HostInventory {
  osRelease: string | null;
  arch: string | null;
  docker: boolean;
  containers: HostContainer[];
  mounts: HostMount[];
  /** Volume name to bytes used. */
  volumes: Map<string, number>;
  images: { ref: string; hasDigest: boolean }[];
  /** Databases and web servers running outside containers. */
  native: string[];
  /** The databases among them, with what is known about each. */
  nativeDatabases: NativeDatabase[];
  /** Directories that often hold data, over 1 MB: listed, not proposed. */
  candidates: { path: string; bytes: number }[];
  /** Bytes under Compose working directories and bind-mount sources. */
  sizes: Map<string, number>;
  owners: ArchiveOwners;
  metadata: { provider: Provider; id: string } | null;
  composeProjects: ComposeProject[];
}

/** A database running outside a container. */
export interface NativeDatabase {
  process: NativeDatabaseProcess;
  /** The system unit that runs it, or null when it isn't a systemd service. */
  unit: string | null;
  /** The first dotted number the binary's `--version` prints, e.g. "16.4". */
  version: string | null;
  dataDir: string | null;
  /** A config folder or file outside dataDir, or null. */
  configPath: string | null;
  /** Bytes under dataDir; 0 until measured. */
  bytes: number;
}

/** How the run deals with a native database: stop its unit, leave it to --stop/--start, or refuse. */
export type NativeAction = 'stop' | 'custom' | 'refused';

export interface NativeDatabasePlan extends NativeDatabase {
  action: NativeAction;
  /** The refusal, when action is refused. */
  reason: string | null;
}

export interface ProposedEntry {
  source: string;
  role: 'data' | 'extra';
  bytes: number;
  reason: string;
}

/** Tab inside a Go template, which docker passes through as text. */
const TAB = '\t';

export function hostInventoryScript(): string {
  const containerFormat = [
    'container',
    '{{.Name}}',
    '{{.Config.Image}}',
    '{{.State.Status}}',
    '{{.HostConfig.RestartPolicy.Name}}',
    '{{index .Config.Labels "com.docker.compose.project"}}',
    '{{index .Config.Labels "com.docker.compose.project.working_dir"}}',
    '{{index .Config.Labels "com.docker.compose.project.config_files"}}',
  ].join(TAB);
  const mountFormat = `{{range .Mounts}}${['mount', '{{$.Name}}', '{{.Type}}', '{{.Name}}', '{{.Source}}', '{{.Destination}}'].join(TAB)}{{println}}{{end}}`;
  const pathsFormat = `{{index .Config.Labels "com.docker.compose.project.working_dir"}}{{println}}{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}{{println}}{{end}}{{end}}`;
  const m = METADATA_ENDPOINTS;
  return `set -uo pipefail
. /etc/os-release 2>/dev/null && printf 'os\\t%s\\n' "\${PRETTY_NAME:-}"
printf 'arch\\t%s\\n' "$(uname -m)"
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsS -m 3 "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then wget -qO- -T 3 "$1" 2>/dev/null
  fi
}
meta() { [ -n "$2" ] && printf 'metadata\\t%s\\t%s\\n' "$1" "$(printf '%s' "$2" | head -c 100 | tr -d '\\t\\r\\n')"; }
meta vultr "$(fetch ${m.vultr})"
meta hetzner "$(fetch ${m.hetzner})"
meta digitalocean "$(fetch ${m.digitalocean})"
meta scaleway "$(fetch ${m.scaleway} | grep '^ID=' | head -n 1 | cut -d= -f2)"
clean() { printf '%s' "$1" | tr '\\t\\r\\n' '   '; }
nativedb() {
  cg=$(awk -F: '$2=="name=systemd" { print $3; f=1; exit } $1=="0" { p=$3 } END { if (!f) print p }' "/proc/$2/cgroup" 2>/dev/null)
  # Run the binary for its version only when root owns it and nobody else can write it: any
  # user can name a process postgres.
  exe=$(readlink "/proc/$2/exe" 2>/dev/null)
  ver=''
  case "$(stat -c '%u %a' "$exe" 2>/dev/null)" in
    '0 '*[0145][0145]) ver=$("$exe" --version 2>/dev/null | head -n 1) ;;
  esac
  cwd=$(readlink "/proc/$2/cwd" 2>/dev/null)
  cmd=$(tr '\\0' ' ' < "/proc/$2/cmdline" 2>/dev/null | head -c 1000)
  mdb=''
  if [ "$1" = mongod ]; then
    cf=$(printf '%s' "$cmd" | sed -nE 's/.*(--config|-f)[ =]([^ ]+).*/\\2/p')
    [ -n "$cf" ] || cf=/etc/mongod.conf
    mdb=$(grep -E '^[[:space:]]*dbPath:' "$cf" 2>/dev/null | head -n 1 | sed -E 's/^[[:space:]]*dbPath:[[:space:]]*//' | tr -d '"'"'"'')
  fi
  ex=''
  for c in /etc/mysql /etc/redis; do [ -e "$c" ] && ex="$ex\${ex:+,}$c"; done
  printf 'nativedb\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$(clean "$cg")" "$(clean "$ver")" "$(clean "$cwd")" "$(clean "$cmd")" "$(clean "$mdb")" "$ex"
}
for n in ${[...NATIVE_DATABASES, ...NATIVE_WEB].join(' ')}; do
  seen=''
  for pid in $(pgrep -x "$n" 2>/dev/null); do
    grep -qE 'docker|containerd|kubepods|libpod' "/proc/$pid/cgroup" 2>/dev/null && continue
    # One line per top-level process: postgres backends and other children of the same name are skipped.
    ppid=$(awk '{ print $4 }' "/proc/$pid/stat" 2>/dev/null)
    [ "$(cat "/proc/$ppid/comm" 2>/dev/null)" = "$n" ] && continue
    [ -n "$seen" ] || printf 'native\\t%s\\n' "$n"
    seen=1
    case " ${NATIVE_DATABASES.join(' ')} " in *" $n "*) nativedb "$n" "$pid" ;; *) break ;; esac
  done
done
awk -F: '{ printf "owner\\tu\\t%s\\t%s\\n", $3, $1 }' /etc/passwd
awk -F: '{ printf "owner\\tg\\t%s\\t%s\\n", $3, $1 }' /etc/group
for p in /var/www /srv /opt/* /root /home/*; do
  [ -d "$p" ] || continue
  case "$p" in /opt/containerd) continue ;; esac
  b=$(du -sb "$p" 2>/dev/null | cut -f1)
  [ -n "$b" ] && [ "$b" -gt 1048576 ] && printf 'candidate\\t%s\\t%s\\n' "$p" "$b"
done
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  printf 'docker\\tyes\\n'
  ids=$(docker ps -aq)
  if [ -n "$ids" ]; then
    docker inspect -f '${containerFormat}' $ids
    docker inspect -f '${mountFormat}' $ids
    docker inspect -f '{{.Config.Image}}' $ids | sort -u | while read -r img; do
      n=$(docker image inspect -f '{{len .RepoDigests}}' "$img" 2>/dev/null || echo 0)
      if [ "$n" -gt 0 ] 2>/dev/null; then printf 'image\\t%s\\tyes\\n' "$img"; else printf 'image\\t%s\\tno\\n' "$img"; fi
    done
    docker inspect -f '${pathsFormat}' $ids | sort -u | while read -r p; do
      case "$p" in ''|/proc*|/sys*|/dev*|/run*|/var/run*|/var/lib/docker*) continue ;; esac
      [ -e "$p" ] || continue
      printf 'size\\t%s\\t%s\\n' "$p" "$(du -sb "$p" 2>/dev/null | cut -f1)"
      if [ -d "$p/.git" ]; then
        c=$(git -c safe.directory="$p" -C "$p" rev-parse --short HEAD 2>/dev/null) && printf 'commit\\t%s\\t%s\\n' "$p" "$c"
      fi
    done
  fi
  docker volume ls -q | while read -r v; do
    mp=$(docker volume inspect -f '{{.Mountpoint}}' "$v" 2>/dev/null)
    b=$(du -sb "$mp" 2>/dev/null | cut -f1)
    printf 'volume\\t%s\\t%s\\n' "$v" "\${b:-0}"
  done
else
  printf 'docker\\tno\\n'
fi
`;
}

const METADATA_ID = /^[A-Za-z0-9-]{1,64}$/;

export function parseHostInventory(output: string): HostInventory {
  const inv: HostInventory = {
    osRelease: null,
    arch: null,
    docker: false,
    containers: [],
    mounts: [],
    volumes: new Map(),
    images: [],
    native: [],
    nativeDatabases: [],
    candidates: [],
    sizes: new Map(),
    owners: { users: {}, groups: {} },
    metadata: null,
    composeProjects: [],
  };
  const commits = new Map<string, string>();
  const strip = (name: string) => name.replace(/^\//, '');
  for (const raw of output.split('\n')) {
    const f = raw.replace(/\r$/, '').split('\t');
    switch (f[0]) {
      case 'os':
        inv.osRelease = f[1] || null;
        break;
      case 'arch':
        inv.arch = f[1]?.trim() || null;
        break;
      case 'docker':
        inv.docker = f[1] === 'yes';
        break;
      case 'metadata': {
        const id = (f[2] ?? '').trim();
        if (!inv.metadata && f[1] && METADATA_ID.test(id)) inv.metadata = { provider: f[1] as Provider, id };
        break;
      }
      case 'container':
        if (!f[1]) break;
        inv.containers.push({
          name: strip(f[1]),
          image: f[2] ?? '',
          state: f[3] ?? '',
          restartPolicy: f[4] ?? '',
          composeProject: f[5] || null,
          workingDir: f[6] || null,
          configFiles: (f[7] ?? '').split(',').filter(Boolean),
        });
        break;
      case 'mount':
        if (!f[1]) break;
        inv.mounts.push({ container: strip(f[1]), type: f[2] ?? '', name: f[3] || null, source: f[4] ?? '', destination: f[5] ?? '' });
        break;
      case 'volume':
        if (f[1]) inv.volumes.set(f[1], Number(f[2]) || 0);
        break;
      case 'image':
        if (f[1]) inv.images.push({ ref: f[1], hasDigest: f[2] === 'yes' });
        break;
      case 'native':
        if (f[1] && !inv.native.includes(f[1])) inv.native.push(f[1]);
        break;
      case 'nativedb': {
        const process = f[1] as NativeDatabaseProcess;
        if (!(NATIVE_DATABASES as readonly string[]).includes(process)) break;
        const unit = systemUnitFromCgroup(f[2] ?? '');
        if (inv.nativeDatabases.some((d) => d.process === process && d.unit === unit)) break;
        const cmdline = f[5] ?? '';
        const dataDir = nativeDataDir(process, { cwd: f[4] ?? '', cmdline, mongoDbPath: f[6] ?? '' });
        inv.nativeDatabases.push({
          process,
          unit,
          version: /\d+(\.\d+)+/.exec(f[3] ?? '')?.[0] ?? null,
          dataDir,
          configPath: nativeConfigPath(process, { cmdline, dataDir, existing: (f[7] ?? '').split(',').map((x) => x.trim()).filter(Boolean) }),
          bytes: 0,
        });
        break;
      }
      case 'candidate':
        if (f[1]) inv.candidates.push({ path: f[1], bytes: Number(f[2]) || 0 });
        break;
      case 'size':
        if (f[1]) inv.sizes.set(f[1], Number(f[2]) || 0);
        break;
      case 'commit':
        if (f[1] && f[2]) commits.set(f[1], f[2].trim());
        break;
      case 'owner':
        if (f[2] && f[3]) (f[1] === 'g' ? inv.owners.groups : inv.owners.users)[f[2]] = f[3];
        break;
    }
  }
  // A database the script named but couldn't describe still counts, as one it can't stop.
  for (const n of inv.native) {
    if ((NATIVE_DATABASES as readonly string[]).includes(n) && !inv.nativeDatabases.some((d) => d.process === n)) {
      inv.nativeDatabases.push({ process: n as NativeDatabaseProcess, unit: null, version: null, dataDir: null, configPath: null, bytes: 0 });
    }
  }
  const projects = new Map<string, ComposeProject>();
  for (const c of inv.containers) {
    if (!c.composeProject || !c.workingDir) continue;
    const key = `${c.composeProject}\t${c.workingDir}`;
    const p = projects.get(key) ?? { name: c.composeProject, workingDir: c.workingDir, configFiles: [], commit: commits.get(c.workingDir) ?? null };
    for (const file of c.configFiles) if (!p.configFiles.includes(file)) p.configFiles.push(file);
    projects.set(key, p);
  }
  inv.composeProjects = [...projects.values()];
  return inv;
}

const UNIT_NAME = /^[A-Za-z0-9@._:-]+\.service$/;

/**
 * The system unit a process runs in, from its cgroup path: the first `.service` segment under
 * `/system.slice/`, which covers templated units one slice down. User units, login sessions and
 * names systemd had to escape give null, so no unit name that needs quoting reaches a shell.
 */
export function systemUnitFromCgroup(path: string): string | null {
  if (!path.startsWith('/system.slice/')) return null;
  const segment = path.split('/').find((s) => s.endsWith('.service'));
  return segment && UNIT_NAME.test(segment) ? segment : null;
}

/** The value of the first of these options on a command line, as `--opt value` or `--opt=value`. */
function argValue(cmdline: string, names: string[]): string | null {
  const tokens = cmdline.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    for (const name of names) {
      if (t === name && tokens[i + 1]) return tokens[i + 1]!;
      if (t.startsWith(`${name}=`) && t.length > name.length + 1) return t.slice(name.length + 1);
    }
  }
  return null;
}

/** postgres's config_file setting, given as `-c config_file=…` or `--config_file=…`. */
function postgresConfigFile(cmdline: string): string | null {
  const m = /(?:^|\s)(?:-c\s*|--)config[_-]file=(\S+)/.exec(cmdline);
  return m ? m[1]! : null;
}

/**
 * Where a native database keeps its data: the command line's option when it has one, else the
 * process's working directory (postgres, MySQL and redis change into their data folder), else the
 * Debian and Ubuntu package default.
 */
export function nativeDataDir(process: NativeDatabaseProcess, p: { cwd: string; cmdline: string; mongoDbPath: string }): string | null {
  const cwd = p.cwd && p.cwd !== '/' ? p.cwd : null;
  switch (process) {
    case 'postgres':
      return argValue(p.cmdline, ['-D']) ?? cwd;
    case 'mysqld':
    case 'mariadbd':
      return argValue(p.cmdline, ['--datadir']) ?? cwd ?? '/var/lib/mysql';
    case 'redis-server':
      return cwd ?? '/var/lib/redis';
    case 'mongod':
      return argValue(p.cmdline, ['--dbpath']) ?? (p.mongoDbPath || null) ?? '/var/lib/mongodb';
  }
}

/** A native database's config folder or file when it lives outside its data folder. */
export function nativeConfigPath(process: NativeDatabaseProcess, p: { cmdline: string; dataDir: string | null; existing: string[] }): string | null {
  switch (process) {
    case 'postgres': {
      const file = postgresConfigFile(p.cmdline);
      if (!file) return null;
      const dir = file.slice(0, file.lastIndexOf('/')) || '/';
      return p.dataDir && within(dir, p.dataDir) ? null : dir;
    }
    case 'mysqld':
    case 'mariadbd':
      return p.existing.includes('/etc/mysql') ? '/etc/mysql' : null;
    case 'redis-server':
      return p.existing.includes('/etc/redis') ? '/etc/redis' : null;
    case 'mongod':
      return argValue(p.cmdline, ['--config', '-f']);
  }
}

/** Docker names an anonymous volume with 64 hex digits. */
function isAnonymous(name: string): boolean {
  return /^[0-9a-f]{64}$/.test(name);
}

function within(p: string, dir: string): boolean {
  return p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`);
}

/**
 * Propose entries from the inventory: named volumes Compose containers mount as data, bind-mount
 * sources outside a Compose directory as data, each Compose directory as an extra entry (it
 * carries the compose and env files), and each native database's data folder (data) and config
 * (extra). Anonymous volumes, other named volumes and the candidate directories are listed as seen.
 *
 * A native database's files can't be copied while it runs. With the run's own stop and start steps
 * (`customSteps`) that is left to them. Otherwise a database run by a systemd unit is stopped
 * through it once the run has agreement (`stopServices`, or `canAsk`: the run asks before it
 * starts), and any other database is refused.
 */
export function proposeEntries(
  inv: HostInventory,
  opts: { customSteps?: boolean; stopServices?: boolean; canAsk?: boolean } = {}
): { proposed: ProposedEntry[]; seen: ProposedEntry[]; refusals: string[]; nativeDatabases: NativeDatabasePlan[] } {
  const compose = new Set(inv.containers.filter((c) => c.composeProject).map((c) => c.name));
  const dirs = inv.composeProjects.map((p) => p.workingDir);
  const volumeNames = [...new Set(inv.mounts.filter((m) => m.type === 'volume' && m.name).map((m) => m.name!))];
  const composeVolumes = volumeNames.filter(
    (n) => !isAnonymous(n) && inv.mounts.some((m) => m.name === n && compose.has(m.container))
  );
  const volumeEntry = (name: string, role: 'data', reason: string): ProposedEntry => ({
    source: `${DOCKER_VOLUME_PREFIX}${name}`,
    role,
    bytes: inv.volumes.get(name) ?? 0,
    reason,
  });
  const proposed: ProposedEntry[] = [];
  const seen: ProposedEntry[] = [];
  for (const name of [...composeVolumes].sort()) {
    const users = inv.mounts.filter((m) => m.name === name).map((m) => m.container);
    proposed.push(volumeEntry(name, 'data', `named volume mounted by ${[...new Set(users)].join(', ')}`));
  }
  const binds = [...new Set(inv.mounts.filter((m) => m.type === 'bind' && m.source).map((m) => m.source))]
    .filter((s) => !SYSTEM_PATHS.some((sys) => within(s, sys)))
    .filter((s) => !dirs.some((d) => within(s, d)))
    .sort();
  for (const source of binds) {
    proposed.push({ source, role: 'data', bytes: inv.sizes.get(source) ?? 0, reason: 'bind-mounted outside a Compose directory' });
  }
  for (const p of inv.composeProjects) {
    proposed.push({
      source: p.workingDir,
      role: 'extra',
      bytes: inv.sizes.get(p.workingDir) ?? 0,
      reason: `Compose project ${p.name}: compose and env files`,
    });
  }
  for (const db of inv.nativeDatabases) {
    const label = db.unit ? `${db.process} %s (${db.unit})` : `${db.process} %s`;
    if (db.dataDir && !proposed.some((e) => e.source === db.dataDir)) {
      proposed.push({ source: db.dataDir, role: 'data', bytes: db.bytes, reason: label.replace('%s', 'data') });
    }
    if (db.configPath && !proposed.some((e) => e.source === db.configPath)) {
      proposed.push({ source: db.configPath, role: 'extra', bytes: 0, reason: label.replace('%s', 'config') });
    }
  }
  for (const name of [...inv.volumes.keys()].sort()) {
    if (composeVolumes.includes(name)) continue;
    const reason = isAnonymous(name)
      ? 'anonymous volume'
      : inv.mounts.some((m) => m.name === name)
        ? 'named volume of a container outside Compose'
        : 'named volume no container mounts';
    seen.push(volumeEntry(name, 'data', reason));
  }
  for (const c of inv.candidates) {
    if (proposed.some((e) => e.source === c.path)) continue;
    seen.push({ source: c.path, role: 'data', bytes: c.bytes, reason: 'directory that often holds data' });
  }
  const refusals: string[] = [];
  const nativeDatabases: NativeDatabasePlan[] = inv.nativeDatabases.map((db) => ({ ...db, action: 'custom', reason: null }));
  if (!opts.customSteps) {
    const unitless = nativeDatabases.filter((d) => !d.unit);
    if (unitless.length > 0) {
      const names = unitless.map((d) => d.process).join(', ');
      const reason =
        `${names} ${unitless.length === 1 ? 'runs outside a container and not as a systemd service' : 'run outside containers and not as systemd services'}, ` +
        `so the archive can't stop ${unitless.length === 1 ? 'it' : 'them'}. Pass --stop and --start with the commands that stop and start ${unitless.length === 1 ? 'it' : 'them'}.`;
      refusals.push(reason);
      for (const d of unitless) Object.assign(d, { action: 'refused', reason });
    }
    const withUnit = nativeDatabases.filter((d) => d.unit);
    if (withUnit.length > 0 && !opts.stopServices && !opts.canAsk) {
      const one = withUnit.length === 1;
      const reason =
        `${withUnit.map((d) => `${d.process} (${d.unit})`).join(', ')} ${one ? 'runs outside a container' : 'run outside containers'}. ` +
        `Add --stop-services to stop ${one ? 'it' : 'them'} during the copy, or pass --stop and --start.`;
      refusals.push(reason);
      for (const d of withUnit) Object.assign(d, { action: 'refused', reason });
    } else {
      for (const d of withUnit) Object.assign(d, { action: 'stop', reason: null });
    }
  }
  return { proposed, seen, refusals, nativeDatabases };
}

/** Measures native database folders: one `size\t<path>\t<bytes>` line per path that exists. */
export function nativeSizesScript(paths: string[]): string {
  return `# native database folders
for p in ${paths.map(shq).join(' ')}; do
  [ -e "$p" ] && printf 'size\\t%s\\t%s\\n' "$p" "$(du -sb "$p" 2>/dev/null | cut -f1)"
done
true
`;
}

export function parseNativeSizes(out: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of out.split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] === 'size' && f[1]) sizes.set(f[1], Number(f[2]) || 0);
  }
  return sizes;
}

/** Reports each unit as `unit\t<name>\t<state>`, from `systemctl is-active`. Changes nothing. */
export function systemctlActiveScript(units: string[]): string {
  return `for u in ${units.map(shq).join(' ')}; do printf 'unit\\t%s\\t%s\\n' "$u" "$(systemctl is-active "$u" 2>/dev/null)"; done\ntrue\n`;
}

/** The units the active script reported as running in any way. */
export function parseActiveUnits(out: string): Set<string> {
  const active = new Set<string>();
  for (const line of out.split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    // A unit that is reloading or changing state is running too, and must be stopped before the copy.
    if (f[0] === 'unit' && f[1] && ['active', 'reloading', 'activating', 'deactivating'].includes(f[2] ?? '')) active.add(f[1]);
  }
  return active;
}

/** Stop or start the units; starting fails unless each is active afterwards. */
export function systemctlScript(action: 'stop' | 'start', units: string[]): string {
  const quoted = units.map(shq).join(' ');
  if (action === 'stop') return `set -e\nsystemctl stop ${quoted}\n`;
  return `set -e\nsystemctl start ${quoted}\nfor u in ${quoted}; do systemctl is-active --quiet "$u" || { echo "$u is not active after start" >&2; exit 1; }; done\n`;
}

/** Images the containers use that have no registry digest: built or loaded on the server. */
export function localImages(inv: HostInventory): string[] {
  const used = new Set(inv.containers.map((c) => c.image));
  return inv.images.filter((i) => !i.hasDigest && used.has(i.ref)).map((i) => i.ref);
}
