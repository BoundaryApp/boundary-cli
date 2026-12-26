import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  hostInventoryScript,
  parseHostInventory,
  proposeEntries,
  localImages,
  systemUnitFromCgroup,
  nativeDataDir,
  nativeConfigPath,
} from '../src/utils/host-inventory';

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/host-inventory/tidepool.txt'), 'utf8');
const ANON = '8f2b000000000000000000000000000000000000000000000000000000001a2b';

describe('parseHostInventory', () => {
  it('parses containers, mounts and volumes', () => {
    const inv = parseHostInventory(fixture);
    expect(inv.containers).toHaveLength(7);
    expect(inv.containers.every((c) => c.state === 'exited')).toBe(true);
    expect(inv.containers[0]!.name).toBe('tidepool-server-django-1');
    expect(inv.volumes.size).toBe(4);
    expect(inv.volumes.get('tidepool-server_production_postgres_data')).toBe(54525952);
    expect(inv.mounts.find((m) => m.destination === '/backups')?.name).toBe('tidepool-server_production_postgres_data_backups');
    expect(inv.arch).toBe('x86_64');
    expect(inv.osRelease).toBe('Ubuntu 22.04.4 LTS');
    expect(inv.metadata).toEqual({ provider: 'vultr', id: '0c0c0c0c-0000-4000-8000-000000000001' });
    expect(inv.owners.users['1003']).toBe('gitlab');
    expect(inv.composeProjects).toEqual([
      {
        name: 'tidepool-server',
        workingDir: '/home/gitlab/tidepool-server',
        configFiles: ['/home/gitlab/tidepool-server/production.yml'],
        commit: '1a2b3c4',
      },
    ]);
  });

  it('ignores a metadata id that does not look like one', () => {
    const inv = parseHostInventory('metadata\tvultr\t<html>not found</html>\n');
    expect(inv.metadata).toBeNull();
  });
});

