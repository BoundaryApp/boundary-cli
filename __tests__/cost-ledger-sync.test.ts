import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openWorkspaceDatabase, type WorkspaceDb } from '../src/db/workspace-db';
import { insertResource, listRows } from '../src/db/resource-ledger';
import { syncLedger } from '../src/cost/ledger-sync';
import type { StateResource } from '../src/cost/state-resources';

const owner = { project: 'p', environment: 'prod', provider: 'hetzner' as const, account: 'acct' };
const T0 = new Date('2026-03-01T00:00:00Z');
const T1 = new Date('2026-03-10T00:00:00Z');
const T2 = new Date('2026-03-20T00:00:00Z');

function res(over: Partial<StateResource> = {}): StateResource {
  return {
    terraformAddress: 'hcloud_server.server',
    remoteId: '100',
    resourceType: 'instance',
    name: 'p-prod',
    region: 'fsn1',
    priceKey: 'hetzner:server:cx22:fsn1',
    quantity: 1,
    createdAt: null,
    ...over,
  };
}

describe('syncLedger', () => {
  let handle: ReturnType<typeof openWorkspaceDatabase>;
  let db: WorkspaceDb;
  beforeEach(() => {
    handle = openWorkspaceDatabase(':memory:');
    db = handle.db;
  });
  afterEach(() => handle.close());

  it('first sync inserts every resource', () => {
    const r = syncLedger(db, owner, [res(), res({ remoteId: '200', terraformAddress: 'hcloud_volume.v', resourceType: 'volume', priceKey: 'hetzner:volume:gb:fsn1', quantity: 50 })], T0);
    expect(r).toEqual({ created: 2, closed: 0, resized: 0 });
    const rows = listRows(db);
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.source === 'observed' && x.account === 'acct' && x.createdAt.getTime() === T0.getTime())).toBe(true);
    expect(rows.every((x) => x.segments.length === 1 && x.segments[0].endsAt === null)).toBe(true);
  });

  it('second identical sync changes nothing', () => {
    syncLedger(db, owner, [res()], T0);
    const r = syncLedger(db, owner, [res()], T1);
    expect(r).toEqual({ created: 0, closed: 0, resized: 0 });
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].segments).toHaveLength(1);
  });

  it('resize opens a new segment on the same row', () => {
    syncLedger(db, owner, [res()], T0);
    const r = syncLedger(db, owner, [res({ priceKey: 'hetzner:server:cx32:fsn1' })], T1);
    expect(r).toEqual({ created: 0, closed: 0, resized: 1 });
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].segments.map((s) => s.priceKey)).toEqual(['hetzner:server:cx22:fsn1', 'hetzner:server:cx32:fsn1']);
    expect(rows[0].segments[0].endsAt?.getTime()).toBe(T1.getTime());
    expect(rows[0].segments[1].endsAt).toBeNull();
  });

  it('quantity change is a resize', () => {
    const vol = res({ remoteId: '200', resourceType: 'volume', priceKey: 'hetzner:volume:gb:fsn1', quantity: 50 });
    syncLedger(db, owner, [vol], T0);
    const r = syncLedger(db, owner, [{ ...vol, quantity: 100 }], T1);
    expect(r.resized).toBe(1);
    expect(listRows(db)[0].segments.map((s) => s.quantity)).toEqual([50, 100]);
  });

  it('replaced server closes the old row and opens a new one', () => {
    syncLedger(db, owner, [res()], T0);
    const r = syncLedger(db, owner, [res({ remoteId: '101' })], T1);
    expect(r).toEqual({ created: 1, closed: 1, resized: 0 });
    const rows = listRows(db);
    expect(rows).toHaveLength(2);
    const old = rows.find((x) => x.remoteId === '100')!;
    const fresh = rows.find((x) => x.remoteId === '101')!;
    expect(old.destroyedAt?.getTime()).toBe(T1.getTime());
    expect(fresh.destroyedAt).toBeNull();
  });

  it('empty state closes every terraform row but leaves snapshot rows open', () => {
    syncLedger(db, owner, [res()], T0);
    insertResource(
      db,
      { ...owner, resourceType: 'snapshot', remoteId: 'snap1', terraformAddress: null, name: 's', region: 'fsn1', createdAt: T0, destroyedAt: null, source: 'backfilled' },
      { startsAt: T0, priceKey: 'hetzner:snapshot:gb:fsn1', quantity: 10 }
    );
    const r = syncLedger(db, owner, [], T1);
    expect(r).toEqual({ created: 0, closed: 1, resized: 0 });
    const rows = listRows(db);
    expect(rows.find((x) => x.remoteId === '100')!.destroyedAt?.getTime()).toBe(T1.getTime());
    expect(rows.find((x) => x.remoteId === 'snap1')!.destroyedAt).toBeNull();
  });

  it('uses provider createdAt when present', () => {
    const created = new Date('2026-02-15T12:00:00Z');
    syncLedger(db, owner, [res({ createdAt: created })], T2);
    const row = listRows(db)[0];
    expect(row.createdAt.getTime()).toBe(created.getTime());
    expect(row.segments[0].startsAt.getTime()).toBe(created.getTime());
  });

  it('remote id that reappears reopens its closed row', () => {
    syncLedger(db, owner, [res()], T0);
    syncLedger(db, owner, [], T1);
    const r = syncLedger(db, owner, [res({ priceKey: 'hetzner:server:cx32:fsn1' })], T2);
    expect(r.closed).toBe(0);
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].destroyedAt).toBeNull();
    expect(rows[0].segments).toHaveLength(2);
    expect(rows[0].segments[0].endsAt?.getTime()).toBe(T1.getTime());
    expect(rows[0].segments[1]).toMatchObject({ priceKey: 'hetzner:server:cx32:fsn1', endsAt: null });
    expect(rows[0].segments[1].startsAt.getTime()).toBe(T2.getTime());
  });

  it('remote id that reappears with a provider createdAt reopens its closed row', () => {
    const created = new Date('2026-02-15T12:00:00Z');
    syncLedger(db, owner, [res({ createdAt: created })], T0);
    syncLedger(db, owner, [], T1);
    expect(() => syncLedger(db, owner, [res({ createdAt: created })], T2)).not.toThrow();
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].destroyedAt).toBeNull();
    expect(rows[0].segments[rows[0].segments.length - 1].startsAt.getTime()).toBe(T2.getTime());
  });

  it('a later sync after reopen succeeds', () => {
    syncLedger(db, owner, [res()], T0);
    syncLedger(db, owner, [], T1);
    syncLedger(db, owner, [res()], T2);
    const r = syncLedger(db, owner, [res()], new Date('2026-03-25T00:00:00Z'));
    expect(r).toEqual({ created: 0, closed: 0, resized: 0 });
    expect(listRows(db)[0].segments).toHaveLength(2);
  });

  it('a server and a volume with the same remote id are separate rows', () => {
    const vol = res({ resourceType: 'volume', terraformAddress: 'hcloud_volume.v', priceKey: 'hetzner:volume:gb:fsn1', quantity: 10, createdAt: new Date('2026-02-01T00:00:00Z') });
    syncLedger(db, owner, [res(), vol], T0);
    expect(syncLedger(db, owner, [res(), vol], T1)).toEqual({ created: 0, closed: 0, resized: 0 });
    expect(syncLedger(db, owner, [res()], T2)).toEqual({ created: 0, closed: 1, resized: 0 });
    expect(listRows(db).filter((r) => r.destroyedAt === null).map((r) => r.resourceType)).toEqual(['instance']);
  });

  it('throws on duplicate resource type and remote id, naming the address', () => {
    expect(() => syncLedger(db, owner, [res(), res({ terraformAddress: 'hcloud_server.other' })], T0)).toThrow(/hcloud_server\.other/);
    expect(listRows(db)).toHaveLength(0);
  });

  it('a server and a volume with the same remote id and createdAt both insert', () => {
    const r = syncLedger(db, owner, [res({ remoteId: '300' }), res({ remoteId: '300', resourceType: 'volume', terraformAddress: 'hcloud_volume.v' })], T0);
    expect(r.created).toBe(2);
  });

  it('rolls back everything when a step fails', () => {
    syncLedger(db, owner, [res()], T0);
    // Second resource has a quantity SQLite rejects as NOT NULL, failing after the first insert.
    expect(() =>
      syncLedger(db, owner, [res({ remoteId: '300' }), res({ remoteId: '301', quantity: null as unknown as number })], T1)
    ).toThrow();
    const rows = listRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].destroyedAt).toBeNull();
  });
});
