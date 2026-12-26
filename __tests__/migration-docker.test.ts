import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import {
  dockerProbeScript,
  parseDockerProbe,
  assessDockerDefaults,
  startLevels,
  verifyDomains,
  dockerAppState,
  dockerStopScript,
  dockerStartScript,
  dockerStatusScript,
  parseDockerStatus,
  compareDockerStatus,
  restartedBetween,
  errorRateNotes,
  dockerVolumesScript,
  parseDockerVolumes,
  parseDockerVolumeUsers,
  resolveDockerVolume,
  type DockerContainer,
  type DockerProbe,
  type DockerStatus,
} from '../src/utils/migration-docker';

function bashSyntaxOk(script: string): void {
  execFileSync('bash', ['-n'], { input: script });
}

let n = 0;
function inspect(over: {
  name: string;
  service?: string;
  dependsOn?: string;
  status?: string;
  health?: string;
  healthcheck?: boolean;
  autoRemove?: boolean;
  oneoff?: boolean;
  restartCount?: number;
  startedAt?: string;
  oom?: boolean;
}): Record<string, unknown> {
  n += 1;
  const labels: Record<string, string> = {};
  if (over.service) {
    labels['com.docker.compose.project'] = 'app';
    labels['com.docker.compose.service'] = over.service;
  }
  if (over.dependsOn) labels['com.docker.compose.depends_on'] = over.dependsOn;
  if (over.oneoff) labels['com.docker.compose.oneoff'] = 'True';
  return {
    Id: n.toString(16).padStart(64, 'a'),
    Name: `/${over.name}`,
    RestartCount: over.restartCount ?? 0,
    Config: {
      Image: 'example/image:1',
      Labels: labels,
      ...(over.healthcheck ? { Healthcheck: { Test: ['CMD', 'true'] } } : {}),
    },
    HostConfig: { AutoRemove: over.autoRemove ?? false, RestartPolicy: { Name: 'no' } },
    State: {
      Status: over.status ?? 'running',
      ExitCode: 0,
      OOMKilled: over.oom ?? false,
      StartedAt: over.startedAt ?? '2026-11-03T10:00:00Z',
      ...(over.health ? { Health: { Status: over.health, Log: [{ Output: 'GET /health -> 503\n' }] } } : {}),
    },
  };
}

function probeOutput(containers: Record<string, unknown>[], extra: Partial<Record<string, string>> = {}): string {
  return [
    '@@section docker',
    extra['docker'] ?? 'yes',
    '@@section swarm',
    extra['swarm'] ?? 'inactive',
    '@@section containers',
    JSON.stringify(containers),
    '@@section listeners',
    extra['listeners'] ?? '0.0.0.0:22 sshd no\n0.0.0.0:443 docker-proxy no',
    '@@section runtimes',
    extra['runtimes'] ?? '',
    '@@section curl',
    extra['curl'] ?? 'yes',
    '',
  ].join('\n');
}

function container(over: Partial<DockerContainer> & { id: string; name: string }): DockerContainer {
  return {
    image: 'example/image:1',
    dependsOn: [],
    oneOff: false,
    restartPolicy: 'no',
    status: 'running',
    exitCode: 0,
    oomKilled: false,
    startedAt: '2026-11-03T10:00:00Z',
    restartCount: 0,
    hasHealthcheck: false,
    volumes: [],
    ...over,
  };
}

function status(containers: DockerContainer[], http: Record<string, string> = {}): DockerStatus {
  return { takenAt: '2026-11-03T10:00:00Z', containers, http };
}

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

describe('parseDockerProbe', () => {
  it('reads containers, compose labels, health and listeners', () => {
    const probe = parseDockerProbe(
      probeOutput(
        [inspect({ name: 'app-web-1', service: 'web', dependsOn: 'db:service_started:false,redis:service_healthy:true', healthcheck: true, health: 'healthy' })],
        { listeners: '127.0.0.1:5432 postgres no\n0.0.0.0:8000 python yes' }
      )
    );
    expect(probe.docker).toBe(true);
    expect(probe.curl).toBe(true);
    expect(probe.containers).toHaveLength(1);
    const c = probe.containers[0]!;
    expect(c.name).toBe('app-web-1');
    expect(c.service).toBe('web');
    expect(c.dependsOn).toEqual(['db', 'redis']);
    expect(c.hasHealthcheck).toBe(true);
    expect(c.health).toBe('healthy');
    expect(c.healthOutput).toBe('GET /health -> 503');
    expect(probe.listeners).toEqual([
      { address: '127.0.0.1:5432', process: 'postgres', inContainer: false },
      { address: '0.0.0.0:8000', process: 'python', inContainer: true },
    ]);
  });

  it('treats an empty container section as no containers', () => {
    const out = probeOutput([]).replace('[]', '');
    expect(parseDockerProbe(out).containers).toEqual([]);
  });
});

