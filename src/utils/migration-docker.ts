/**
 * Default stop, start and verify for `boundary-cli migrate` on a Docker host, used when
 * lifecycle.migrate has no stop/start steps. A probe of the server decides whether the defaults
 * are safe; the verify compares the server after the migration with a baseline taken before it.
 * See docs/MIGRATE_COMMAND.md.
 */
import { HEADER, shq } from './migration-recipes';

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  /** Compose project and service, when compose started the container. */
  project?: string;
  service?: string;
  /** Compose services this one depends on (com.docker.compose.depends_on). */
  dependsOn: string[];
  /** Removed when it stops: `docker run --rm` or `compose run`. */
  oneOff: boolean;
  restartPolicy: string;
  status: string;
  exitCode: number;
  oomKilled: boolean;
  startedAt: string;
  restartCount: number;
  hasHealthcheck: boolean;
  /** Named volumes the container mounts. */
  volumes: string[];
  health?: string;
  /** Output of the most recent healthcheck. */
  healthOutput?: string;
}

export interface HostListener {
  address: string;
  process: string;
  inContainer: boolean;
}

export interface DockerProbe {
  docker: boolean;
  swarm: string;
  containers: DockerContainer[];
  listeners: HostListener[];
  /** Other runtimes with workloads: running k3s, microk8s or kubelet services, or podman containers. */
  runtimes: string[];
  curl: boolean;
}

export interface DockerStatus {
  takenAt: string;
  containers: DockerContainer[];
  /** HTTPS status code per domain, requested on the server through 127.0.0.1; "000" when it failed. */
  http: Record<string, string>;
  /** Log lines matching ERROR_PATTERN per container id, since `logsSince`. */
  errorLines?: Record<string, number>;
  logsSince?: string;
}

/** What migrate stores for a run that uses the Docker defaults. */
export interface DockerAppState {
  /** Containers stopped by the default stop, in start order. */
  containers: { id: string; name: string; level: number }[];
  domains: string[];
  /** curl is installed on the server, so verify can request the domains. */
  curl: boolean;
  baseline?: DockerStatus;
  /** Set when the default stop starts; cleared once start and verify pass. */
  stoppedAt?: string;
}

export interface DockerAssessment {
  /** Reasons the defaults can't be used; the user needs lifecycle.migrate stop/start. */
  blockers: string[];
  /** Reasons to be careful; printed with the migration and before the confirmation. */
  warnings: string[];
  containers: DockerContainer[];
}

const ERROR_PATTERN = 'error|exception|traceback|fatal|panic';

/** Processes that listen on a stock Ubuntu Docker host. */
const SYSTEM_LISTENERS = new Set([
  'sshd',
  'systemd',
  'systemd-resolve',
  'systemd-network',
  'docker-proxy',
  'dockerd',
  'containerd',
  'chronyd',
  'rpcbind',
]);

const ID_RE = /^[0-9a-f]{12,64}$/;
const DOMAIN_RE = /^[A-Za-z0-9.-]+$/;

function section(output: string, name: string): string {
  const parts = output.split(/^@@section (\S+)$/m);
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i] === name) return (parts[i + 1] ?? '').trim();
  }
  return '';
}

/** Read-only: Docker, its running containers, non-Docker listeners, other runtimes, curl. */
export function dockerProbeScript(): string {
  return `${HEADER}
echo "@@section docker"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo yes; else echo no; fi
echo "@@section swarm"
docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null || true
echo "@@section containers"
ids=$(docker ps -q 2>/dev/null || true)
if [ -n "$ids" ]; then docker inspect $ids; else echo '[]'; fi
echo "@@section listeners"
{ ss -ltnpH 2>/dev/null || true; } | while read -r _ _ _ local _ users; do
  pid=$(printf '%s' "\${users:-}" | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p')
  name=$(printf '%s' "\${users:-}" | sed -n 's/^users:(("\\([^"]*\\)".*/\\1/p')
  [ -n "$name" ] || continue
  cg=no
  [ -n "$pid" ] && grep -qE 'docker|containerd' "/proc/$pid/cgroup" 2>/dev/null && cg=yes
  echo "$local $name $cg"
done
echo "@@section runtimes"
for unit in k3s k3s-agent snap.microk8s.daemon-kubelite kubelet; do
  if systemctl is-active --quiet "$unit" 2>/dev/null; then echo "$unit"; fi
done
if command -v podman >/dev/null 2>&1 && [ -n "$(podman ps -q 2>/dev/null || true)" ]; then echo podman; fi
echo "@@section curl"
if command -v curl >/dev/null 2>&1; then echo yes; else echo no; fi
`;
}