describe('proposeEntries', () => {
  it('proposes named Compose volumes as data and the Compose directory as extra', () => {
    const { proposed, refusals } = proposeEntries(parseHostInventory(fixture));
    expect(proposed.map((e) => e.source)).toEqual([
      'docker-volume:tidepool-server_production_postgres_data',
      'docker-volume:tidepool-server_production_postgres_data_backups',
      'docker-volume:tidepool-server_production_traefik',
      '/home/gitlab/tidepool-server',
    ]);
    expect(proposed.map((e) => e.role)).toEqual(['data', 'data', 'data', 'extra']);
    expect(proposed[0]!.bytes).toBe(54525952);
    expect(proposed[3]!.bytes).toBe(79691776);
    expect(refusals).toEqual([]);
  });

  it('lists anonymous volumes as seen, not proposed', () => {
    const { proposed, seen } = proposeEntries(parseHostInventory(fixture));
    expect(seen.map((e) => e.source)).toContain(`docker-volume:${ANON}`);
    expect(proposed.map((e) => e.source)).not.toContain(`docker-volume:${ANON}`);
    expect(seen.map((e) => e.source)).toContain('/home/gitlab');
  });

  it('proposes bind-mount sources outside the Compose directory', () => {
    const variant =
      fixture +
      'mount\t/tidepool-server-django-1\tbind\t\t/data/uploads\t/app/uploads\n' +
      'mount\t/tidepool-server-django-1\tbind\t\t/var/run/docker.sock\t/var/run/docker.sock\n' +
      'size\t/data/uploads\t2048\n';
    const { proposed } = proposeEntries(parseHostInventory(variant));
    const sources = proposed.map((e) => e.source);
    expect(proposed.find((e) => e.source === '/data/uploads')).toMatchObject({ role: 'data', bytes: 2048 });
    expect(sources).not.toContain('/home/gitlab/tidepool-server/media');
    expect(sources).not.toContain('/var/run/docker.sock');
  });

  const PG = {
    process: 'postgres' as const,
    unit: 'postgresql@16-main.service',
    version: '16.4',
    dataDir: '/var/lib/postgresql/16/main',
    configPath: '/etc/postgresql/16/main',
    bytes: 52428800,
  };
  const REDIS = { process: 'redis-server' as const, unit: 'redis-server.service', version: '7.0.15', dataDir: '/var/lib/redis', configPath: null, bytes: 4096 };
  const withDbs = (...dbs: Array<typeof PG | typeof REDIS | (Omit<typeof PG, 'unit'> & { unit: null })>) => {
    const inv = parseHostInventory(fixture);
    inv.native = dbs.map((d) => d.process);
    inv.nativeDatabases = dbs;
    return inv;
  };
  const UNIT_REFUSAL =
    'postgres (postgresql@16-main.service) runs outside a container. Add --stop-services to stop it during the copy, or pass --stop and --start.';
  const NO_UNIT_REFUSAL =
    "postgres runs outside a container and not as a systemd service, so the archive can't stop it. Pass --stop and --start with the commands that stop and start it.";

  it("proposes a native database's data and config folders", () => {
    const { proposed } = proposeEntries(withDbs(PG), { stopServices: true });
    expect(proposed).toContainEqual({ source: '/var/lib/postgresql/16/main', role: 'data', bytes: 52428800, reason: 'postgres data (postgresql@16-main.service)' });
    expect(proposed).toContainEqual({ source: '/etc/postgresql/16/main', role: 'extra', bytes: 0, reason: 'postgres config (postgresql@16-main.service)' });
    const bare = proposeEntries(withDbs({ ...PG, unit: null }), { customSteps: true }).proposed;
    expect(bare.map((e) => e.reason)).toEqual(expect.arrayContaining(['postgres data', 'postgres config']));
  });

  it('stops a database with a unit when agreed', () => {
    for (const opts of [{ stopServices: true }, { canAsk: true }]) {
      const { refusals, nativeDatabases } = proposeEntries(withDbs(PG), opts);
      expect(refusals).toEqual([]);
      expect(nativeDatabases[0]).toMatchObject({ unit: 'postgresql@16-main.service', action: 'stop', reason: null });
    }
  });

  it('refuses a database with a unit when not agreed', () => {
    const { refusals, nativeDatabases } = proposeEntries(withDbs(PG));
    expect(refusals).toEqual([UNIT_REFUSAL]);
    expect(nativeDatabases[0]).toMatchObject({ action: 'refused', reason: UNIT_REFUSAL });
  });

  it('refuses a database with no unit', () => {
    const { refusals, nativeDatabases } = proposeEntries(withDbs({ ...PG, unit: null }), { stopServices: true });
    expect(refusals).toEqual([NO_UNIT_REFUSAL]);
    expect(nativeDatabases[0]).toMatchObject({ action: 'refused', reason: NO_UNIT_REFUSAL });
  });

  it('joins several databases in one refusal', () => {
    expect(proposeEntries(withDbs(PG, REDIS)).refusals).toEqual([
      'postgres (postgresql@16-main.service), redis-server (redis-server.service) run outside containers. Add --stop-services to stop them during the copy, or pass --stop and --start.',
    ]);
  });

  it('leaves everything to --stop and --start', () => {
    const { refusals, nativeDatabases, proposed } = proposeEntries(withDbs(PG, { ...REDIS, unit: null } as never), { customSteps: true });
    expect(refusals).toEqual([]);
    expect(nativeDatabases.map((d) => d.action)).toEqual(['custom', 'custom']);
    expect(proposed.map((e) => e.source)).toContain('/var/lib/postgresql/16/main');
  });

  it('does not propose a folder twice', () => {
    const inv = withDbs({ ...PG, dataDir: '/srv/pg' });
    inv.mounts.push({ container: 'x', type: 'bind', name: null, source: '/srv/pg', destination: '/data' });
    expect(proposeEntries(inv, { stopServices: true }).proposed.filter((e) => e.source === '/srv/pg')).toHaveLength(1);
  });

  it('refuses a database the inventory named but could not describe', () => {
    const inv = parseHostInventory(`${fixture}native\tpostgres\nnative\tnginx\n`);
    expect(inv.nativeDatabases).toEqual([{ process: 'postgres', unit: null, version: null, dataDir: null, configPath: null, bytes: 0 }]);
    expect(proposeEntries(inv).refusals).toEqual([NO_UNIT_REFUSAL]);
    expect(proposeEntries(inv, { customSteps: true }).refusals).toEqual([]);
  });
});

