/**
 * Phase lists and the root shell scripts `boundary-cli migrate` runs on the server.
 * Every script is safe to rerun after a crash: each one checks what's already done first.
 * See docs/MIGRATE_COMMAND.md.
 */
import path from 'path';
import type { MigrationKind } from '../db/migration-records';
import { moveTargetName } from './lifecycle-update';

export type MigrationPhase =
  | 'preflight'
  | 'snapshot'
  | 'resize-stop'
  | 'resize-apply'
  | 'resize-wait'
  | 'resize-start'
  | 'volume-apply'
  | 'volume-mount'
  | 'copy'
  | 'stop'
  | 'sync'
  | 'switch'
  | 'start';

export interface PhaseOptions {
  kind: MigrationKind;
  /** add-volume only: the plan also resizes the instance. */
  withResize: boolean;
  /** add-volume only: paths to move; without any, the volume is only attached and mounted. */
  movePaths: string[];
  snapshot: boolean;
  /**
   * add-volume only: the instance's own attribute attaches the volume (Scaleway), so a resize apply
   * on the instance also creates and attaches it.
   */
  attachedByServer?: boolean;
}

/**
 * Resize runs in its own stop/start window before any volume work. Terraform's `-target` pulls in
 * a target's dependencies, so applying the volume while a resize is pending would resize the
 * server with the app still running.
 */
export function migrationPhases(opts: PhaseOptions): MigrationPhase[] {
  const phases: MigrationPhase[] = [];
  const resize = opts.kind === 'resize' || opts.withResize;
  if (opts.kind === 'add-volume' && opts.movePaths.length > 0) phases.push('preflight');
  if (opts.snapshot) phases.push('snapshot');
  if (resize) phases.push('resize-stop', 'resize-apply', 'resize-wait', 'resize-start');
  if (opts.kind === 'add-volume') {
    if (!(opts.attachedByServer && resize)) phases.push('volume-apply');
    phases.push('volume-mount');
    if (opts.movePaths.length > 0) phases.push('copy', 'stop', 'sync', 'switch', 'start');
  }
  return phases;
}

/** Phases during which the app is stopped. */
export const DOWNTIME_PHASES: ReadonlySet<MigrationPhase> = new Set([
  'resize-apply',
  'resize-wait',
  'sync',
  'switch',
]);

export function preMigrateName(p: string, migrationId: string): string {
  return `${p}.pre-migrate-${migrationId}`;
}

/** Where a move path's copy lives on the volume; a Docker volume's `<name>/_data` lands at `<name>`. */
export function volumeTarget(mountDirectory: string, p: string): string {
  return path.posix.join(mountDirectory, moveTargetName(p));
}

/** Move paths whose copies would land in the same directory on the volume. */
export function targetCollisions(movePaths: string[]): string[] {
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const p of movePaths) {
    const name = moveTargetName(p);
    const prev = seen.get(name);
    if (prev) out.push(`${prev} and ${p} would both land at <mount_directory>/${name}`);
    seen.set(name, p);
  }
  return out;
}

export function bindFstabLine(mountDirectory: string, p: string): string {
  return `${volumeTarget(mountDirectory, p)} ${p} none bind,nofail,x-systemd.requires-mounts-for=${mountDirectory} 0 0`;
}

/**
 * Problems with the move paths relative to the mount directory, which the schema can't see.
 */
export function movePathProblems(mountDirectory: string, movePaths: string[]): string[] {
  const problems: string[] = [];
  const md = mountDirectory.replace(/\/+$/, '');
  if (!md.startsWith('/') || md === '') problems.push(`mount_directory ${mountDirectory} must be an absolute path`);
  for (const p of movePaths) {
    if (p === md || p.startsWith(`${md}/`)) problems.push(`${p} is already under mount_directory ${md}`);
    if (md.startsWith(`${p}/`)) problems.push(`mount_directory ${md} is inside ${p}`);
  }
  return problems;
}

/** Single-quote a value for bash. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function bashArray(name: string, values: string[]): string {
  return `${name}=(${values.map(shq).join(' ')})`;
}

/**
 * Every script starts with this. The ERR trap names the line and command that failed, and
 * "mark begin|end <name>" prints markers the CLI turns into timed sub-spans in its run log.
 */
export const HEADER = `set -euo pipefail
set -E
trap 'echo "ERROR: line $LINENO: $BASH_COMMAND (exit $?)" >&2' ERR
fail() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "  $*"; }
mark() { echo "@@boundary $1 $2"; }
if [ "$(id -u)" -ne 0 ]; then fail "must run as root"; fi
`;

