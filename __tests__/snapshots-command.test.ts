import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runSnapshots, findSnapshot, confirmationText, snapshotRows, type SnapshotsIo, type SnapshotsOptions } from '../src/commands/snapshots';
import type { SnapshotClient, SnapshotSummary } from '../src/providers/snapshots';
import type { MigrationRecord } from '../src/db/migration-records';
import * as json from '../src/utils/json-output';

const snap = (over: Partial<SnapshotSummary> = {}): SnapshotSummary => ({
  id: 's1',
  name: 'old-web',
  createdAt: '2026-01-01T00:00:00Z',
  sizeGb: 4,
  region: null,
  status: 'complete',
  source: null,
  ...over,
});

const record = (over: Partial<MigrationRecord> = {}): MigrationRecord => ({
  id: 'rec1',
  project: 'proj',
  environment: 'builder-2',
  provider: 'vultr',
  kind: 'destroy',
  status: 'completed',
  completedPhases: [],
  configSha256: '',
  snapshotIds: ['s1'],
  details: {},
  ...over,
});

interface FakeIo extends SnapshotsIo {
  calls: string[];
  saved: MigrationRecord[];
}

function fakeIo(snapshots: SnapshotSummary[], records: MigrationRecord[] = [], over: Partial<SnapshotsIo> = {}): FakeIo {
  const calls: string[] = [];
  const saved: MigrationRecord[] = [];
  const client: SnapshotClient = {
    create: async () => 'x',
    isAvailable: async () => true,
    delete: async (id) => void calls.push(`delete ${id}`),
    list: async () => snapshots,
  };
  return {
    calls,
    saved,
    project: 'proj',
    client,
    records: async () => records,
    save: async (r) => void saved.push(structuredClone(r)),
    closeInLedger: async (_r, id) => void calls.push(`ledger ${id}`),
    typed: async () => 'old-web',
    ...over,
  };
}

const opts = (over: Partial<SnapshotsOptions> = {}): SnapshotsOptions => ({ provider: 'vultr', ...over });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('runSnapshots', () => {
  it('lists without deleting anything', async () => {
    const io = fakeIo([snap()]);
    expect(await runSnapshots(opts(), io)).toBe(0);
    expect(io.calls).toEqual([]);
  });

  it('prints the list as JSON with the run that kept each snapshot', async () => {
    const emit = vi.spyOn(json, 'emitJson').mockImplementation(() => undefined);
    const io = fakeIo([snap(), snap({ id: 's2', name: 'other' })], [record({ status: 'failed' })]);
    expect(await runSnapshots(opts({ json: true }), io)).toBe(0);
    const doc = emit.mock.calls[0]![0] as { snapshots: Array<{ id: string; keptBy: unknown; refusal: string | null }> };
    expect(doc.snapshots[0]!.keptBy).toEqual({ id: 'rec1', kind: 'destroy', environment: 'builder-2', status: 'failed' });
    expect(doc.snapshots[0]!.refusal).toContain('boundary-cli destroy vultr --resume');
    expect(doc.snapshots[1]).toMatchObject({ id: 's2', keptBy: null, refusal: null });
    emit.mockRestore();
  });

  it('deletes a snapshot no run kept after the typed name, and closes it in the ledger', async () => {
    const io = fakeIo([snap()]);
    expect(await runSnapshots(opts({ delete: 'old-web' }), io)).toBe(0);
    expect(io.calls).toEqual(['delete s1', 'ledger s1']);
    expect(io.saved).toEqual([]);
  });

  it('picks from the list when --delete names nothing', async () => {
    const io = fakeIo([snap(), snap({ id: 's2', name: 'other' })], [], { choose: async (rows) => rows[1]!.snapshot, typed: async () => 'other' });
    expect(await runSnapshots(opts({ delete: true }), io)).toBe(0);
    expect(io.calls).toEqual(['delete s2', 'ledger s2']);
  });

  it('cancels when the typed text does not match', async () => {
    const io = fakeIo([snap()], [], { typed: async () => 'nope' });
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(3);
    expect(io.calls).toEqual([]);
  });

  it('takes --confirm without a terminal and refuses a wrong one', async () => {
    const noTty = { typed: undefined, choose: undefined };
    expect(await runSnapshots(opts({ delete: 's1' }), fakeIo([snap()], [], noTty))).toBe(3);
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'wrong' }), fakeIo([snap()], [], noTty))).toBe(3);
    const io = fakeIo([snap()], [], noTty);
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'old-web' }), io)).toBe(0);
    expect(io.calls).toContain('delete s1');
  });

  it('refuses a snapshot an unfinished run still holds', async () => {
    const io = fakeIo([snap()], [record({ kind: 'resize', status: 'interrupted' })]);
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(3);
    expect(io.calls).toEqual([]);
  });

  it('takes the snapshot off a finished destroy run and marks it cleaned up', async () => {
    const io = fakeIo([snap()], [record()]);
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(0);
    expect(io.saved).toEqual([expect.objectContaining({ snapshotIds: [], status: 'cleaned_up' })]);
  });

  it('leaves a finished migrate run completed, so its --cleanup still deletes the originals', async () => {
    const io = fakeIo([snap()], [record({ kind: 'resize', snapshotIds: ['s1', 's9'] })]);
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(0);
    expect(io.saved).toEqual([expect.objectContaining({ snapshotIds: ['s9'], status: 'completed' })]);
  });

  it('keeps the record unchanged when the provider delete fails', async () => {
    const io = fakeIo([snap()], [record()]);
    io.client = { ...io.client!, delete: async () => Promise.reject(new Error('HTTP 500')) };
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(1);
    expect(io.saved).toEqual([]);
  });

  it('refuses without credentials', async () => {
    expect(await runSnapshots(opts(), fakeIo([], [], { client: null }))).toBe(3);
  });
});