describe('localImages', () => {
  it('lists images without a registry digest', () => {
    const images = localImages(parseHostInventory(fixture));
    expect(images).toContain('tidepool_server_production_django');
    expect(images).not.toContain('redis:6');
  });
});

describe('hostInventoryScript', () => {
  it('writes nothing', () => {
    const script = hostInventoryScript();
    // Only output to /dev/null or another descriptor.
    expect(script).not.toMatch(/>\s*(?!\/dev\/null\b|&\d)\S/);
    for (const bad of ['rm ', 'mv ', 'docker rm', 'docker start', 'docker stop', 'docker compose', 'tee ']) {
      expect(script).not.toContain(bad);
    }
  });

  it('reads only the ID line of the Scaleway metadata', () => {
    expect(hostInventoryScript()).toMatch(/169\.254\.42\.42\/conf[^\n]*grep '\^ID='/);
  });
});

describe('systemUnitFromCgroup', () => {
  it('finds a system unit', () => {
    expect(systemUnitFromCgroup('/system.slice/postgresql@16-main.service')).toBe('postgresql@16-main.service');
    expect(systemUnitFromCgroup('/system.slice/system-postgresql.slice/postgresql@16-main.service')).toBe('postgresql@16-main.service');
    expect(systemUnitFromCgroup('/system.slice/redis-server.service')).toBe('redis-server.service');
  });

  it('finds no unit for user services, sessions, escaped names or the root', () => {
    expect(systemUnitFromCgroup('/user.slice/user-1000.slice/user@1000.service/app.slice/redis.service')).toBeNull();
    expect(systemUnitFromCgroup('/user.slice/user-1000.slice/session-3.scope')).toBeNull();
    expect(systemUnitFromCgroup('/system.slice/foo\\x2dbar.service')).toBeNull();
    expect(systemUnitFromCgroup('/')).toBeNull();
    expect(systemUnitFromCgroup('')).toBeNull();
  });
});

describe('nativeDataDir', () => {
  const none = { cwd: '/', cmdline: '', mongoDbPath: '' };
  it('reads postgres -D, else the working directory', () => {
    expect(
      nativeDataDir('postgres', {
        ...none,
        cmdline: '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf',
        cwd: '/var/lib/postgresql/16/main',
      })
    ).toBe('/var/lib/postgresql/16/main');
    expect(nativeDataDir('postgres', { ...none, cmdline: '/usr/bin/postgres', cwd: '/var/lib/pgsql/data' })).toBe('/var/lib/pgsql/data');
  });

  it('reads mysqld --datadir, else the working directory', () => {
    expect(nativeDataDir('mysqld', { ...none, cmdline: '/usr/sbin/mysqld', cwd: '/var/lib/mysql' })).toBe('/var/lib/mysql');
    expect(nativeDataDir('mysqld', { ...none, cmdline: '/usr/sbin/mysqld --datadir=/data/mysql', cwd: '/var/lib/mysql' })).toBe('/data/mysql');
  });

  it('takes redis from its working directory, else the package default', () => {
    expect(nativeDataDir('redis-server', { ...none, cwd: '/var/lib/redis' })).toBe('/var/lib/redis');
    expect(nativeDataDir('redis-server', none)).toBe('/var/lib/redis');
  });

  it('reads mongod --dbpath, then its config, then the package default', () => {
    expect(nativeDataDir('mongod', { ...none, cmdline: '/usr/bin/mongod --config /etc/mongod.conf', mongoDbPath: '/var/lib/mongodb' })).toBe('/var/lib/mongodb');
    expect(nativeDataDir('mongod', { ...none, cmdline: '/usr/bin/mongod --dbpath /data/db' })).toBe('/data/db');
    expect(nativeDataDir('mongod', none)).toBe('/var/lib/mongodb');
  });
});