function parseInspect(text: string): DockerContainer[] {
  if (!text) return [];
  const raw = JSON.parse(text) as any[];
  return raw.map((c) => {
    const labels: Record<string, string> = c?.Config?.Labels ?? {};
    const healthLog: any[] = c?.State?.Health?.Log ?? [];
    const test: unknown[] = c?.Config?.Healthcheck?.Test ?? [];
    const lastOutput = healthLog.length > 0 ? String(healthLog[healthLog.length - 1]?.Output ?? '').trim() : '';
    const dependsOn = (labels['com.docker.compose.depends_on'] ?? '')
      .split(',')
      .map((d) => d.split(':')[0]!.trim())
      .filter(Boolean);
    return {
      id: String(c.Id),
      name: String(c.Name ?? '').replace(/^\//, ''),
      image: String(c?.Config?.Image ?? ''),
      ...(labels['com.docker.compose.project'] ? { project: labels['com.docker.compose.project'] } : {}),
      ...(labels['com.docker.compose.service'] ? { service: labels['com.docker.compose.service'] } : {}),
      dependsOn,
      oneOff: c?.HostConfig?.AutoRemove === true || labels['com.docker.compose.oneoff'] === 'True',
      restartPolicy: String(c?.HostConfig?.RestartPolicy?.Name || 'no'),
      status: String(c?.State?.Status ?? 'unknown'),
      exitCode: Number(c?.State?.ExitCode ?? 0),
      oomKilled: c?.State?.OOMKilled === true,
      startedAt: String(c?.State?.StartedAt ?? ''),
      restartCount: Number(c?.RestartCount ?? 0),
      hasHealthcheck: test.length > 0 && test[0] !== 'NONE',
      volumes: ((c?.Mounts ?? []) as any[]).filter((m) => m?.Type === 'volume' && m?.Name).map((m) => String(m.Name)),
      ...(c?.State?.Health?.Status ? { health: String(c.State.Health.Status) } : {}),
      ...(lastOutput ? { healthOutput: lastOutput.slice(-500) } : {}),
    };
  });
}

export function parseDockerProbe(output: string): DockerProbe {
  const listeners = section(output, 'listeners')
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 3)
    .map(([address, process, cg]) => ({ address: address!, process: process!, inContainer: cg === 'yes' }));
  return {
    docker: section(output, 'docker') === 'yes',
    swarm: section(output, 'swarm'),
    containers: parseInspect(section(output, 'containers')),
    listeners,
    runtimes: section(output, 'runtimes').split('\n').map((s) => s.trim()).filter(Boolean),
    curl: section(output, 'curl') === 'yes',
  };
}

/**
 * Start order: a compose service starts after the services it depends on in the same project.
 * Containers without compose labels, and dependencies that aren't running, don't constrain it.
 */
export function startLevels(containers: DockerContainer[]): Map<string, number> {
  const byService = new Map<string, DockerContainer[]>();
  for (const c of containers) {
    if (!c.project || !c.service) continue;
    const key = `${c.project}/${c.service}`;
    byService.set(key, [...(byService.get(key) ?? []), c]);
  }
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const level = (c: DockerContainer): number => {
    const known = levels.get(c.id);
    if (known !== undefined) return known;
    if (visiting.has(c.id)) return 0;
    visiting.add(c.id);
    let l = 0;
    for (const dep of c.dependsOn) {
      for (const d of byService.get(`${c.project}/${dep}`) ?? []) l = Math.max(l, level(d) + 1);
    }
    visiting.delete(c.id);
    levels.set(c.id, l);
    return l;
  };
  for (const c of containers) level(c);
  return levels;
}