describe('runSnapshots --delete --json', () => {
  afterEach(() => void vi.restoreAllMocks());
  const noTty = { typed: undefined, choose: undefined };
  const emitted = () => {
    const emit = vi.spyOn(json, 'emitJson').mockImplementation(() => undefined);
    return () => emit.mock.calls.map((c) => c[0] as Record<string, unknown>);
  };

  it('prints the delete result as JSON', async () => {
    const docs = emitted();
    const io = fakeIo([snap()], [record()], noTty);
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'old-web', json: true }), io)).toBe(0);
    expect(docs()).toHaveLength(1);
    const doc = docs()[0]!;
    expect(doc).toEqual({
      schemaVersion: 1,
      command: 'snapshots',
      action: 'delete',
      project: 'proj',
      provider: 'vultr',
      snapshot: snap(),
      deleted: true,
      keptBy: { id: 'rec1', kind: 'destroy', environment: 'builder-2', statusBefore: 'completed', statusAfter: 'cleaned_up', snapshotIdsLeft: 0 },
      refusal: null,
      error: null,
      warnings: [],
    });
    await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-delete.json');
  });

  it('prints a refusal as a delete result', async () => {
    const docs = emitted();
    const io = fakeIo([snap()], [], noTty);
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'wrong', json: true }), io)).toBe(3);
    expect(docs()).toHaveLength(1);
    expect(docs()[0]).toMatchObject({ deleted: false, snapshot: snap(), keptBy: null, error: null });
    expect(docs()[0]!['refusal']).toContain('does not match');
    expect(io.calls).toEqual([]);
  });

  it('prints a refusal before a snapshot was found with a null snapshot', async () => {
    const docs = emitted();
    expect(await runSnapshots(opts({ delete: 'nope', confirm: 'nope', json: true }), fakeIo([snap()], [], noTty))).toBe(3);
    expect(docs()[0]).toMatchObject({ snapshot: null, deleted: false });
    expect(docs()[0]!['refusal']).toContain('No snapshot nope');
  });

  it('prints a provider failure as a delete result', async () => {
    const docs = emitted();
    const io = fakeIo([snap()], [record()], noTty);
    io.client = { ...io.client!, delete: async () => Promise.reject(new Error('boom')) };
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'old-web', json: true }), io)).toBe(1);
    expect(docs()[0]).toMatchObject({ deleted: false, error: 'boom', refusal: null });
    expect(docs()[0]!['keptBy']).toMatchObject({ statusBefore: 'completed', statusAfter: 'completed', snapshotIdsLeft: 1 });
    expect(io.saved).toEqual([]);
  });

  it('saves the record and exits 0 when the ledger update fails', async () => {
    const docs = emitted();
    const io = fakeIo([snap()], [record()], { ...noTty, closeInLedger: async () => Promise.reject(new Error('ledger down')) });
    expect(await runSnapshots(opts({ delete: 's1', confirm: 'old-web', json: true }), io)).toBe(0);
    expect(io.saved).toEqual([expect.objectContaining({ snapshotIds: [], status: 'cleaned_up' })]);
    expect(docs()[0]).toMatchObject({ deleted: true, error: null });
    expect((docs()[0]!['warnings'] as string[]).join(' ')).toContain('ledger down');
  });

  it('without --json, a ledger failure after the delete still saves the record and exits 0', async () => {
    const io = fakeIo([snap()], [record()], { closeInLedger: async () => Promise.reject(new Error('ledger down')) });
    expect(await runSnapshots(opts({ delete: 's1' }), io)).toBe(0);
    expect(io.saved).toHaveLength(1);
  });
});

describe('snapshot helpers', () => {
  it('finds by ID, then by a unique name', () => {
    const all = [snap(), snap({ id: 's2', name: 'dup' }), snap({ id: 's3', name: 'dup' })];
    expect(findSnapshot(all, 's3', 'Vultr').id).toBe('s3');
    expect(findSnapshot(all, 'old-web', 'Vultr').id).toBe('s1');
    expect(() => findSnapshot(all, 'dup', 'Vultr')).toThrow(/pass the ID/);
    expect(() => findSnapshot(all, 'missing', 'Vultr')).toThrow(/No snapshot missing/);
  });

  it('asks for the ID when the name is empty or shared', () => {
    const all = [snap(), snap({ id: 's2', name: 'dup' }), snap({ id: 's3', name: 'dup' }), snap({ id: 's4', name: '' })];
    expect(confirmationText(all[0]!, all)).toBe('old-web');
    expect(confirmationText(all[1]!, all)).toBe('s2');
    expect(confirmationText(all[3]!, all)).toBe('s4');
  });

  it('matches a DigitalOcean snapshot still pending in a run by its name', () => {
    const rows = snapshotRows([snap({ id: '555', name: 'boundary-destroy-x' })], [record({ provider: 'digitalocean', snapshotIds: ['action:1:2:boundary-destroy-x'] })]);
    expect(rows[0]!.keptBy?.id).toBe('rec1');
  });
});