describe('assessDockerDefaults', () => {
  const probe = (cs: Record<string, unknown>[], extra?: Partial<Record<string, string>>): DockerProbe =>
    parseDockerProbe(probeOutput(cs, extra));

  it('allows a plain compose stack and warns that nothing has a healthcheck', () => {
    const a = assessDockerDefaults(probe([inspect({ name: 'web', service: 'web' }), inspect({ name: 'db', service: 'db' })]), ['api.example.com']);
    expect(a.blockers).toEqual([]);
    expect(a.containers).toHaveLength(2);
    expect(a.warnings.join(' ')).toMatch(/No container has a Docker healthcheck/);
    expect(a.warnings.join(' ')).toMatch(/domains answer as they did before/);
  });

  it('leaves out the healthcheck warning when lifecycle.migrate has verify steps', () => {
    const a = assessDockerDefaults(probe([inspect({ name: 'web' })]), ['api.example.com'], { hasVerifySteps: true });
    expect(a.warnings).toEqual([]);
  });

  it('has no warnings when a container has a healthcheck and only system processes listen', () => {
    const a = assessDockerDefaults(probe([inspect({ name: 'web', healthcheck: true, health: 'healthy' })]), []);
    expect(a.blockers).toEqual([]);
    expect(a.warnings).toEqual([]);
  });

  it('refuses without Docker, with no containers, on Swarm and with other runtimes', () => {
    expect(assessDockerDefaults(probe([], { docker: 'no' }), []).blockers[0]).toMatch(/Docker is not running/);
    expect(assessDockerDefaults(probe([]), []).blockers.join(' ')).toMatch(/No containers are running/);
    expect(assessDockerDefaults(probe([inspect({ name: 'w' })], { swarm: 'active' }), []).blockers.join(' ')).toMatch(/Swarm/);
    expect(assessDockerDefaults(probe([inspect({ name: 'w' })], { runtimes: 'k3s' }), []).blockers.join(' ')).toMatch(/k3s is running workloads/);
  });

  it('refuses one-off, restarting, unhealthy and paused containers', () => {
    const a = assessDockerDefaults(
      probe([
        inspect({ name: 'job', autoRemove: true }),
        inspect({ name: 'migrate-run', oneoff: true }),
        inspect({ name: 'loop', status: 'restarting' }),
        inspect({ name: 'sick', healthcheck: true, health: 'unhealthy' }),
        inspect({ name: 'held', status: 'paused' }),
      ]),
      []
    );
    const text = a.blockers.join('\n');
    expect(text).toMatch(/One-off containers are running \(job, migrate-run\)/);
    expect(text).toMatch(/restarting before the migration \(loop\)/);
    expect(text).toMatch(/unhealthy before the migration \(sick\)/);
    expect(text).toMatch(/paused \(held\)/);
  });

  it('warns about processes listening outside Docker', () => {
    const a = assessDockerDefaults(
      probe([inspect({ name: 'web', healthcheck: true, health: 'healthy' })], {
        listeners: '0.0.0.0:22 sshd no\n127.0.0.53:53 systemd-resolve no\n127.0.0.1:5432 postgres no\n0.0.0.0:8000 gunicorn yes',
      }),
      []
    );
    expect(a.warnings).toHaveLength(1);
    expect(a.warnings[0]).toMatch(/postgres on 127\.0\.0\.1:5432/);
    expect(a.warnings[0]).not.toMatch(/gunicorn|sshd|systemd-resolve/);
  });

  it('warns when curl is missing and there are domains to check', () => {
    const a = assessDockerDefaults(probe([inspect({ name: 'web', healthcheck: true })], { curl: 'no' }), ['api.example.com']);
    expect(a.warnings.join(' ')).toMatch(/curl is not installed/);
  });
});

describe('startLevels', () => {
  it('starts compose dependencies first and ignores dependencies that are not running', () => {
    const db = container({ id: ID_A, name: 'db', project: 'app', service: 'db' });
    const web = container({ id: ID_B, name: 'web', project: 'app', service: 'web', dependsOn: ['db', 'redis'] });
    const proxy = container({ id: 'c'.repeat(64), name: 'proxy', project: 'app', service: 'proxy', dependsOn: ['web'] });
    const other = container({ id: 'd'.repeat(64), name: 'solo' });
    const levels = startLevels([proxy, web, db, other]);
    expect(levels.get(ID_A)).toBe(0);
    expect(levels.get(ID_B)).toBe(1);
    expect(levels.get('c'.repeat(64))).toBe(2);
    expect(levels.get('d'.repeat(64))).toBe(0);
  });

  it('survives a dependency cycle', () => {
    const a = container({ id: ID_A, name: 'a', project: 'p', service: 'a', dependsOn: ['b'] });
    const b = container({ id: ID_B, name: 'b', project: 'p', service: 'b', dependsOn: ['a'] });
    expect(startLevels([a, b]).size).toBe(2);
  });
});