/** Remove fstab lines whose mount point is $1, keeping a one-time backup. */
const FSTAB_HELPERS = `backup_fstab() { [ -e "/etc/fstab.boundary-$MIGRATION_ID.bak" ] || cp -p /etc/fstab "/etc/fstab.boundary-$MIGRATION_ID.bak"; }
drop_fstab_mountpoint() { backup_fstab; awk -v t="$1" '$2 != t' /etc/fstab > /etc/fstab.boundary-tmp && cat /etc/fstab.boundary-tmp > /etc/fstab && rm -f /etc/fstab.boundary-tmp; }
drop_fstab_line() { backup_fstab; grep -vxF -- "$1" /etc/fstab > /etc/fstab.boundary-tmp || true; cat /etc/fstab.boundary-tmp > /etc/fstab && rm -f /etc/fstab.boundary-tmp; }
add_fstab_line() { grep -qxF -- "$1" /etc/fstab || { backup_fstab; echo "$1" >> /etc/fstab; }; }
`;

/**
 * fstab mounts with nofail aren't ordered before local-fs.target, so after a reboot Docker could
 * start before the volume is mounted and write beneath the bind mount. For moved paths inside
 * Docker's root directory, a drop-in makes docker.service require the mounts.
 */
const DOCKER_DROPIN = `docker_requires_mounts() {
  command -v docker >/dev/null 2>&1 || return 0
  root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  [ -n "$root" ] || return 0
  under=()
  for p in "\${PATHS[@]}"; do case "$p" in "$root"/*) under+=("$p");; esac; done
  [ "\${#under[@]}" -gt 0 ] || return 0
  mkdir -p /etc/systemd/system/docker.service.d
  conf="/etc/systemd/system/docker.service.d/boundary-volume-$MIGRATION_ID.conf"
  printf '[Unit]\\nRequiresMountsFor=%s\\n' "$MOUNT_DIR \${under[*]}" > "$conf"
  systemctl daemon-reload
  log "docker.service now requires the mounts at boot: $conf"
}
`;

/** Paths exist, aren't mount points, fit on the volume; rsync is installed. */
export function preflightScript(params: { movePaths: string[]; sizeGb: number }): string {
  return `${HEADER}${bashArray('PATHS', params.movePaths)}
SIZE_BYTES=${Math.floor(params.sizeGb * 1000 ** 3)}
command -v rsync >/dev/null || fail "rsync is not installed on the server (apt-get install -y rsync)"
total=0
for p in "\${PATHS[@]}"; do
  [ -d "$p" ] || fail "$p is not a directory"
  if mountpoint -q "$p"; then fail "$p is already a mount point"; fi
  mark begin "du $p"
  n=$(du -sb "$p" | cut -f1)
  mark end "du $p"
  log "$p: $n bytes, $(find "$p" -xdev | wc -l) entries"
  total=$((total + n))
done
limit=$((SIZE_BYTES * 9 / 10))
if [ "$total" -gt "$limit" ]; then fail "data to move ($total bytes) needs more than 90% of the \${SIZE_BYTES}-byte volume"; fi
log "total $total bytes; volume $SIZE_BYTES bytes"
`;
}

/**
 * Read-only snapshot of the server for the run log: size, disks, mounts, fstab, recent kernel
 * messages. Never fails; each section prints what it can.
 */
export function serverStateScript(params: { mountDirectory?: string | undefined; movePaths?: string[] | undefined } = {}): string {
  const paths = [params.mountDirectory, ...(params.movePaths ?? [])].filter((p): p is string => Boolean(p));
  return `section() { echo; echo "== $1"; shift; "$@" 2>&1 || echo "(exit $?)"; }
section "date / uptime / boot id" sh -c 'date -u; uptime; cat /proc/sys/kernel/random/boot_id'
section "kernel" uname -a
section "cpus" nproc
section "memory" free -m
section "filesystems" df -hT -x tmpfs -x devtmpfs -x squashfs -x overlay
section "block devices" lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,UUID
section "disks by id" ls -l /dev/disk/by-id/
section "mounts" findmnt -l -t ext4,xfs,btrfs,vfat,none -o TARGET,SOURCE,FSTYPE,OPTIONS
section "fstab" cat /etc/fstab
section "boundary volume_path" cat /etc/boundary/volume_path
${paths.map((p) => `section ${shq(`ls -ld ${p} ${p}.pre-migrate-*`)} sh -c ${shq(`ls -ld ${shq(p)} ${shq(p)}.pre-migrate-* 2>/dev/null`)}`).join('\n')}
section "failed units" systemctl --failed --no-legend
section "kernel messages (last 40)" sh -c 'dmesg -T 2>/dev/null | tail -n 40'
section "rsync" sh -c 'rsync --version | head -1'
`;
}

