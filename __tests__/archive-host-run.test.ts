import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  planHostArchive,
  runHostPhases,
  confirmHost,
  hostRecordKey,
  hostStopApp,
  hostStartApp,
  restartHostApp,
  agreeToStopServices,
  type HostRunDeps,
  type HostArchiveDetails,
} from '../src/commands/archive-host';
import { LocalArchiveStore } from '../src/utils/archive-store';
import { RunEvents } from '../src/utils/run-events';
import type { MigrationRecord } from '../src/db/migration-records';
import type { AddressRecord } from '../src/providers/cloudflare-records';
import { fakeServer, hostOptions, hostContext } from './helpers/host-archive';

const DNS: AddressRecord[] = [
  { zoneId: 'z1', zoneName: 'tidepool.example', id: 'r1', type: 'A', name: 'api.tidepool.example', content: '203.0.113.48', proxied: false },
];

async function setup(over: Parameters<typeof hostOptions>[0] = {}, server = fakeServer({ dns: DNS })) {
  const ctx = hostContext(hostOptions(over));
  const store = new LocalArchiveStore(fs.mkdtempSync(path.join(os.tmpdir(), 'host-run-')));
  const plan = await planHostArchive(ctx, store, server.io);
  expect(plan.refusals).toEqual([]);
  const record: MigrationRecord = {
    id: 'rec1', project: ctx.project, environment: 'api', provider: plan.details!.recordProvider, kind: 'archive', status: 'running',
    completedPhases: [], configSha256: '', snapshotIds: [], details: plan.details as unknown as Record<string, unknown>,
  };
  const calls: string[] = [];
  const scripts: string[] = [];
  const deps: HostRunDeps = {
    save: async () => undefined,
    clients: server.io.clients(),
    deleteDnsRecord: async (r) => {
      calls.push(`DELETE dns ${r.id}`);
    },
    lock: async () => {
      calls.push('lock');
    },
    stop: (d, save) => hostStopApp(ctx, d, save, async (name) => void scripts.push(name)),
    start: (d, save) => hostStartApp(ctx, d, save, async (name) => void scripts.push(name)),
    copy: async (e) => {
      const data = Buffer.from(`stream ${e.index}`);
      const { Readable } = await import('stream');
      return (await store.writeStream(ctx.project, 'api', plan.details!.archiveId, e.stream, Readable.from([data]))).sha256;
    },
    verify: async () => [],
    snapshot: async () => {
      calls.push('snapshot');
    },
    forgetHost: async (a) => {
      calls.push(`known_hosts ${a}`);
    },
  };
  // The fake server's instance client records its deletes in server.calls.
  const events = new RunEvents(ctx.log, 'archive', { stdout: false });
  return { ctx, store, plan, record, deps, calls, scripts, server, events, d: plan.details as HostArchiveDetails };
}