describe('verifyDomains', () => {
  it('keeps concrete domains and drops wildcards', () => {
    const config = { infrastructure: { networking: { domains: ['api.example.com', '*.example.com', 'api.example.com', 'flower.example.com'] } } };
    expect(verifyDomains(config)).toEqual(['api.example.com', 'flower.example.com']);
    expect(verifyDomains({})).toEqual([]);
  });
});

describe('Docker scripts', () => {
  const app = dockerAppState(
    [
      container({ id: ID_A, name: 'db', project: 'app', service: 'db' }),
      container({ id: ID_B, name: 'web', project: 'app', service: 'web', dependsOn: ['db'] }),
    ],
    ['api.example.com'],
    true
  );

  it('are valid bash', () => {
    bashSyntaxOk(dockerProbeScript());
    bashSyntaxOk(dockerStopScript(app));
    bashSyntaxOk(dockerStartScript(app));
    bashSyntaxOk(dockerStatusScript({ ids: [ID_A, ID_B], domains: ['api.example.com'], curl: true, logsSince: '10m' }));
  });

  it('stop dependents first and start dependencies first', () => {
    const stop = dockerStopScript(app);
    expect(stop.indexOf(ID_B)).toBeLessThan(stop.indexOf(ID_A));
    const start = dockerStartScript(app);
    expect(start.indexOf(ID_A)).toBeLessThan(start.indexOf(ID_B));
  });

  it('request each domain through 127.0.0.1', () => {
    const s = dockerStatusScript({ ids: [ID_A], domains: ['api.example.com'], curl: true });
    expect(s).toContain("--resolve 'api.example.com:443:127.0.0.1' 'https://api.example.com/'");
    expect(s).not.toContain('docker logs');
    expect(dockerStatusScript({ ids: [ID_A], domains: ['api.example.com'], curl: false })).not.toContain('curl');
  });

  it('refuse unexpected ids and domains', () => {
    expect(() => dockerStatusScript({ ids: ['x; rm -rf /'], domains: [], curl: true })).toThrow(/container id/);
    expect(() => dockerStatusScript({ ids: [ID_A], domains: ['a.com/$(id)'], curl: true })).toThrow(/domain/);
  });
});

describe('parseDockerStatus', () => {
  it('reads containers, HTTP codes and log counts', () => {
    const out = [
      '@@section containers',
      JSON.stringify([inspect({ name: 'web' })]),
      '@@section http',
      'api.example.com 200',
      'flower.example.com 000',
      '@@section logs',
      `${ID_A} 3`,
      '',
    ].join('\n');
    const s = parseDockerStatus(out, '2026-11-03T10:00:00Z', '10m');
    expect(s.containers).toHaveLength(1);
    expect(s.http).toEqual({ 'api.example.com': '200', 'flower.example.com': '000' });
    expect(s.errorLines).toEqual({ [ID_A]: 3 });
  });
});

describe('compareDockerStatus', () => {
  const web = container({ id: ID_A, name: 'web', hasHealthcheck: true, health: 'healthy' });
  const db = container({ id: ID_B, name: 'db' });
  const baseline = status([web, db], { 'api.example.com': '200', 'flower.example.com': '302', 'down.example.com': '502' });

  it('passes when everything is back as before', () => {
    const cmp = compareDockerStatus(baseline, status([web, db], { 'api.example.com': '200', 'flower.example.com': '302', 'down.example.com': '000' }));
    expect(cmp).toEqual({ pending: [], failures: [], notes: [] });
  });

  it('waits on starting healthchecks, restarting containers and domains that fail', () => {
    const cmp = compareDockerStatus(
      baseline,
      status([{ ...web, health: 'starting' }, { ...db, status: 'restarting', exitCode: 1 }], { 'api.example.com': '502', 'flower.example.com': '302' })
    );
    expect(cmp.failures).toEqual([]);
    expect(cmp.pending).toEqual([
      'web is starting',
      'db is restarting (exit code 1)',
      'https://api.example.com/ answered 502 (before: 200)',
    ]);
  });

  it('includes the last healthcheck output for an unhealthy container', () => {
    const cmp = compareDockerStatus(baseline, status([{ ...web, health: 'unhealthy', healthOutput: 'curl: (7) refused' }, db], baseline.http));
    expect(cmp.pending[0]).toBe('web is unhealthy: curl: (7) refused');
  });

  it('fails on exited, missing and out-of-memory containers', () => {
    expect(compareDockerStatus(baseline, status([{ ...web, status: 'exited', exitCode: 137 }, db], baseline.http)).failures).toEqual([
      'web is exited (exit code 137)',
    ]);
    expect(compareDockerStatus(baseline, status([web], baseline.http)).failures).toEqual(['db no longer exists']);
    expect(compareDockerStatus(baseline, status([web, { ...db, oomKilled: true, status: 'exited' }], baseline.http)).failures).toEqual([
      'db was killed for running out of memory',
    ]);
  });

  it('notes a changed status below 500 without failing', () => {
    const cmp = compareDockerStatus(baseline, status([web, db], { 'api.example.com': '404', 'flower.example.com': '302' }));
    expect(cmp.pending).toEqual([]);
    expect(cmp.notes).toEqual(['https://api.example.com/ answers 404; it answered 200 before the migration']);
  });
});