/** Linux boot id; changes when the server reboots. */
export const BOOT_ID_COMMAND = 'cat /proc/sys/kernel/random/boot_id';

/**
 * Find the volume by its stable device path, format it only if it's blank and the expected size,
 * replace any provider automount with a mount at mount_directory, and persist it in fstab by UUID.
 */
export function mountScript(params: {
  migrationId: string;
  device: string;
  mountDirectory: string;
  sizeGb: number;
}): string {
  return `${HEADER}${FSTAB_HELPERS}MIGRATION_ID=${shq(params.migrationId)}
DEVICE=${shq(params.device)}
MOUNT_DIR=${shq(params.mountDirectory)}
SIZE_GB=${Math.floor(params.sizeGb)}
mark begin "wait for $DEVICE"
waited=0
while [ ! -e "$DEVICE" ] && [ "$waited" -lt 120 ]; do sleep 2; waited=$((waited + 2)); done
mark end "wait for $DEVICE"
[ -e "$DEVICE" ] || { ls -l /dev/disk/by-id/ >&2 || true; lsblk >&2 || true; fail "volume device $DEVICE did not appear after \${waited}s"; }
dev=$(readlink -f "$DEVICE")
log "volume device $DEVICE -> $dev (appeared after \${waited}s)"
log "$dev: $(blockdev --getsize64 "$dev") bytes, filesystem: $(blkid -o value -s TYPE "$dev" 2>/dev/null || echo none)"
rootdev=$(readlink -f "$(findmnt -n -o SOURCE /)")
case "$rootdev" in "$dev"|"$dev"[0-9]*|"$dev"p[0-9]*) fail "$dev holds the root filesystem";; esac

if mountpoint -q "$MOUNT_DIR"; then
  src=$(readlink -f "$(findmnt -n -o SOURCE --mountpoint "$MOUNT_DIR")")
  [ "$src" = "$dev" ] || fail "$MOUNT_DIR is already a mount point for $src"
  log "$MOUNT_DIR already mounted from $dev"
else
  for t in $(findmnt -n -o TARGET --source "$dev" 2>/dev/null || true); do
    log "unmounting provider mount $t"
    umount "$t"
    drop_fstab_mountpoint "$t"
  done
  fstype=$(blkid -o value -s TYPE "$dev" 2>/dev/null || true)
  if [ -z "$fstype" ]; then
    size=$(blockdev --getsize64 "$dev")
    min=$((SIZE_GB * 1000 * 1000 * 1000 * 9 / 10))
    max=$((SIZE_GB * 1024 * 1024 * 1024 * 11 / 10))
    if [ "$size" -lt "$min" ] || [ "$size" -gt "$max" ]; then fail "$dev is $size bytes, not the expected \${SIZE_GB} GB volume; not formatting it"; fi
    log "formatting blank $dev as ext4"
    mark begin "mkfs.ext4"
    mkfs.ext4 -q "$dev"
    mark end "mkfs.ext4"
    fstype=ext4
  fi
  uuid=$(blkid -o value -s UUID "$dev")
  [ -n "$uuid" ] || fail "no filesystem UUID on $dev"
  mkdir -p "$MOUNT_DIR"
  drop_fstab_mountpoint "$MOUNT_DIR"
  add_fstab_line "UUID=$uuid $MOUNT_DIR $fstype defaults,nofail,noatime 0 2"
  systemctl daemon-reload 2>/dev/null || true
  mount "$MOUNT_DIR"
  log "mounted $dev at $MOUNT_DIR: $(findmnt -n -o SOURCE,FSTYPE,OPTIONS --mountpoint "$MOUNT_DIR")"
fi
mkdir -p /etc/boundary
echo "$MOUNT_DIR" > /etc/boundary/volume_path
`;
}

/**
 * Fail if a running container mounts a move path (or a directory holding one), or a process
 * still has a file open for writing under one. Runs after the stop and before the final copy, so
 * a stop that missed a writer fails while the originals are intact. Processes in other mount
 * namespaces show their own paths in /proc, which is why containers are checked through Docker.
 */