/** Decide whether the default stop/start/verify can run on this server. */
export function assessDockerDefaults(
  probe: DockerProbe,
  domains: string[],
  opts: { hasVerifySteps?: boolean } = {}
): DockerAssessment {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const names = (cs: DockerContainer[]) => cs.map((c) => c.name).join(', ');
  if (!probe.docker) {
    blockers.push('Docker is not running on the server, so there are no containers for the defaults to stop and start.');
    return { blockers, warnings, containers: [] };
  }
  if (probe.swarm === 'active') {
    blockers.push('The server is a Docker Swarm node; Swarm restarts stopped tasks itself.');
  }
  for (const r of probe.runtimes) {
    blockers.push(`${r} is running workloads the defaults can't stop.`);
  }
  const running = probe.containers;
  if (running.length === 0) {
    blockers.push('No containers are running, so the defaults would stop nothing.');
  }
  const oneOff = running.filter((c) => c.oneOff);
  if (oneOff.length > 0) {
    blockers.push(`One-off containers are running (${names(oneOff)}). Docker removes them when they stop, so they can't be started again. Wait for them to finish.`);
  }
  const restarting = running.filter((c) => c.status === 'restarting');
  if (restarting.length > 0) {
    blockers.push(`Containers are restarting before the migration (${names(restarting)}). Fix them first.`);
  }
  const unhealthy = running.filter((c) => c.health === 'unhealthy');
  if (unhealthy.length > 0) {
    blockers.push(`Containers are unhealthy before the migration (${names(unhealthy)}). Fix them first.`);
  }
  const paused = running.filter((c) => c.status === 'paused');
  if (paused.length > 0) {
    blockers.push(`Containers are paused (${names(paused)}); unpause or stop them first.`);
  }

  const hostListeners = probe.listeners.filter((l) => !l.inContainer && !SYSTEM_LISTENERS.has(l.process));
  if (hostListeners.length > 0) {
    const list = [...new Set(hostListeners.map((l) => `${l.process} on ${l.address}`))].join(', ');
    warnings.push(
      `Processes outside Docker are listening: ${list}. The defaults don't stop or check them. ` +
        'If one of them holds data, set lifecycle.migrate stop and start.'
    );
  }
  const checked = running.filter((c) => c.hasHealthcheck);
  if (running.length > 0 && checked.length === 0 && !opts.hasVerifySteps) {
    warnings.push(
      'No container has a Docker healthcheck, so verify can only check that the containers keep running' +
        (domains.length > 0 ? ' and that the domains answer as they did before' : '') +
        '. Add lifecycle.migrate.verify for a check of the app itself.'
    );
  }
  if (domains.length > 0 && !probe.curl) {
    warnings.push('curl is not installed on the server, so verify skips the HTTPS checks of the domains.');
  }
  return { blockers, warnings, containers: running };
}

/** Domains verify requests on the server: networking.domains without wildcards. */
export function verifyDomains(config: unknown): string[] {
  const domains: unknown = (config as any)?.infrastructure?.networking?.domains;
  if (!Array.isArray(domains)) return [];
  return [...new Set(domains.map(String).filter((d) => !d.includes('*') && DOMAIN_RE.test(d)))];
}

export function dockerAppState(containers: DockerContainer[], domains: string[], curl: boolean): DockerAppState {
  const levels = startLevels(containers);
  return {
    curl,
    containers: containers
      .map((c) => ({ id: c.id, name: c.name, level: levels.get(c.id) ?? 0 }))
      .sort((a, b) => a.level - b.level || a.name.localeCompare(b.name)),
    domains,
  };
}

function groups(app: DockerAppState, reverse: boolean): string[][] {
  const byLevel = new Map<number, string[]>();
  for (const c of app.containers) {
    if (!ID_RE.test(c.id)) throw new Error(`Unexpected container id ${c.id}`);
    byLevel.set(c.level, [...(byLevel.get(c.level) ?? []), c.id]);
  }
  const levels = [...byLevel.keys()].sort((a, b) => (reverse ? b - a : a - b));
  return levels.map((l) => byLevel.get(l)!);
}

/** Stop dependents before what they depend on. Each container gets its own stop timeout. */
export function dockerStopScript(app: DockerAppState): string {
  const lines = groups(app, true).map((ids, i) => `mark begin docker-stop-${i + 1}\ndocker stop ${ids.map(shq).join(' ')} >/dev/null\nmark end docker-stop-${i + 1}`);
  return `${HEADER}\n${lines.join('\n')}\n`;
}

/**
 * Start dependencies first. Before the next group, wait up to two minutes for this group's
 * healthchecks to pass, as compose's `service_healthy` would; verify reports any that never do.
 * `docker start` on a running container does nothing.
 */
export function dockerStartScript(app: DockerAppState): string {
  const all = groups(app, false);
  const lines = all.map((ids, i) => {
    const list = ids.map(shq).join(' ');
    const wait = i < all.length - 1 ? `\nwait_healthy ${list}` : '';
    return `mark begin docker-start-${i + 1}\ndocker start ${list} >/dev/null${wait}\nmark end docker-start-${i + 1}`;
  });
  return `${HEADER}
wait_healthy() {
  for id in "$@"; do
    for _ in $(seq 1 60); do
      s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo gone)
      if [ "$s" != starting ]; then break; fi
      sleep 2
    done
  done
}
${lines.join('\n')}
`;
}