describe('host archive phases', () => {
  it('a completed run returns its archive id', async () => {
    const t = await setup();
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(outcome.status).toBe('completed');
    expect(outcome.archiveId).toBe(t.d.archiveId);
  });

  it('with every container stopped, stop and a failed copy start nothing', async () => {
    const t = await setup();
    t.deps.copy = async () => {
      throw new Error('ssh dropped');
    };
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(outcome.status).toBe('failed');
    expect(t.d.docker?.containers).toEqual([]);
    expect(t.scripts).toEqual([]);
  });

  it('destroy without --destroy writes the manifest and deletes nothing', async () => {
    const t = await setup();
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(outcome.status).toBe('completed');
    const m = await t.store.readManifest('tidepool', 'api', t.d.archiveId);
    expect(m.version).toBe(2);
    expect(m.origin).toBe('host');
    expect(m.provider).toBe('vultr');
    expect(m.instance?.label).toBe('api.tidepool.example');
    expect(m.host).toEqual({ address: '203.0.113.48', user: 'root', arch: 'x86_64' });
    expect(m.localImages).toContain('tidepool_server_production_django');
    expect(m.owners.users['1003']).toBe('gitlab');
    expect(m.configSha256).toBeNull();
    expect(m.entries).toHaveLength(4);
    expect(fs.existsSync(path.join(t.store.dir('tidepool', 'api', t.d.archiveId), 'infra.json'))).toBe(false);
    expect(t.calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
    expect(t.server.calls).toEqual([]);
  });

  it('destroy deletes records, then the instance, then volumes', async () => {
    const t = await setup({ destroy: true, destroyVolumes: true, skipSnapshot: true });
    const order: string[] = [];
    t.deps.deleteDnsRecord = async (r) => void order.push(`dns ${r.id}`);
    const vultr = t.deps.clients.vultr!;
    t.deps.clients = {
      vultr: {
        ...vultr,
        deleteInstance: async (id) => void order.push(`instance ${id}`),
        deleteVolume: async (id) => void order.push(`volume ${id}`),
      },
    };
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(outcome.status).toBe('completed');
    expect(order).toEqual(['dns r1', 'instance 0c0c0c0c-0000-4000-8000-000000000001', 'volume vol-1']);
    expect(t.calls).toContain('known_hosts 203.0.113.48');
  });

  it('only deletes volumes with --destroy-volumes', async () => {
    const t = await setup({ destroy: true, skipSnapshot: true });
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(t.server.calls).toEqual(['DELETE instance 0c0c0c0c-0000-4000-8000-000000000001']);
  });

  it('resume after a partial destroy finishes it', async () => {
    const t = await setup({ destroy: true, skipSnapshot: true });
    let fail = true;
    const vultr = t.deps.clients.vultr!;
    t.deps.clients = {
      vultr: {
        ...vultr,
        deleteInstance: async (id) => {
          if (fail) {
            fail = false;
            throw new Error('HTTP 500');
          }
          // The instance went away anyway; the client treats the 404 as deleted.
          await vultr.deleteInstance(id);
        },
      },
    };
    const first = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(first.status).toBe('failed');
    expect(t.record.completedPhases).toContain('verify-archive');
    const dnsBefore = t.calls.filter((c) => c.startsWith('DELETE dns')).length;
    t.record.status = 'running';
    const second = await runHostPhases(t.ctx, t.store, t.record, t.events, 'resume', t.deps);
    expect(second.status).toBe('completed');
    expect(t.record.status).toBe('completed');
    // Records deleted by the first attempt aren't deleted again.
    expect(t.calls.filter((c) => c.startsWith('DELETE dns')).length).toBe(dnsBefore);
  });

  it('keeps the source snapshot out of snapshotIds and in the manifest-bound details', async () => {
    const sourceSnapshot = { provider: 'vultr' as const, id: 'snap-1', name: 'boundary-snapshot-0a1b2c3d' };
    const t = await setup({ sourceSnapshot });
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(outcome.status).toBe('completed');
    expect(t.record.snapshotIds).toEqual([]);
    expect((t.record.details as unknown as HostArchiveDetails).sourceSnapshot).toEqual(sourceSnapshot);
  });

  it('takes the snapshot first with --destroy', async () => {
    const t = await setup({ destroy: true });
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(t.calls[0]).toBe('snapshot');
  });
});

describe('restartHostApp', () => {
  it('starts what was stopped when interrupted during copy, and nothing after destroy', async () => {
    const t = await setup({}, fakeServer({ dns: DNS, running: ['web'] }));
    let started = 0;
    t.deps.start = async () => void started++;
    expect(await restartHostApp(t.record, t.deps, 'destroy')).toBe(false);
    expect(started).toBe(0);
    expect(await restartHostApp(t.record, t.deps, 'copy')).toBe(true);
    expect(started).toBe(1);
  });
});

describe('native database units', () => {
  const PG = 'postgresql@16-main.service';
  const REDIS = 'redis-server.service';
  const details = (over: Partial<HostArchiveDetails> = {}): HostArchiveDetails =>
    ({
      appSteps: 'docker',
      docker: { containers: [], domains: [], curl: true },
      nativeServices: [
        { process: 'postgres', unit: PG, version: '16.4', dataDir: '/var/lib/postgresql/16/main' },
        { process: 'redis-server', unit: REDIS, version: '7.0.15', dataDir: '/var/lib/redis' },
      ],
      ...over,
    }) as unknown as HostArchiveDetails;
  const harness = (active: string[]) => {
    const ctx = hostContext(hostOptions());
    const order: string[] = [];
    const runScript = async (name: string) => void order.push(name);
    const query = async () => active.map((u) => `unit\t${u}\tactive`).join('\n');
    const startContainers = async () => void order.push('docker start');
    const save = async () => void order.push('save');
    return { ctx, order, runScript, query, startContainers, save };
  };

  it('stops units after the Docker defaults and starts them before', async () => {
    const h = harness([PG, REDIS]);
    const d = details({ docker: { containers: [{ id: 'aaaaaaaaaaaa', name: 'web', level: 0 }], domains: [], curl: true, stoppedAt: 'then' } });
    await hostStopApp(h.ctx, d, h.save, h.runScript, h.query);
    expect(h.order).toEqual(['docker stop', 'save', 'systemctl stop']);
    h.order.length = 0;
    await hostStartApp(h.ctx, d, h.save, h.runScript, h.startContainers);
    expect(h.order).toEqual(['systemctl start', 'save', 'docker start']);
  });

  it('stops units when no container is running', async () => {
    const h = harness([PG, REDIS]);
    const d = details();
    await hostStopApp(h.ctx, d, h.save, h.runScript, h.query);
    expect(h.order).toEqual(['save', 'systemctl stop']);
    expect(d.nativeServices!.every((s) => s.stoppedAt)).toBe(true);
  });

  it('starts only units it stopped', async () => {
    const h = harness([PG]);
    const d = details();
    await hostStopApp(h.ctx, d, h.save, h.runScript, h.query);
    expect(d.nativeServices!.map((s) => Boolean(s.stoppedAt))).toEqual([true, false]);
    const scripts: string[] = [];
    await hostStartApp(h.ctx, d, h.save, async (_n, script) => void scripts.push(script), h.startContainers);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain(`'${PG}'`);
    expect(scripts[0]).not.toContain(REDIS);
    expect(h.order).not.toContain('docker start');
  });

  it('resumes after an interrupt between docker stop and systemctl stop', async () => {
    const h = harness([]);
    const d = details({ docker: { containers: [{ id: 'aaaaaaaaaaaa', name: 'web', level: 0 }], domains: [], curl: true, stoppedAt: 'then' } });
    await hostStartApp(h.ctx, d, h.save, h.runScript, h.startContainers);
    expect(h.order).toEqual(['docker start']);
  });

  it('saves stoppedAt before stopping', async () => {
    const h = harness([PG]);
    const d = details();
    let savedBeforeStop = false;
    await hostStopApp(h.ctx, d, async () => void (savedBeforeStop = Boolean(d.nativeServices![0]!.stoppedAt)), async (name) => {
      if (name === 'systemctl stop') expect(savedBeforeStop).toBe(true);
    }, h.query);
    expect(savedBeforeStop).toBe(true);
  });

  it('stops nothing and starts nothing when no unit is active', async () => {
    const h = harness([]);
    const d = details();
    await hostStopApp(h.ctx, d, h.save, h.runScript, h.query);
    expect(h.order).not.toContain('systemctl stop');
    h.order.length = 0;
    await hostStartApp(h.ctx, d, h.save, h.runScript, h.startContainers);
    expect(h.order).toEqual([]);
  });

  it('asks before stopping units on a terminal', async () => {
    const dbs = [{ process: 'postgres' as const, unit: PG, version: '16.4', dataDir: '/d', configPath: null, bytes: 1, action: 'stop' as const, reason: null }];
    const no = vi.fn(async () => false);
    await expect(agreeToStopServices(hostOptions(), dbs, { confirmServices: no })).rejects.toThrow(
      `Nothing was changed; the archive needs to stop ${PG}.`
    );
    expect(no).toHaveBeenCalledOnce();
    const ask = vi.fn(async () => true);
    await agreeToStopServices(hostOptions({ stopServices: true }), dbs, { confirmServices: ask });
    await agreeToStopServices(hostOptions(), [], { confirmServices: ask });
    expect(ask).not.toHaveBeenCalled();
    await expect(agreeToStopServices(hostOptions(), dbs, { confirmServices: ask })).resolves.toBeUndefined();
  });
});

describe('confirmation', () => {
  it('asks for the instance label with --destroy', async () => {
    const t = await setup({ destroy: true });
    await expect(confirmHost({ ...t.ctx.options, confirm: 'api.tidepool.example' }, t.d)).resolves.toBeUndefined();
    await expect(confirmHost({ ...t.ctx.options, confirm: 'api' }, t.d)).rejects.toThrow(/api.tidepool.example/);
  });

  it('asks for the environment without --destroy', async () => {
    const t = await setup();
    await expect(confirmHost({ ...t.ctx.options, confirm: 'api' }, t.d)).resolves.toBeUndefined();
  });

  it('asks for the snapshot name on a snapshot run', async () => {
    const t = await setup({ destroy: true });
    const sourceSnapshot = { provider: 'digitalocean' as const, id: '1', name: 'old-snap' };
    await expect(confirmHost({ ...t.ctx.options, sourceSnapshot, confirm: 'old-snap' }, t.d)).resolves.toBeUndefined();
    await expect(confirmHost({ ...t.ctx.options, sourceSnapshot, confirm: 'api' }, t.d)).rejects.toThrow(/old-snap/);
  });
});

describe('record key', () => {
  it('uses provider none when no instance matched', async () => {
    const t = await setup({}, fakeServer({ instances: { vultr: [] } }));
    expect(hostRecordKey('tidepool', 'api', t.d)).toEqual({ project: 'tidepool', environment: 'api', provider: 'none' });
  });
});

describe('RESTORE.md', () => {
  it('is written beside the manifest, before it', async () => {
    const t = await setup();
    const order: string[] = [];
    const write = t.store.writeFile.bind(t.store);
    t.store.writeFile = async (project, env, id, name, text) => {
      order.push(name);
      return write(project, env, id, name, text);
    };
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(order).toEqual(['SHA256SUMS', 'RESTORE.md', 'manifest.json']);
    const text = fs.readFileSync(path.join(t.store.dir('tidepool', 'api', t.d.archiveId), 'RESTORE.md'), 'utf8');
    expect(text).toContain(`# Restoring archive ${t.d.archiveId}`);
  });

  it('puts native databases in the manifest only when there were any', async () => {
    const t = await setup();
    t.d.inventory.nativeDatabases = [{ process: 'postgres', unit: 'postgresql@16-main.service', version: '16.4', dataDir: '/var/lib/postgresql/16/main' }];
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect((await t.store.readManifest('tidepool', 'api', t.d.archiveId)).nativeDatabases).toEqual(t.d.inventory.nativeDatabases);
    const u = await setup();
    await runHostPhases(u.ctx, u.store, u.record, u.events, 'run', u.deps);
    expect('nativeDatabases' in (await u.store.readManifest('tidepool', 'api', u.d.archiveId))).toBe(false);
  });
});

describe('powering off an instance the picker powered on', () => {
  const powered = { poweredOn: { provider: 'vultr' as const, id: '0c0c0c0c-0000-4000-8000-000000000001' } };

  it('powers it off at the end when not destroying', async () => {
    const t = await setup(powered);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    const printed = log.mock.calls.map((c) => c.join(' ')).join('\n');
    log.mockRestore();
    expect(outcome.status).toBe('completed');
    expect(t.server.calls).toEqual(['POWEROFF 0c0c0c0c-0000-4000-8000-000000000001']);
    expect(t.d.deleted).toContain('poweroff:0c0c0c0c-0000-4000-8000-000000000001');
    expect(printed).toContain('Powered 203.0.113.48 off again. It keeps billing while stopped on Vultr, Hetzner and DigitalOcean; --destroy deletes it.');
    expect(printed).not.toContain('still running and billing');
  });

  it('does not power it off again on resume once done', async () => {
    const t = await setup(powered);
    t.d.deleted = ['poweroff:0c0c0c0c-0000-4000-8000-000000000001'];
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(t.server.calls).toEqual([]);
  });

  it('does not power off an instance that was already running', async () => {
    const t = await setup();
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(t.server.calls.filter((c) => c.startsWith('POWEROFF'))).toEqual([]);
  });

  it('deletes it, and does not power it off, with --destroy', async () => {
    const t = await setup({ ...powered, destroy: true, skipSnapshot: true });
    await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    expect(t.server.calls.filter((c) => c.startsWith('POWEROFF'))).toEqual([]);
    expect(t.server.calls).toContain('DELETE instance 0c0c0c0c-0000-4000-8000-000000000001');
  });

  it('says --resume will power it off after a failed copy, and leaves it on', async () => {
    const t = await setup(powered);
    t.deps.copy = async () => {
      throw new Error('ssh dropped');
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outcome = await runHostPhases(t.ctx, t.store, t.record, t.events, 'run', t.deps);
    const printed = err.mock.calls.map((c) => c.join(' ')).join('\n');
    err.mockRestore();
    expect(outcome.status).toBe('failed');
    expect(printed).toContain('Boundary powered 203.0.113.48 on for this archive; it stays on so --resume can continue, and --resume powers it off at the end.');
    expect(t.server.calls).toEqual([]);
  });
});