export function openWritersScript(params: { movePaths: string[] }): string {
  return `${HEADER}${bashArray('PATHS', params.movePaths)}
found=0
mark begin "open writers"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  ids=$(docker ps -q)
  if [ -n "$ids" ]; then
    while read -r name sources; do
      for src in \${sources//|/ }; do
        for p in "\${PATHS[@]}"; do
          case "$src/" in "$p"/*) echo "CONTAINER $name mounts $src" >&2; found=1;;
            *) case "$p/" in "$src"/*) echo "CONTAINER $name mounts $src, which holds $p" >&2; found=1;; esac;;
          esac
        done
      done
    done < <(docker inspect --format '{{.Name}} {{range .Mounts}}{{.Source}}|{{end}}' $ids)
  fi
fi
for p in "\${PATHS[@]}"; do
  while read -r fd target; do
    [ -n "$fd" ] || continue
    pid=\${fd#/proc/}; pid=\${pid%%/*}; n=\${fd##*/}
    flags=$(awk '/^flags:/ {print $2}' "/proc/$pid/fdinfo/$n" 2>/dev/null || true)
    if [ $(( 0\${flags:-0} & 3 )) -ne 0 ]; then
      echo "WRITER pid $pid ($(cat "/proc/$pid/comm" 2>/dev/null || echo '?')): $target" >&2
      found=1
    fi
  done < <(find /proc/[0-9]*/fd -mindepth 1 -maxdepth 1 \\( -lname "$p" -o -lname "$p/*" \\) -printf '%h/%f %l\\n' 2>/dev/null || true)
done
mark end "open writers"
[ "$found" -eq 0 ] || fail "containers or processes can still write to the paths being moved; the stop steps must stop them"
log "no process has files open for writing under \${PATHS[*]}"
`;
}

/** rsync each path onto the volume. `final` adds --delete and skips the free-space check. */
export function copyScript(params: { movePaths: string[]; mountDirectory: string; final: boolean }): string {
  return `${HEADER}${bashArray('PATHS', params.movePaths)}
${bashArray('TARGETS', params.movePaths.map((p) => volumeTarget(params.mountDirectory, p)))}
MOUNT_DIR=${shq(params.mountDirectory)}
mountpoint -q "$MOUNT_DIR" || fail "$MOUNT_DIR is not mounted"
${
  params.final
    ? ''
    : `need=0
for p in "\${PATHS[@]}"; do need=$((need + $(du -sb "$p" | cut -f1))); done
avail=$(df -B1 --output=avail "$MOUNT_DIR" | tail -1 | tr -d ' ')
if [ "$need" -ge "$avail" ]; then fail "need $need bytes on $MOUNT_DIR, $avail available"; fi
`
}for i in "\${!PATHS[@]}"; do
  p="\${PATHS[$i]}"
  dest="\${TARGETS[$i]}"
  mkdir -p "$dest"
  log "rsync $p/ -> $dest/"
  mark begin "rsync $p"
  rsync -aHAX --numeric-ids --stats${params.final ? ' --delete' : ''} "$p/" "$dest/"
  mark end "rsync $p"
done${
    params.final
      ? `
# Anything that changed since the copy means something is still writing. The pause gives a
# writer that opens files only now and then a chance to show up.
sleep 2
for i in "\${!PATHS[@]}"; do
  p="\${PATHS[$i]}"
  changed=$(rsync -aHAXn --numeric-ids --delete --itemize-changes "$p/" "\${TARGETS[$i]}/" | head -20)
  [ -z "$changed" ] || { echo "$changed" >&2; fail "$p changed after the final copy, so something is still writing to it"; }
done
log "nothing changed in the 2 s after the final copy"`
      : ''
  }
log "$MOUNT_DIR: $(df -h --output=used,avail,pcent "$MOUNT_DIR" | tail -1)"
`;
}

/**
 * Move each original aside and bind-mount its copy on the volume in its place.
 * Reruns pick up where a crash left off: an existing .pre-migrate dir or mount is reused.
 */