/**
 * Read-only: inspect the containers, request each domain over HTTPS through 127.0.0.1, and
 * optionally count error-looking log lines since `logsSince` (a Docker --since value).
 */
export function dockerStatusScript(params: { ids: string[]; domains: string[]; curl: boolean; logsSince?: string }): string {
  for (const id of params.ids) if (!ID_RE.test(id)) throw new Error(`Unexpected container id ${id}`);
  for (const d of params.domains) if (!DOMAIN_RE.test(d)) throw new Error(`Unexpected domain ${d}`);
  const ids = params.ids.map(shq).join(' ');
  const http = params.curl
    ? params.domains
        .map(
          (d) =>
            `code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 --resolve ${shq(`${d}:443:127.0.0.1`)} ${shq(`https://${d}/`)} 2>/dev/null || true); echo ${shq(d)} "\${code:-000}"`
        )
        .join('\n')
    : '';
  const logs = params.logsSince
    ? params.ids
        .map(
          (id) =>
            `n=$(docker logs --since ${shq(params.logsSince!)} ${shq(id)} 2>&1 | grep -ciE ${shq(ERROR_PATTERN)} || true); echo ${shq(id)} "\${n:-0}"`
        )
        .join('\n')
    : '';
  return `${HEADER}
echo "@@section containers"
docker inspect ${ids} 2>/dev/null || true
echo "@@section http"
${http}
echo "@@section logs"
${logs}
`;
}

export function parseDockerStatus(output: string, takenAt: string, logsSince?: string): DockerStatus {
  const containersText = section(output, 'containers');
  const http: Record<string, string> = {};
  for (const line of section(output, 'http').split('\n')) {
    const [d, code] = line.trim().split(/\s+/);
    if (d && code) http[d] = code;
  }
  const errorLines: Record<string, number> = {};
  for (const line of section(output, 'logs').split('\n')) {
    const [id, n] = line.trim().split(/\s+/);
    if (id && n !== undefined) errorLines[id] = Number(n) || 0;
  }
  return {
    takenAt,
    containers: containersText.startsWith('[') ? parseInspect(containersText) : [],
    http,
    ...(logsSince ? { errorLines, logsSince } : {}),
  };
}

export interface StatusComparison {
  /** Not ready yet; failures once the wait runs out. */
  pending: string[];
  failures: string[];
  /** Differences that don't fail the run. */
  notes: string[];
}

function httpBroken(code: string | undefined): boolean {
  return !code || code === '000' || Number(code) >= 500;
}

/** Compare the server with the baseline taken before the app was stopped. */
export function compareDockerStatus(baseline: DockerStatus, current: DockerStatus): StatusComparison {
  const pending: string[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const now = new Map(current.containers.map((c) => [c.id, c]));
  for (const before of baseline.containers) {
    const c = now.get(before.id);
    if (!c) {
      failures.push(`${before.name} no longer exists`);
      continue;
    }
    if (c.oomKilled) {
      failures.push(`${c.name} was killed for running out of memory`);
      continue;
    }
    if (c.status === 'restarting') {
      pending.push(`${c.name} is restarting (exit code ${c.exitCode})`);
      continue;
    }
    if (c.status !== 'running') {
      failures.push(`${c.name} is ${c.status} (exit code ${c.exitCode})`);
      continue;
    }
    if (c.hasHealthcheck && c.health !== 'healthy') {
      const out = c.healthOutput ? `: ${c.healthOutput.split('\n').slice(-3).join(' ').slice(0, 300)}` : '';
      pending.push(`${c.name} is ${c.health ?? 'not reporting health'}${out}`);
    }
  }
  for (const [domain, before] of Object.entries(baseline.http)) {
    if (httpBroken(before)) continue;
    const after = current.http[domain];
    if (httpBroken(after)) {
      pending.push(`https://${domain}/ answered ${after ?? 'nothing'} (before: ${before})`);
    } else if (after !== before) {
      notes.push(`https://${domain}/ answers ${after}; it answered ${before} before the migration`);
    }
  }
  return { pending, failures, notes };
}

/** Containers that restarted between two readings taken after the app was up. */
export function restartedBetween(first: DockerStatus, second: DockerStatus): string[] {
  const earlier = new Map(first.containers.map((c) => [c.id, c]));
  const out: string[] = [];
  for (const c of second.containers) {
    const e = earlier.get(c.id);
    if (!e) continue;
    const n = c.restartCount - e.restartCount;
    if (n > 0 || c.startedAt !== e.startedAt) {
      out.push(`${c.name} restarted${n > 0 ? ` ${n} time${n === 1 ? '' : 's'}` : ''} while verify watched it`);
    }
  }
  return out;
}

/**
 * Containers whose rate of error-looking log lines since the start is well above the rate before
 * the stop. Only a hint: the pattern also matches log lines that aren't errors.
 */
export function errorRateNotes(
  before: { counts: Record<string, number>; minutes: number },
  after: { counts: Record<string, number>; minutes: number },
  names: Map<string, string>
): string[] {
  const out: string[] = [];
  for (const [id, n] of Object.entries(after.counts)) {
    const rateAfter = n / Math.max(1, after.minutes);
    const rateBefore = (before.counts[id] ?? 0) / Math.max(1, before.minutes);
    if (n >= 5 && rateAfter > 3 * rateBefore + 1) {
      out.push(
        `${names.get(id) ?? id.slice(0, 12)} logged ${n} lines matching /${ERROR_PATTERN}/i since it started ` +
          `(${rateAfter.toFixed(1)}/min, ${rateBefore.toFixed(1)}/min before)`
      );
    }
  }
  return out;
}

/** How far back the baseline counts error-looking log lines. */
export const BASELINE_LOG_MINUTES = 10;

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  /** com.docker.compose.volume: the name in the compose file, without the project prefix. */
  composeName?: string;
  composeProject?: string;
}