describe('restartedBetween', () => {
  it('reports restart count increases and new start times', () => {
    const a = container({ id: ID_A, name: 'web' });
    const b = container({ id: ID_B, name: 'worker' });
    const later = status([
      { ...a, restartCount: 2 },
      { ...b, startedAt: '2026-11-03T10:00:15Z' },
    ]);
    expect(restartedBetween(status([a, b]), later)).toEqual([
      'web restarted 2 times while verify watched it',
      'worker restarted while verify watched it',
    ]);
    expect(restartedBetween(status([a]), status([a]))).toEqual([]);
  });
});

describe('errorRateNotes', () => {
  const names = new Map([[ID_A, 'web']]);
  it('reports a rate well above the baseline and ignores small counts', () => {
    expect(errorRateNotes({ counts: { [ID_A]: 2 }, minutes: 10 }, { counts: { [ID_A]: 12 }, minutes: 1 }, names)[0]).toMatch(
      /^web logged 12 lines .* \(12\.0\/min, 0\.2\/min before\)$/
    );
    expect(errorRateNotes({ counts: {}, minutes: 10 }, { counts: { [ID_A]: 4 }, minutes: 1 }, names)).toEqual([]);
    expect(errorRateNotes({ counts: { [ID_A]: 200 }, minutes: 10 }, { counts: { [ID_A]: 20 }, minutes: 1 }, names)).toEqual([]);
  });
});

describe('Docker volumes', () => {
  const output = [
    '@@section volumes',
    JSON.stringify([
      { Name: 'groundwork-api_production_data', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/groundwork-api_production_data/_data', Labels: { 'com.docker.compose.volume': 'production_data', 'com.docker.compose.project': 'groundwork-api' } },
      { Name: 'other_production_media', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/other_production_media/_data', Labels: { 'com.docker.compose.volume': 'production_media' } },
      { Name: 'old_production_media', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/old_production_media/_data', Labels: { 'com.docker.compose.volume': 'production_media' } },
      { Name: 'nfs_share', Driver: 'nfs', Mountpoint: '/var/lib/docker/volumes/nfs_share/_data', Labels: null },
    ]),
    '@@section users',
    'groundwork-api_production_data groundwork-api-django-1 groundwork-api-celeryworker-1 ',
    'other_production_media ',
    '',
  ].join('\n');
  const volumes = parseDockerVolumes(output);
  const users = parseDockerVolumeUsers(output);

  it('has a valid listing script', () => {
    bashSyntaxOk(dockerVolumesScript());
  });

  it('resolves a compose volume name without the project prefix, and an exact name', () => {
    expect(resolveDockerVolume('docker-volume:production_data', 'production_data', volumes, users)).toEqual({
      ref: 'docker-volume:production_data',
      name: 'groundwork-api_production_data',
      path: '/var/lib/docker/volumes/groundwork-api_production_data/_data',
      usedBy: ['groundwork-api-django-1', 'groundwork-api-celeryworker-1'],
    });
    expect(resolveDockerVolume('docker-volume:old_production_media', 'old_production_media', volumes, users).usedBy).toEqual([]);
  });

  it('refuses ambiguous, missing and non-local volumes', () => {
    expect(() => resolveDockerVolume('docker-volume:production_media', 'production_media', volumes)).toThrow(
      /matches other_production_media, old_production_media/
    );
    expect(() => resolveDockerVolume('docker-volume:nope', 'nope', volumes)).toThrow(/no Docker volume is named nope/);
    expect(() => resolveDockerVolume('docker-volume:nfs_share', 'nfs_share', volumes)).toThrow(/nfs driver/);
  });
});