export function switchScript(params: { migrationId: string; movePaths: string[]; mountDirectory: string }): string {
  return `${HEADER}${FSTAB_HELPERS}MIGRATION_ID=${shq(params.migrationId)}
${bashArray('PATHS', params.movePaths)}
${bashArray('LINES', params.movePaths.map((p) => bindFstabLine(params.mountDirectory, p)))}
${bashArray('TARGETS', params.movePaths.map((p) => volumeTarget(params.mountDirectory, p)))}
MOUNT_DIR=${shq(params.mountDirectory)}
mountpoint -q "$MOUNT_DIR" || fail "$MOUNT_DIR is not mounted"
for i in "\${!PATHS[@]}"; do
  p="\${PATHS[$i]}"
  line="\${LINES[$i]}"
  old="$p.pre-migrate-$MIGRATION_ID"
  src="\${TARGETS[$i]}"
  [ -d "$src" ] || fail "$src is missing; the copy phase did not finish"
  if mountpoint -q "$p"; then log "$p already bind-mounted"; continue; fi
  if [ ! -e "$old" ]; then mv "$p" "$old"; log "moved $p aside to $old"; fi
  if [ ! -d "$p" ]; then
    mkdir "$p"
    chown --reference="$old" "$p"
    chmod --reference="$old" "$p"
  fi
  add_fstab_line "$line"
  systemctl daemon-reload 2>/dev/null || true
  mount "$p"
  log "bind-mounted $src at $p"
done
${DOCKER_DROPIN}docker_requires_mounts
`;
}

/** Undo `switchScript`: unmount, drop the fstab lines, and put the originals back. */
export function unswitchScript(params: { migrationId: string; movePaths: string[]; mountDirectory: string }): string {
  return `${HEADER}${FSTAB_HELPERS}MIGRATION_ID=${shq(params.migrationId)}
${bashArray('PATHS', params.movePaths)}
${bashArray('LINES', params.movePaths.map((p) => bindFstabLine(params.mountDirectory, p)))}
for i in "\${!PATHS[@]}"; do
  p="\${PATHS[$i]}"
  old="$p.pre-migrate-$MIGRATION_ID"
  if mountpoint -q "$p"; then umount "$p"; log "unmounted $p"; fi
  drop_fstab_line "\${LINES[$i]}"
  if [ -e "$old" ]; then
    if [ -e "$p" ]; then rmdir "$p" || fail "$p is not empty after unmounting; leaving $old in place"; fi
    mv "$old" "$p"
    log "restored $p"
  fi
done
rm -f "/etc/systemd/system/docker.service.d/boundary-volume-$MIGRATION_ID.conf"
systemctl daemon-reload 2>/dev/null || true
`;
}

/** Delete the originals kept by `switchScript`. Refuses unless each path is still bind-mounted. */
export function cleanupScript(params: { migrationId: string; movePaths: string[] }): string {
  return `${HEADER}MIGRATION_ID=${shq(params.migrationId)}
${bashArray('PATHS', params.movePaths)}
for p in "\${PATHS[@]}"; do
  old="$p.pre-migrate-$MIGRATION_ID"
  [ -e "$old" ] || { log "$old already removed"; continue; }
  mountpoint -q "$p" || fail "$p is not bind-mounted from the volume; keeping $old"
  rm -rf -- "$old"
  log "removed $old"
done
`;
}

/** Stable device path for a volume, from its values in `terraform show -json` state. */
export function volumeDevicePath(volumeType: string, values: Record<string, unknown>): string {
  switch (volumeType) {
    case 'vultr_block_storage': {
      const mountId = values['mount_id'];
      if (typeof mountId !== 'string' || !mountId) throw new Error('vultr_block_storage has no mount_id in state');
      return `/dev/disk/by-id/virtio-${mountId}`;
    }
    case 'hcloud_volume': {
      const dev = values['linux_device'];
      if (typeof dev !== 'string' || !dev) throw new Error('hcloud_volume has no linux_device in state');
      return dev;
    }
    case 'digitalocean_volume': {
      const name = values['name'];
      if (typeof name !== 'string' || !name) throw new Error('digitalocean_volume has no name in state');
      return `/dev/disk/by-id/scsi-0DO_Volume_${name}`;
    }
    case 'scaleway_block_volume': {
      // State id is {zone}/{uuid}; the guest sees the SBS volume under its bare uuid.
      const id = values['id'];
      if (typeof id !== 'string' || !id) throw new Error('scaleway_block_volume has no id in state');
      return `/dev/disk/by-id/scsi-0SCW_sbs_volume-${id.slice(id.lastIndexOf('/') + 1)}`;
    }
    default:
      throw new Error(`No device path rule for ${volumeType}`);
  }
}
