import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { planHostArchive, hostPreconditions, lifecycleSnippet, cleanupHostSnapshots, hostPlanDocument } from '../src/commands/archive-host';
import * as snapshots from '../src/providers/snapshots';
import { LocalArchiveStore } from '../src/utils/archive-store';
import type { MigrationRecord } from '../src/db/migration-records';
import { fakeServer, hostOptions, hostContext, instance, ADDRESS } from './helpers/host-archive';

const INVENTORY_EMPTY = '';
const store = () => new LocalArchiveStore(fs.mkdtempSync(path.join(os.tmpdir(), 'host-store-')));

const record = (over: Partial<MigrationRecord>): MigrationRecord => ({
  id: 'm1',
  project: 'tidepool',
  environment: 'api',
  provider: 'vultr',
  kind: 'archive',
  status: 'completed',
  completedPhases: [],
  configSha256: '',
  snapshotIds: [],
  details: { archiveId: '2026-12-04-aaaa', origin: 'host' },
  ...over,
});

describe('host preconditions', () => {
  it('refuses when the workspace has Terraform state for the environment', async () => {
    const s = fakeServer({ terraform: ['vultr'] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).rejects.toThrow(/boundary-cli archive api vultr/);
    expect(s.scripts).toEqual([]);
  });

  it('refuses when the environment is already archived', async () => {
    const s = fakeServer({ records: [record({})] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).rejects.toThrow(/already archived as 2026-12-04-aaaa/);
  });

  it('refuses when a host archive was archived under no provider', async () => {
    const s = fakeServer({ records: [record({ provider: 'none' })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).rejects.toThrow(/already archived/);
  });

  it('refuses when a plain archive archived the environment', async () => {
    const s = fakeServer({ records: [record({ details: { archiveId: '2026-12-01-bbbb' } })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).rejects.toThrow(/already archived as 2026-12-01-bbbb/);
  });

  it('goes ahead when a failed destroy run of an instance labelled like the environment exists', async () => {
    const s = fakeServer({ records: [record({ id: 'd1', kind: 'destroy', status: 'failed', details: { origin: 'pick' } })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).resolves.toBeUndefined();
  });

  it('goes ahead when a later restore ended the archive', async () => {
    const s = fakeServer({ records: [record({ id: 'r2', kind: 'restore', provider: 'hetzner' }), record({})] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).resolves.toBeUndefined();
  });
});

describe('planHostArchive', () => {
  it('proposes the tidepool entries and matches the instance', async () => {
    const s = fakeServer();
    const plan = await planHostArchive(hostContext(hostOptions()), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.details?.entries.map((e) => e.source)).toEqual([
      'docker-volume:tidepool-server_production_postgres_data',
      'docker-volume:tidepool-server_production_postgres_data_backups',
      'docker-volume:tidepool-server_production_traefik',
      '/home/gitlab/tidepool-server',
    ]);
    expect(plan.details?.entries[0]?.dockerVolume?.name).toBe('tidepool-server_production_postgres_data');
    expect(plan.instance?.id).toBe(instance().id);
    expect(plan.destroyRefusal).toBeNull();
    expect(plan.details?.recordProvider).toBe('vultr');
    expect(plan.details?.inventory.localImages).toContain('tidepool_server_production_django');
    expect(plan.stoppedContainers).toHaveLength(7);
    // Nothing runs, so the Docker defaults stop nothing and that isn't a refusal.
    expect(plan.details?.docker?.containers).toEqual([]);
    expect(plan.details?.phases).toEqual(['stop', 'copy', 'verify-archive', 'destroy', 'record']);
  });

  it('says a powered-on instance ends stopped but still billing', async () => {
    const plan = await planHostArchive(hostContext(hostOptions({ poweredOn: { provider: 'vultr', id: 'v2' } })), store(), fakeServer({}).io);
    expect(plan.stillBilling[0]).toMatch(/powered off again at the end; Vultr bills a stopped instance until you delete it/);
    expect(plan.stillBilling[0]).not.toContain('keeps running');
  });

  it('records the instance the picker powered on in the plan details', async () => {
    const s = fakeServer({});
    const plan = await planHostArchive(hostContext(hostOptions({ poweredOn: { provider: 'vultr', id: 'v2' } })), store(), s.io);
    expect(plan.details?.poweredOn).toEqual({ provider: 'vultr', id: 'v2' });
    const plain = await planHostArchive(hostContext(hostOptions()), store(), fakeServer({}).io);
    expect(plain.details?.poweredOn).toBeNull();
  });

  it('uses --path instead of the proposal', async () => {
    const s = fakeServer();
    const plan = await planHostArchive(
      hostContext(hostOptions({ paths: ['docker-volume:tidepool-server_production_postgres_data'], acceptProposed: false })),
      store(),
      s.io
    );
    expect(plan.refusals).toEqual([]);
    expect(plan.details?.entries.map((e) => e.source)).toEqual(['docker-volume:tidepool-server_production_postgres_data']);
  });

  it('refuses without a terminal when neither --path nor --accept-proposed is given', async () => {
    const s = fakeServer();
    await expect(planHostArchive(hostContext(hostOptions({ acceptProposed: false })), store(), s.io)).rejects.toThrow(
      /--accept-proposed.*--path/
    );
  });

  it('keeps destroyRefusal apart from refusals when no instance matches', async () => {
    const s = fakeServer({ instances: { vultr: [] } });
    const plan = await planHostArchive(hostContext(hostOptions({ destroy: true })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.destroyRefusal).toContain(ADDRESS);
    expect(plan.details?.destroyServer).toBe(false);
    expect(plan.details?.recordProvider).toBe('none');
    expect(plan.snapshot).toBe(false);
  });

  it('lists what stays billing with --destroy', async () => {
    const s = fakeServer();
    const plan = await planHostArchive(hostContext(hostOptions({ destroy: true })), store(), s.io);
    expect(plan.details?.destroyServer).toBe(true);
    expect(plan.details?.phases[0]).toBe('snapshot');
    const billing = plan.stillBilling.join('\n');
    expect(billing).toContain('pgdata');
    expect(billing).toContain('203.0.113.7');
    expect(billing).toContain('snapshot');
    expect(billing).toMatch(/backups/i);
    const withVolumes = await planHostArchive(hostContext(hostOptions({ destroy: true, destroyVolumes: true })), store(), s.io);
    expect(withVolumes.stillBilling.join('\n')).not.toContain('pgdata');
    expect(withVolumes.details?.deleteVolumes).toEqual(['vol-1']);
  });

  it('looks up DNS records only for the matched instance when one matched', async () => {
    const s = fakeServer();
    const looked: string[][] = [];
    s.io.resolve = async () => [ADDRESS, '198.51.100.9'];
    s.io.findDnsRecords = async (a) => {
      looked.push(a);
      return [];
    };
    await planHostArchive(hostContext(hostOptions({ host: 'root@api.tidepool.example', destroy: true })), store(), s.io);
    expect(looked).toEqual([[ADDRESS]]);
  });

  it('a snapshot-sourced destroy plan has no DNS records and no skip-snapshot or Cloudflare warnings', async () => {
    const dns = [{ id: 'r1', zoneId: 'z1', zoneName: 'example.com', type: 'A', name: 'old.example.com', content: ADDRESS }];
    const s = fakeServer({ dns });
    const looked = vi.fn(s.io.findDnsRecords);
    s.io.findDnsRecords = looked;
    const sourceSnapshot = { provider: 'vultr' as const, id: 'snap-1', name: 'boundary-snapshot-0a1b2c3d' };
    const plan = await planHostArchive(hostContext(hostOptions({ destroy: true, skipSnapshot: true, sourceSnapshot })), store(), s.io);
    expect(looked).not.toHaveBeenCalled();
    expect(plan.dnsRecords).toEqual([]);
    expect(plan.details?.dnsRecords).toEqual([]);
    expect(plan.destroy.join('\n')).not.toContain('Cloudflare');
    expect(plan.warnings.join('\n')).not.toMatch(/skip-snapshot|Cloudflare/);
    const plain = await planHostArchive(hostContext(hostOptions({ destroy: true, skipSnapshot: true })), store(), fakeServer({ dns }).io);
    expect(plain.dnsRecords).toHaveLength(1);
  });

  it('refuses --destroy when another environment in the workspace has the instance in its Terraform state', async () => {
    const s = fakeServer({ managedBy: ['production/vultr'] });
    const plan = await planHostArchive(hostContext(hostOptions({ destroy: true })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.destroyRefusal).toContain('production/vultr');
    expect(plan.details?.destroyServer).toBe(false);
  });

  it('says the app stays stopped when an archive without --destroy stops containers', async () => {
    const plan = await planHostArchive(hostContext(hostOptions()), store(), fakeServer({ running: ['web'] }).io);
    expect(plan.stillBilling.join('\n')).toMatch(/stay stopped/);
  });

  it('says the server keeps billing without --destroy', async () => {
    const plan = await planHostArchive(hostContext(hostOptions()), store(), fakeServer().io);
    expect(plan.stillBilling.join('\n')).toMatch(/keeps running and billing/);
  });

  it('refuses a natively running database without --stop and --start', async () => {
    const { INVENTORY } = await import('./helpers/host-archive');
    const s = fakeServer({ inventory: `${INVENTORY}native\tpostgres\n` });
    const plan = await planHostArchive(hostContext(hostOptions()), store(), s.io);
    expect(plan.details).toBeNull();
    expect(plan.refusals.join('\n')).toContain('postgres');
  });
});

describe('planHostArchive with a native database', () => {
  const PG_LINE = [
    'nativedb', 'postgres', '/system.slice/system-postgresql.slice/postgresql@16-main.service', 'postgres (PostgreSQL) 16.4',
    '/var/lib/postgresql/16/main', '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf', '', '',
  ].join('\t');
  const nativeServer = async (paths: Record<string, { bytes: number; files: number }>) => {
    const { INVENTORY } = await import('./helpers/host-archive');
    return fakeServer({ inventory: `${INVENTORY}native\tpostgres\n${PG_LINE}\n`, paths });
  };

  it('measures native database folders before proposing them', async () => {
    const s = await nativeServer({
      '/var/lib/postgresql/16/main': { bytes: 52428800, files: 1000 },
      '/etc/postgresql/16/main': { bytes: 8192, files: 4 },
    });
    const plan = await planHostArchive(hostContext(hostOptions({ stopServices: true })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.proposal.proposed).toContainEqual({
      source: '/var/lib/postgresql/16/main', role: 'data', bytes: 52428800, reason: 'postgres data (postgresql@16-main.service)',
    });
    expect(plan.details?.entries.map((e) => e.source)).toEqual(expect.arrayContaining(['/var/lib/postgresql/16/main', '/etc/postgresql/16/main']));
  });

  it('drops a config path that does not exist', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 52428800, files: 1000 } });
    const plan = await planHostArchive(hostContext(hostOptions({ stopServices: true })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.proposal.nativeDatabases[0]?.configPath).toBeNull();
    expect(plan.proposal.proposed.map((e) => e.source)).not.toContain('/etc/postgresql/16/main');
  });

  it('refuses without --stop-services or a terminal', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions()), store(), s.io);
    expect(plan.details).toBeNull();
    expect(plan.refusals.join('\n')).toContain('Add --stop-services');
  });

  it('records the units it will stop', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions({ stopServices: true })), store(), s.io);
    expect(plan.details?.nativeServices).toEqual([
      { process: 'postgres', unit: 'postgresql@16-main.service', version: '16.4', dataDir: '/var/lib/postgresql/16/main' },
    ]);
    expect(plan.details?.appSteps).toBe('docker');
  });

  it('says stopped units stay stopped', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions({ stopServices: true })), store(), s.io);
    expect(plan.stillBilling).toContain(
      'postgresql@16-main.service, which this archive stops, stays stopped afterwards; `systemctl start` it on the server if it should keep serving'
    );
    const destroying = await planHostArchive(hostContext(hostOptions({ stopServices: true, destroy: true })), store(), s.io);
    expect(destroying.stillBilling.join('\n')).not.toContain('postgresql@16-main.service');
  });

  it('has no native services with --stop and --start', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions({ stop: 'systemctl stop x', start: 'systemctl start x' })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(plan.details?.nativeServices).toBeUndefined();
  });

  it('lists native databases in the plan JSON, refused ones included', async () => {
    const { INVENTORY } = await import('./helpers/host-archive');
    const line = ['nativedb', 'postgres', '/user.slice/user-1000.slice/session-3.scope', 'postgres (PostgreSQL) 16.4', '/home/dev/pg', 'postgres -D /home/dev/pg', '', ''].join('\t');
    const s = fakeServer({ inventory: `${INVENTORY}native\tpostgres\n${line}\n`, paths: { '/home/dev/pg': { bytes: 52428800, files: 100 } } });
    const ctx = hostContext(hostOptions({ stopServices: true }));
    const plan = await planHostArchive(ctx, store(), s.io);
    const doc = hostPlanDocument(ctx, plan) as Record<string, unknown>;
    const reason =
      "postgres runs outside a container and not as a systemd service, so the archive can't stop it. Pass --stop and --start with the commands that stop and start it.";
    expect(doc['nativeDatabases']).toEqual([
      { process: 'postgres', unit: null, version: '16.4', dataDir: '/home/dev/pg', configPath: null, bytes: 52428800, action: 'refused', reason },
    ]);
    expect(doc['refusals']).toEqual([reason]);
    const fixed = JSON.parse(JSON.stringify({ ...doc, store: null }));
    await expect(`${JSON.stringify(fixed, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/host-plan-native-refused.json');
  });

  it('records every native database in the details for the manifest', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions({ stopServices: true })), store(), s.io);
    expect(plan.details?.inventory.nativeDatabases).toEqual([
      { process: 'postgres', unit: 'postgresql@16-main.service', version: '16.4', dataDir: '/var/lib/postgresql/16/main' },
    ]);
    const plain = await planHostArchive(hostContext(hostOptions()), store(), fakeServer().io);
    expect(plain.details?.inventory.nativeDatabases).toBeUndefined();
  });

  it('does not refuse when it can ask', async () => {
    const s = await nativeServer({ '/var/lib/postgresql/16/main': { bytes: 1, files: 1 } });
    const plan = await planHostArchive(hostContext(hostOptions()), store(), { ...s.io, confirmServices: async () => true });
    expect(plan.refusals).toEqual([]);
  });
});

describe('lifecycleSnippet', () => {
  it('gives the lifecycle block for the tidepool proposal', () => {
    const block = JSON.parse(
      lifecycleSnippet([
        { source: 'docker-volume:tidepool-server_production_postgres_data', role: 'data' },
        { source: 'docker-volume:tidepool-server_production_postgres_data_backups', role: 'data' },
        { source: 'docker-volume:tidepool-server_production_traefik', role: 'data' },
        { source: '/home/gitlab/tidepool-server', role: 'extra' },
      ])
    );
    expect(block.migrate.data_paths).toHaveLength(3);
    expect(block.archive.extra_paths).toEqual(['/home/gitlab/tidepool-server']);
    expect(block.migrate.stop).toBeUndefined();
  });
});

describe('loadHostCredentials', () => {
  it("keeps each provider's key as its own load left it", async () => {
    const { loadHostCredentials } = await import('../src/commands/archive-host');
    const saved = process.env['TF_VAR_vultr_api_key'];
    try {
      loadHostCredentials('p', 'api', (_p, _e, provider) => {
        // Every load rewrites the Vultr key, as the TF_VAR alias normalization does.
        process.env['TF_VAR_vultr_api_key'] = provider === 'vultr' ? 'right' : 'stale';
      });
      expect(process.env['TF_VAR_vultr_api_key']).toBe('right');
    } finally {
      if (saved === undefined) delete process.env['TF_VAR_vultr_api_key'];
      else process.env['TF_VAR_vultr_api_key'] = saved;
    }
  });
});

describe('planHostArchive scope for a snapshot', () => {
  it('archives `/` alone with wholeFilesystem: true, without a prompt or a checklist', async () => {
    const s = fakeServer({ wholeBytes: 5_000_000_000 });
    let asked = false;
    s.io.chooseScope = async () => {
      asked = true;
      return 'paths';
    };
    s.io.choose = async () => {
      throw new Error('checklist shown');
    };
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: true, acceptProposed: false })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(asked).toBe(false);
    expect(plan.details?.entries).toHaveLength(1);
    expect(plan.details?.entries[0]).toMatchObject({ source: '/', serverPath: '/', wholeFilesystem: true, kind: 'dir', bytes: 5_000_000_000 });
    expect(plan.details?.notArchived).toEqual([]);
  });

  it('with the "paths" answer keeps the proposal and lists what was left out, with bytes', async () => {
    const s = fakeServer({ wholeBytes: 7_000_000_000 });
    let offered: { wholeBytes: number; proposal: string[] } | undefined;
    s.io.chooseScope = async (p) => {
      offered = { wholeBytes: p.wholeBytes, proposal: p.proposal.map((e) => e.source) };
      return 'paths';
    };
    s.io.choose = async (proposal) => proposal.filter((e) => e.source !== 'docker-volume:tidepool-server_production_traefik').map((e) => e.source);
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask', acceptProposed: false })), store(), s.io);
    expect(plan.refusals).toEqual([]);
    expect(offered?.wholeBytes).toBe(7_000_000_000);
    expect(plan.details?.entries.map((e) => e.source)).not.toContain('docker-volume:tidepool-server_production_traefik');
    expect(plan.details?.entries.some((e) => e.wholeFilesystem)).toBe(false);
    const left = plan.details?.notArchived ?? [];
    expect(left.map((e) => e.source)).toContain('docker-volume:tidepool-server_production_traefik');
    for (const e of plan.proposal.seen) expect(left).toContainEqual({ source: e.source, bytes: e.bytes, reason: e.reason });
    const traefik = left.find((e) => e.source === 'docker-volume:tidepool-server_production_traefik')!;
    expect(traefik.bytes).toBeGreaterThanOrEqual(0);
    expect(traefik.reason).toBeTruthy();
  });

  it('with the "whole" answer archives `/`', async () => {
    const s = fakeServer();
    s.io.chooseScope = async () => 'whole';
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask', acceptProposed: false })), store(), s.io);
    expect(plan.details?.entries.map((e) => e.source)).toEqual(['/']);
    expect(plan.details?.notArchived).toEqual([]);
  });

  it('asks with an empty proposal and does not refuse for no paths', async () => {
    const s = fakeServer({ inventory: INVENTORY_EMPTY });
    let seen: unknown;
    s.io.chooseScope = async (p) => {
      seen = p.proposal;
      return 'whole';
    };
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask', acceptProposed: false })), store(), s.io);
    expect(seen).toEqual([]);
    expect(plan.refusals).toEqual([]);
    expect(plan.details?.entries.map((e) => e.source)).toEqual(['/']);
  });

  it('without chooseScope, "ask" follows the plain flow', async () => {
    const s = fakeServer();
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask' })), store(), s.io);
    expect(plan.details?.entries.some((e) => e.wholeFilesystem)).toBe(false);
    expect(plan.details?.entries.length).toBe(4);
    await expect(planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask', acceptProposed: false })), store(), fakeServer().io)).rejects.toThrow(
      /--accept-proposed.*--path/
    );
  });

  it('stores the source snapshot in details', async () => {
    const sourceSnapshot = { provider: 'vultr' as const, id: 'snap-1', name: 'boundary-snapshot-0a1b2c3d' };
    const plan = await planHostArchive(hostContext(hostOptions({ sourceSnapshot })), store(), fakeServer().io);
    expect(plan.details?.sourceSnapshot).toEqual(sourceSnapshot);
    const plain = await planHostArchive(hostContext(hostOptions()), store(), fakeServer().io);
    expect(plain.details?.sourceSnapshot).toBeUndefined();
  });
});

describe('snapshot-sourced records', () => {
  const snapRecord = (over: Partial<MigrationRecord> = {}) =>
    record({ details: { archiveId: '2026-12-04-aaaa', origin: 'host', sourceSnapshot: { provider: 'vultr', id: 'snap-1', name: 'boundary-snapshot-0a1b2c3d' } }, ...over });

  it('--cleanup deletes only the snapshotIds entry, never the source snapshot', async () => {
    const del = vi.fn(async () => undefined);
    vi.spyOn(snapshots, 'snapshotClientFor').mockReturnValue({ delete: del } as unknown as ReturnType<typeof snapshots.snapshotClientFor>);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await cleanupHostSnapshots(hostContext(hostOptions({ cleanup: true, confirm: 'api' })), [snapRecord({ snapshotIds: ['kept-1'] })]);
    expect(del.mock.calls.map((c) => c[0])).toEqual(['kept-1']);
    log.mockRestore();
  });

  it.each(['failed', 'interrupted', 'running'] as const)('a rerun after a %s snapshot-sourced record is not blocked', async (status) => {
    const s = fakeServer({ records: [snapRecord({ status })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).resolves.toBeUndefined();
  });

  it('an unfinished record without a source snapshot still blocks', async () => {
    const s = fakeServer({ records: [record({ status: 'interrupted' })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).rejects.toThrow(/--resume/);
  });

  it('a rerun after a failed snapshot-sourced record plans normally', async () => {
    const s = fakeServer({ records: [snapRecord({ status: 'failed' })] });
    await expect(hostPreconditions(hostContext(hostOptions()), s.io)).resolves.toBeUndefined();
    const plan = await planHostArchive(hostContext(hostOptions()), store(), s.io);
    expect(plan.refusals).toEqual([]);
  });
});

describe('scope refusals and dry run', () => {
  it('refuses --whole-filesystem together with --path', async () => {
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: true, paths: ['/home/gitlab/tidepool-server'] })), store(), fakeServer().io);
    expect(plan.refusals).toContain("--whole-filesystem can't be combined with --path or --extra-path.");
  });

  it('asks for scope on a dry run too', async () => {
    const s = fakeServer();
    let asked = false;
    s.io.chooseScope = async () => {
      asked = true;
      return 'whole';
    };
    const plan = await planHostArchive(hostContext(hostOptions({ wholeFilesystem: 'ask', acceptProposed: false, dryRun: true })), store(), s.io);
    expect(asked).toBe(true);
    expect(plan.details?.entries.map((e) => e.source)).toEqual(['/']);
  });
});

describe('hostPlanDocument for a snapshot run', () => {
  const sourceSnapshot = { provider: 'digitalocean' as const, id: '123', name: 'old-app-2019' };
  const temporaryServer = { provider: 'digitalocean' as const, id: '42', name: 'boundary-snapshot-x', plan: 's-1vcpu-1gb', region: 'nyc3', hourly: 0.009 };

  it('adds the source snapshot, the temporary server and earlier leftovers', async () => {
    const options = hostOptions({ sourceSnapshot, temporaryServer });
    const ctx = hostContext(options);
    const plan = await planHostArchive(ctx, store(), fakeServer().io);
    const doc = hostPlanDocument(ctx, plan) as Record<string, unknown>;
    expect(doc['sourceSnapshot']).toEqual(sourceSnapshot);
    expect(doc['temporaryServer']).toEqual(temporaryServer);
    expect(doc['earlierRunLeftovers']).toEqual([]);
  });

  it('leaves them out of a plain host plan', async () => {
    const ctx = hostContext(hostOptions());
    const doc = hostPlanDocument(ctx, await planHostArchive(ctx, store(), fakeServer().io)) as Record<string, unknown>;
    expect('sourceSnapshot' in doc || 'temporaryServer' in doc || 'earlierRunLeftovers' in doc).toBe(false);
  });

  it('writes the snapshot archive plan sample', async () => {
    const earlierRunLeftovers = [{ kind: 'server' as const, id: '987654', name: 'boundary-snapshot-0ldrun00', billing: true }];
    const ctx = hostContext(hostOptions({ environment: 'old-app-2019', provider: 'digitalocean', destroy: true, wholeFilesystem: true, sourceSnapshot, temporaryServer, earlierRunLeftovers }));
    const doc = hostPlanDocument(ctx, await planHostArchive(ctx, store(), fakeServer().io)) as Record<string, unknown>;
    // Temporary folders, the disk's free space and the archive id change between runs.
    const fixed = JSON.parse(JSON.stringify({ ...doc, archiveId: '2026-12-10-ab12cd34', store: doc['store'] ? { type: 'local', root: '/work/old-app/.boundary/archives', freeBytes: 50 * 1024 ** 3 } : null }));
    expect(fixed.earlierRunLeftovers).toEqual(earlierRunLeftovers);
    await expect(`${JSON.stringify(fixed, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-archive-plan.json');
  });
});
