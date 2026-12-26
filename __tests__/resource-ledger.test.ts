import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openWorkspaceDatabase, type WorkspaceDb } from '../src/db/workspace-db';
import {
  insertResource,
  listOpenRows,
  listRows,
  closeResource,
  changeSegment,
  markBackfilled,
  hasBackfilled,
  type LedgerRow,
} from '../src/db/resource-ledger';

const T0 = new Date('2026-01-01T00:00:00Z');
const T1 = new Date('2026-02-01T00:00:00Z');

function row(over: Partial<Omit<LedgerRow, 'id'>> = {}): Omit<LedgerRow, 'id'> {
  return {
    project: 'p',
    environment: 'prod',
    provider: 'hetzner',
    account: 'abc123',
    resourceType: 'instance',
    remoteId: '100',
    terraformAddress: 'hcloud_server.server',
    name: 'p-prod',
    region: 'fsn1',
    createdAt: T0,
    destroyedAt: null,
    source: 'observed',
    ...over,
  };
}
const seg = { startsAt: T0, priceKey: 'hetzner:server:cx22:fsn1', quantity: 1 };

describe('resource ledger', () => {
  let handle: ReturnType<typeof openWorkspaceDatabase>;
  let db: WorkspaceDb;
  beforeEach(() => {
    handle = openWorkspaceDatabase(':memory:');
    db = handle.db;
  });
  afterEach(() => handle.close());

  it('migrations create the ledger tables', () => {
    const names = (db.$client
      .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all() as { name: string }[]).map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['resource_ledger', 'resource_ledger_segments', 'cost_backfills'])
    );
  });

  it('insert then listOpenRows returns the row with one open segment', () => {
    const id = insertResource(db, row(), seg);
    const open = listOpenRows(db, 'p', 'prod', 'hetzner', { terraformOnly: false });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id, remoteId: '100', destroyedAt: null, createdAt: T0 });
    const all = listRows(db);
    expect(all[0].segments).toEqual([
      expect.objectContaining({ ledgerId: id, startsAt: T0, endsAt: null, quantity: 1, priceKey: seg.priceKey }),
    ]);
  });

  it('round-trips null account, name, region and price key', () => {
    insertResource(db, row({ account: null, name: null, region: null }), { startsAt: T0, priceKey: null, quantity: 0 });
    const [r] = listRows(db);
    expect(r).toMatchObject({ account: null, name: null, region: null });
    expect(r.segments[0].priceKey).toBeNull();
  });

  it('terraformOnly excludes rows with null terraform_address', () => {
    insertResource(db, row(), seg);
    insertResource(db, row({ remoteId: 's1', resourceType: 'snapshot', terraformAddress: null }), seg);
    expect(listOpenRows(db, 'p', 'prod', 'hetzner', { terraformOnly: false })).toHaveLength(2);
    const tf = listOpenRows(db, 'p', 'prod', 'hetzner', { terraformOnly: true });
    expect(tf.map((r) => r.remoteId)).toEqual(['100']);
  });

  it('closeResource sets destroyed_at and ends the segment', () => {
    const id = insertResource(db, row(), seg);
    closeResource(db, id, T1);
    expect(listOpenRows(db, 'p', 'prod', 'hetzner', { terraformOnly: false })).toHaveLength(0);
    const [r] = listRows(db, { project: 'p', environment: 'prod' });
    expect(r.destroyedAt).toEqual(T1);
    expect(r.segments[0].endsAt).toEqual(T1);
  });

  it('changeSegment leaves two segments, the first ended at the change time', () => {
    const id = insertResource(db, row(), seg);
    changeSegment(db, id, T1, 'hetzner:server:cx32:fsn1', 1);
    const [r] = listRows(db);
    expect(r.segments).toHaveLength(2);
    const [a, b] = [...r.segments].sort((x, y) => x.startsAt.getTime() - y.startsAt.getTime());
    expect(a.endsAt).toEqual(T1);
    expect(b).toMatchObject({ startsAt: T1, endsAt: null, priceKey: 'hetzner:server:cx32:fsn1' });
  });

  it('backfill marker round-trips', () => {
    expect(hasBackfilled(db, 'p', 'prod')).toBe(false);
    markBackfilled(db, 'p', 'prod');
    markBackfilled(db, 'p', 'prod');
    expect(hasBackfilled(db, 'p', 'prod')).toBe(true);
    expect(hasBackfilled(db, 'p', 'staging')).toBe(false);
  });
});