export interface ResolvedDockerVolume {
  ref: string;
  name: string;
  path: string;
  /** Containers, running or not, that mount the volume. */
  usedBy: string[];
}

/** Read-only: every Docker volume as `docker volume inspect` JSON, and the containers using each. */
export function dockerVolumesScript(): string {
  return `${HEADER}
names=$(docker volume ls -q)
echo "@@section volumes"
if [ -n "$names" ]; then docker volume inspect $names; else echo '[]'; fi
echo "@@section users"
for n in $names; do echo "$n $(docker ps -a --filter "volume=$n" --format '{{.Names}}' | tr '\n' ' ')"; done
`;
}

/** Container names per volume, from the users section of dockerVolumesScript's output. */
export function parseDockerVolumeUsers(output: string): Map<string, string[]> {
  const users = new Map<string, string[]>();
  for (const line of section(output, 'users').split('\n')) {
    const [name, ...containers] = line.trim().split(/\s+/);
    if (name) users.set(name, containers.filter(Boolean));
  }
  return users;
}

export function parseDockerVolumes(output: string): DockerVolume[] {
  const text = section(output, 'volumes');
  if (!text.startsWith('[')) return [];
  return (JSON.parse(text) as any[]).map((v) => {
    const labels: Record<string, string> = v?.Labels ?? {};
    return {
      name: String(v.Name),
      driver: String(v.Driver ?? ''),
      mountpoint: String(v.Mountpoint ?? ''),
      ...(labels['com.docker.compose.volume'] ? { composeName: labels['com.docker.compose.volume'] } : {}),
      ...(labels['com.docker.compose.project'] ? { composeProject: labels['com.docker.compose.project'] } : {}),
    };
  });
}

/**
 * Match a `docker-volume:<name>` reference: the volume with that exact name, else the one compose
 * created for a volume of that name in any project. Refuses ambiguous, missing and non-local volumes.
 */
export function resolveDockerVolume(
  ref: string,
  name: string,
  volumes: DockerVolume[],
  users: Map<string, string[]> = new Map()
): ResolvedDockerVolume {
  const exact = volumes.filter((v) => v.name === name);
  const matches = exact.length > 0 ? exact : volumes.filter((v) => v.composeName === name);
  if (matches.length === 0) {
    const known = volumes.map((v) => v.name).join(', ') || 'none';
    throw new Error(`${ref}: no Docker volume is named ${name} or was created by compose as ${name}. Volumes on the server: ${known}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `${ref} matches ${matches.map((v) => v.name).join(', ')}. Name one exactly, e.g. docker-volume:${matches[0]!.name}`
    );
  }
  const v = matches[0]!;
  if (v.driver !== 'local') throw new Error(`${ref}: volume ${v.name} uses the ${v.driver} driver; only local volumes can be moved`);
  if (!/^\/[A-Za-z0-9._@+/-]+\/_data$/.test(v.mountpoint)) {
    throw new Error(`${ref}: volume ${v.name} has an unexpected mount point ${v.mountpoint}`);
  }
  return { ref, name: v.name, path: v.mountpoint, usedBy: users.get(v.name) ?? [] };
}