describe('nativeConfigPath', () => {
  it("takes postgres config_file's folder, or nothing when the config is in the data folder", () => {
    expect(
      nativeConfigPath('postgres', { cmdline: 'postgres -D /d -c config_file=/etc/postgresql/16/main/postgresql.conf', dataDir: '/d', existing: [] })
    ).toBe('/etc/postgresql/16/main');
    expect(nativeConfigPath('postgres', { cmdline: 'postgres -D /d', dataDir: '/d', existing: [] })).toBeNull();
  });

  it('takes the package config folder when it exists', () => {
    expect(nativeConfigPath('mysqld', { cmdline: '/usr/sbin/mysqld', dataDir: '/var/lib/mysql', existing: ['/etc/mysql'] })).toBe('/etc/mysql');
    expect(nativeConfigPath('mysqld', { cmdline: '/usr/sbin/mysqld', dataDir: '/var/lib/mysql', existing: [] })).toBeNull();
    expect(nativeConfigPath('redis-server', { cmdline: 'redis-server 127.0.0.1:6379', dataDir: '/var/lib/redis', existing: ['/etc/redis'] })).toBe('/etc/redis');
  });

  it("takes mongod's --config file", () => {
    expect(nativeConfigPath('mongod', { cmdline: '/usr/bin/mongod --config /etc/mongod.conf', dataDir: '/var/lib/mongodb', existing: [] })).toBe('/etc/mongod.conf');
  });
});

describe('parseHostInventory native databases', () => {
  it('collects native databases, one per process and unit', () => {
    const pg = (pid: string) =>
      [
        'nativedb', 'postgres', '/system.slice/system-postgresql.slice/postgresql@16-main.service', 'postgres (PostgreSQL) 16.4 (Ubuntu 16.4-1)',
        '/var/lib/postgresql/16/main', `/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf ${pid}`, '', '',
      ].join('\t');
    const redis = ['nativedb', 'redis-server', '/system.slice/redis-server.service', 'Redis server v=7.0.15 sha=00000000:0', '/var/lib/redis', 'redis-server 127.0.0.1:6379', '', '/etc/redis'].join('\t');
    const inv = parseHostInventory(['native\tpostgres', pg('1'), pg('2'), 'native\tredis-server', redis, 'native\tnginx', ''].join('\n'));
    expect(inv.native).toEqual(['postgres', 'redis-server', 'nginx']);
    expect(inv.nativeDatabases).toEqual([
      { process: 'postgres', unit: 'postgresql@16-main.service', version: '16.4', dataDir: '/var/lib/postgresql/16/main', configPath: '/etc/postgresql/16/main', bytes: 0 },
      { process: 'redis-server', unit: 'redis-server.service', version: '7.0.15', dataDir: '/var/lib/redis', configPath: '/etc/redis', bytes: 0 },
    ]);
  });
});

describe('native database review fixes', () => {
  it('keeps two clusters of the same database as two entries', () => {
    const line = (unit: string, dir: string) =>
      ['nativedb', 'postgres', `/system.slice/system-postgresql.slice/${unit}`, 'postgres (PostgreSQL) 16.4', dir, `postgres -D ${dir}`, '', ''].join('\t');
    const inv = parseHostInventory(
      ['native\tpostgres', line('postgresql@14-main.service', '/var/lib/postgresql/14/main'), line('postgresql@16-main.service', '/var/lib/postgresql/16/main'), ''].join('\n')
    );
    expect(inv.nativeDatabases.map((d) => d.unit)).toEqual(['postgresql@14-main.service', 'postgresql@16-main.service']);
    expect(proposeEntries(inv, { stopServices: true }).proposed.map((e) => e.source)).toEqual(
      expect.arrayContaining(['/var/lib/postgresql/14/main', '/var/lib/postgresql/16/main'])
    );
  });

  it('reports every top-level process, not only the first', () => {
    const script = hostInventoryScript();
    // No break after the first native PID of a name; children of the same name are skipped instead.
    expect(script).toMatch(/\/proc\/\$pid\/stat/);
    expect(script).not.toMatch(/nativedb "\$n" "\$pid" ;; esac\s*break/);
  });

  it('runs a binary for its version only when root owns it and only root can write it', () => {
    expect(hostInventoryScript()).toMatch(/stat -c '%u %a'/);
  });
});

describe('parseActiveUnits', () => {
  it('counts a unit that is reloading, activating or deactivating as running', async () => {
    const { parseActiveUnits } = await import('../src/utils/host-inventory');
    const out = ['active', 'reloading', 'activating', 'deactivating', 'inactive', 'failed', ''].map((s, i) => `unit\tu${i}.service\t${s}`).join('\n');
    expect([...parseActiveUnits(out)]).toEqual(['u0.service', 'u1.service', 'u2.service', 'u3.service']);
  });
});
