import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openWorkspaceDatabase, type WorkspaceDb } from '../src/db/workspace-db';
import { projects, environments, deployments, migrations, reservedIPs } from '../src/db/schema';
import * as ledger from '../src/db/resource-ledger';
import { insertResource, listRows, hasBackfilled } from '../src/db/resource-ledger';
import { backfillWorkspace, type StateRead } from '../src/cost/backfill';

const NOW = new Date('2026-11-20T00:00:00Z');
const D1 = new Date('2026-05-01T00:00:00Z');
const D2 = new Date('2026-06-01T00:00:00Z');
vi.mock('../src/db/resource-ledger', async (orig) => {
  const actual = await orig<typeof import('../src/db/resource-ledger')>();
  return { ...actual, insertResource: vi.fn(actual.insertResource) };
});

function showJson(over: Record<string, unknown> = {}) {
  return {
    values: {
      root_module: {
        resources: [
          {
            address: 'hcloud_server.instance',
            mode: 'managed',
            type: 'hcloud_server',
            name: 'instance',
            values: { id: '100', name: 'p-prod', server_type: 'cx23', location: 'fsn1', ...over },
          },
        ],
      },
    },
  };
}

describe('backfillWorkspace', () => {
  let handle: ReturnType<typeof openWorkspaceDatabase>;
  let db: WorkspaceDb;
  beforeEach(() => {
    handle = openWorkspaceDatabase(':memory:');
    db = handle.db;
    db.insert(projects).values({ id: 'pid', name: 'p' }).run();
    db.insert(environments).values({ id: 'eid', projectId: 'pid', name: 'prod' }).run();
  });
  afterEach(() => handle.close());

  function deployment(over: Record<string, unknown> = {}) {
    db.insert(deployments)
      .values({
        id: `d-${Math.random()}`,
        projectId: 'pid',
        environmentId: 'eid',
        provider: 'hetzner',
        status: 'deployed',
        region: 'fsn1',
        startedAt: D1,
        updatedAt: D1,
        ...over,
      } as typeof deployments.$inferInsert)
      .run();
  }
  const deps = (readState: (env: string, provider: string) => Promise<StateRead>) => ({ readState, now: NOW });
  const ok = (v: unknown = showJson()): Promise<StateRead> => Promise.resolve({ state: v });
  const none = async (): Promise<StateRead> => ({ none: true });

  it('backfills current state with deployment start time', async () => {
    deployment();
    deployment({ startedAt: D2 });
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => ok()));
    expect(r.inserted).toBe(1);
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      project: 'p', environment: 'prod', provider: 'hetzner', resourceType: 'instance',
      remoteId: '100', source: 'backfilled', terraformAddress: 'hcloud_server.instance', destroyedAt: null,
    });
    expect(rows[0]!.createdAt.getTime()).toBe(D1.getTime());
    expect(rows[0]!.segments).toHaveLength(1);
    expect(rows[0]!.segments[0]).toMatchObject({ priceKey: 'hetzner:server:cx23:fsn1', quantity: 1, endsAt: null });
  });

  it('backfills a destroyed deployment from deployment_config', async () => {
    deployment({
      provider: 'vultr',
      status: 'destroyed',
      instanceId: 'vu-1',
      region: 'ewr',
      updatedAt: D2,
      deploymentConfig: JSON.stringify({ infrastructure: { compute: { vcpus: 2, ram_gb: 4 } } }),
    });
    deployment({ provider: 'aws', status: 'destroyed', instanceId: 'i-1' });
    const r = await backfillWorkspace(db, '/ws', 'p', deps(none));
    expect(r.inserted).toBe(1);
    const row = listRows(db)[0]!;
    expect(row).toMatchObject({ provider: 'vultr', remoteId: 'vu-1', region: 'ewr', source: 'backfilled' });
    expect(row.createdAt.getTime()).toBe(D1.getTime());
    expect(row.destroyedAt!.getTime()).toBe(D2.getTime());
    expect(row.segments[0]).toMatchObject({ priceKey: 'vultr:instance:vc2-2c-4gb:ewr', endsAt: D2 });
  });

  it('uses a null price key when deployment_config has no compute size', async () => {
    deployment({ status: 'destroyed', instanceId: 'h-1', updatedAt: D2, deploymentConfig: { project: 'p' } });
    await backfillWorkspace(db, '/ws', 'p', deps(none));
    expect(listRows(db)[0]!.segments[0]!.priceKey).toBeNull();
  });

  it('does not duplicate observed rows', async () => {
    deployment();
    insertResource(
      db,
      { project: 'p', environment: 'prod', provider: 'hetzner', account: null, resourceType: 'instance', remoteId: '100',
        terraformAddress: 'hcloud_server.instance', name: null, region: 'fsn1', createdAt: D2, destroyedAt: null, source: 'observed' },
      { startsAt: D2, priceKey: 'hetzner:server:cx23:fsn1', quantity: 1 }
    );
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => ok()));
    expect(r.inserted).toBe(0);
    expect(listRows(db)).toHaveLength(1);
  });

  it('runs once per environment', async () => {
    deployment();
    let calls = 0;
    const readState = async () => {
      calls++;
      return ok();
    };
    await backfillWorkspace(db, '/ws', 'p', deps(readState));
    const second = await backfillWorkspace(db, '/ws', 'p', deps(readState));
    expect(second.inserted).toBe(0);
    expect(calls).toBe(1);
  });

  it('snapshot without size gets a null price key', async () => {
    deployment({ provider: 'digitalocean' });
    db.insert(migrations)
      .values({
        id: 'm1', projectId: 'p', environmentId: 'prod', provider: 'digitalocean', kind: 'resize', status: 'completed',
        completedPhases: [], configSha256: 'x', snapshotIds: ['snap-1'], details: {}, startedAt: D2, updatedAt: D2,
      })
      .run();
    const r = await backfillWorkspace(db, '/ws', 'p', deps(none));
    expect(r.inserted).toBe(1);
    const row = listRows(db)[0]!;
    expect(row).toMatchObject({ resourceType: 'snapshot', remoteId: 'snap-1', provider: 'digitalocean', destroyedAt: null });
    expect(row.segments[0]!.priceKey).toBeNull();
  });

  it('backfills reserved IPs with allocation and release times', async () => {
    deployment({ provider: 'vultr' });
    db.insert(reservedIPs)
      .values({ id: 'r1', provider: 'vultr', region: 'ewr', ip: '203.0.113.5', status: 'released', project: 'p', environment: 'prod', allocatedAt: D1, releasedAt: D2 })
      .run();
    await backfillWorkspace(db, '/ws', 'p', deps(none));
    const row = listRows(db).find((x) => x.resourceType === 'reserved_ip')!;
    expect(row).toMatchObject({ remoteId: '203.0.113.5', region: 'ewr' });
    expect(row.createdAt.getTime()).toBe(D1.getTime());
    expect(row.destroyedAt!.getTime()).toBe(D2.getTime());
    expect(row.segments[0]!.priceKey).toBe('vultr:reserved_ip:ip:ewr');
  });

  it('a failed state read leaves the environment unmarked and returns a gap', async () => {
    deployment();
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => ({ error: 'secret-token-xyz' })));
    expect(r.inserted).toBe(0);
    expect(hasBackfilled(db, 'p', 'prod')).toBe(false);
    expect(r.gaps).toEqual([
      {
        kind: 'provider_unreachable',
        provider: 'hetzner',
        project: 'p',
        environment: 'prod',
        message: 'Could not read Terraform state; backfill will retry on the next run.',
      },
    ]);
    expect(JSON.stringify(r.gaps)).not.toContain('secret-token-xyz');
  });

  it('a throwing readState counts as a failed read', async () => {
    deployment();
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => {
      throw new Error('boom');
    }));
    expect(r.gaps).toHaveLength(1);
    expect(hasBackfilled(db, 'p', 'prod')).toBe(false);
  });

  it('a later run with a good read backfills the environment', async () => {
    deployment();
    await backfillWorkspace(db, '/ws', 'p', deps(async () => ({ error: 'x' })));
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => ok()));
    expect(r.inserted).toBe(1);
    expect(r.gaps).toEqual([]);
    expect(hasBackfilled(db, 'p', 'prod')).toBe(true);
  });

  it('a none read marks the environment done', async () => {
    deployment();
    const r = await backfillWorkspace(db, '/ws', 'p', deps(none));
    expect(r.gaps).toEqual([]);
    expect(hasBackfilled(db, 'p', 'prod')).toBe(true);
  });

  it('a failure mid-environment leaves no rows and the next run recovers', async () => {
    deployment();
    db.insert(reservedIPs)
      .values({ id: 'r1', provider: 'hetzner', region: 'fsn1', ip: '203.0.113.9', status: 'in_use', project: 'p', environment: 'prod', allocatedAt: D1 })
      .run();
    const real = vi.mocked(ledger.insertResource).getMockImplementation()!;
    let n = 0;
    vi.mocked(ledger.insertResource).mockImplementation((...args) => {
      if (++n === 2) throw new Error('disk full');
      return real(...args);
    });
    try {
      await expect(backfillWorkspace(db, '/ws', 'p', deps(async () => ok()))).rejects.toThrow('disk full');
      expect(listRows(db)).toHaveLength(0);
      expect(hasBackfilled(db, 'p', 'prod')).toBe(false);
    } finally {
      vi.mocked(ledger.insertResource).mockImplementation(real);
    }
    const r = await backfillWorkspace(db, '/ws', 'p', deps(async () => ok()));
    expect(r.inserted).toBe(2);
    expect(hasBackfilled(db, 'p', 'prod')).toBe(true);
  });
});
