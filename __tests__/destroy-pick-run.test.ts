import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runPickDestroy, type DestroyIo, type DestroyDetails, type PickDestroyOptions } from '../src/commands/destroy-pick';
import type { InstanceClient, InstanceDetails, InstanceSummary } from '../src/providers/instances';
import type { AddressRecord } from '../src/providers/cloudflare-records';
import type { MigrationRecord } from '../src/db/migration-records';
import { MigrationRunLog } from '../src/utils/migration-log';
import { RunEvents } from '../src/utils/run-events';
import * as json from '../src/utils/json-output';
import * as ledger from '../src/cost/ledger-hooks';

const details = (over: Partial<InstanceDetails> = {}): InstanceDetails => ({
  provider: 'vultr',
  id: 'v1',
  label: 'builder-2',
  region: 'ewr',
  plan: 'vc2-1c-1gb',
  createdAt: '2024-01-01T00:00:00Z',
  addresses: ['192.0.2.10'],
  volumes: [{ id: 'vol-1', name: 'data', bytes: 10 * 1024 ** 3 }],
  reservedIps: [],
  backups: false,
  ...over,
});
const summary = (d: InstanceDetails, over: Partial<InstanceSummary> = {}): InstanceSummary => ({
  provider: d.provider,
  id: d.id,
  label: d.label,
  region: d.region,
  plan: d.plan,
  createdAt: d.createdAt,
  addresses: d.addresses,
  state: 'running',
  providerState: 'running',
  ...over,
});
const dnsRecord: AddressRecord = { zoneId: 'z1', zoneName: 'example.com', id: 'r1', type: 'A', name: 'www.example.com', content: '192.0.2.10', proxied: false };

interface FakeIo extends DestroyIo {
  calls: string[];
  store: MigrationRecord[];
}

function fakeIo(over: Partial<DestroyIo> & { instances?: InstanceDetails[]; summaries?: InstanceSummary[]; existing?: MigrationRecord[] } = {}): FakeIo {
  const instances = over.instances ?? [details()];
  const calls: string[] = [];
  const store: MigrationRecord[] = [...(over.existing ?? [])];
  const client: InstanceClient = {
    findByAddress: async () => [],
    listInstances: async () => (calls.push('listInstances'), over.summaries ?? instances.map((i) => summary(i))),
    instanceDetails: async (id) => (calls.push(`instanceDetails ${id}`), instances.find((i) => i.id === id) ?? null),
    powerOn: async () => undefined,
    powerOff: async () => undefined,
    deleteInstance: async (id) => void calls.push(`deleteInstance ${id}`),
    deleteVolume: async (id) => void calls.push(`deleteVolume ${id}`),
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'destroy-run-'));
  const log = MigrationRunLog.create(dir, 'test', []);
  const { instances: _i, summaries: _s, existing: _e, ...rest } = over;
  return {
    calls,
    store,
    project: 'proj',
    client,
    terraformMentions: async () => [],
    archived: async () => new Map(),
    records: async () => [...store].reverse(),
    findDnsRecords: async () => [dnsRecord],
    typed: async () => 'builder-2',
    create: async (key, d) => {
      const r: MigrationRecord = { id: `rec${store.length + 1}`, ...key, kind: 'destroy', status: 'running', completedPhases: [], configSha256: '', snapshotIds: [], details: d as unknown as Record<string, unknown> };
      store.push(r);
      return r;
    },
    save: async () => undefined,
    snapshot: async (r) => {
      calls.push('snapshot');
      r.snapshotIds = ['snap-1'];
    },
    deleteDnsRecord: async (r) => (calls.push(`dns ${r.name}`), 'deleted'),
    deleteSnapshot: async (_p, id) => void calls.push(`deleteSnapshot ${id}`),
    forgetHost: async (a) => void calls.push(`forget ${a}`),
    installSignals: () => () => undefined,
    log,
    events: new RunEvents(log, 'destroy', { stdout: false }),
    today: () => '2026-12-07',
    ...rest,
  };
}

const opts = (over: Partial<PickDestroyOptions> = {}): PickDestroyOptions => ({ provider: 'vultr', instance: 'builder-2', ...over });

function failedRecord(over: Partial<MigrationRecord> = {}, d: Partial<DestroyDetails> = {}): MigrationRecord {
  const det: DestroyDetails = {
    origin: 'pick',
    phases: ['snapshot', 'destroy'],
    instance: details(),
    snapshotName: 'boundary-destroy-builder-2-2026-12-06',
    dnsRecords: [],
    deleteVolumes: ['vol-1'],
    deleted: [],
    archivedAs: null,
    ...d,
  };
  return {
    id: 'old',
    project: 'proj',
    environment: 'builder-2',
    provider: 'vultr',
    kind: 'destroy',
    status: 'failed',
    completedPhases: ['snapshot'],
    configSha256: '',
    snapshotIds: ['snap-0'],
    details: det as unknown as Record<string, unknown>,
    ...over,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('runPickDestroy', () => {
  it('snapshots, then deletes records, instance and volumes in that order', async () => {
    const io = fakeIo();
    const r = await runPickDestroy(opts({ destroyVolumes: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.calls.filter((c) => !c.startsWith('list') && !c.startsWith('instanceDetails'))).toEqual([
      'snapshot',
      'dns www.example.com',
      'deleteInstance v1',
      'deleteVolume vol-1',
      'forget 192.0.2.10',
    ]);
    expect(io.store[0]).toMatchObject({ kind: 'destroy', status: 'completed', environment: 'builder-2', provider: 'vultr', snapshotIds: ['snap-1'] });
  });

  it('deletes nothing when the snapshot fails', async () => {
    const io = fakeIo({ snapshot: async () => { throw new Error('quota exceeded'); } });
    const r = await runPickDestroy(opts(), io);
    expect(r).toMatchObject({ status: 'failed', phase: 'snapshot', resumable: true });
    expect(io.calls.some((c) => c.startsWith('delete') || c.startsWith('dns'))).toBe(false);
    expect(io.store[0]!.status).toBe('failed');
  });

  it('takes no snapshot with --skip-snapshot', async () => {
    const io = fakeIo();
    const r = await runPickDestroy(opts({ skipSnapshot: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.calls).not.toContain('snapshot');
    expect(io.calls).toContain('deleteInstance v1');
  });

  it("refuses a --confirm that isn't the label, including the instance ID", async () => {
    for (const confirm of ['builder', 'v1']) {
      const io = fakeIo({ typed: undefined });
      const r = await runPickDestroy(opts({ confirm }), io);
      expect(r).toMatchObject({ status: 'refused', exitCode: 3 });
      expect(r.message).toContain(`--confirm ${confirm} does not match builder-2`);
      expect(io.store).toHaveLength(0);
    }
  });

  it('accepts the label typed at the prompt with spaces around it', async () => {
    const io = fakeIo({ typed: async () => '  builder-2 ' });
    expect((await runPickDestroy(opts(), io)).exitCode).toBe(0);
  });

  it('refuses without a terminal and without --confirm', async () => {
    const io = fakeIo({ typed: undefined });
    const r = await runPickDestroy(opts(), io);
    expect(r.status).toBe('refused');
    expect(r.message).toContain('Pass --confirm builder-2');
    expect(io.store).toHaveLength(0);
  });

  it('refuses an instance in Terraform state with the destroy <env> <provider> command', async () => {
    const io = fakeIo({ terraformMentions: async () => ['prod/vultr'] });
    const r = await runPickDestroy(opts(), io);
    expect(r.status).toBe('refused');
    expect(r.message).toContain('use boundary-cli destroy prod vultr');
  });

  it('refuses a new run of an instance with a failed destroy run and prints the resume command', async () => {
    const io = fakeIo({ existing: [failedRecord()] });
    const r = await runPickDestroy(opts(), io);
    expect(r.status).toBe('refused');
    expect(r.message).toContain('boundary-cli destroy vultr --resume --instance builder-2');
    expect(r.message).toContain('boundary-cli destroy vultr --cleanup --instance builder-2');
    expect(io.calls).not.toContain('snapshot');
  });

  it('refuses without credentials, naming the env file', async () => {
    const r = await runPickDestroy(opts(), fakeIo({ client: null }));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('.env.vultr');
  });

  it('refuses without a terminal and without --instance', async () => {
    const r = await runPickDestroy(opts({ instance: undefined }), fakeIo());
    expect(r.message).toBe('Pass --instance <label or id> to pick without a terminal.');
  });

  it('picks from the list with a terminal', async () => {
    const io = fakeIo({ choose: async (rows) => rows[0]!.instance });
    expect((await runPickDestroy(opts({ instance: undefined }), io)).exitCode).toBe(0);
    expect(io.calls).toContain('deleteInstance v1');
  });

  it('--dry-run prints the plan and creates no record', async () => {
    const io = fakeIo();
    const r = await runPickDestroy(opts({ dryRun: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.store).toHaveLength(0);
    expect(io.calls.some((c) => c.startsWith('delete') || c === 'snapshot')).toBe(false);
  });

  it('--dry-run --json emits the plan document', async () => {
    const emitted: unknown[] = [];
    vi.spyOn(json, 'emitJson').mockImplementation((v) => void emitted.push(v));
    const r = await runPickDestroy(opts({ dryRun: true, json: true }), fakeIo());
    expect(r.exitCode).toBe(0);
    expect(emitted[0]).toMatchObject({ command: 'destroy', environment: 'builder-2', snapshot: 'boundary-destroy-builder-2-2026-12-07' });
  });

  it('--dry-run --json emits a refused plan when it refuses', async () => {
    const emitted: any[] = [];
    vi.spyOn(json, 'emitJson').mockImplementation((v) => void emitted.push(v));
    const r = await runPickDestroy(opts({ dryRun: true, json: true, instance: 'nope' }), fakeIo());
    expect(r.status).toBe('refused');
    expect(emitted[0]).toMatchObject({ schemaVersion: 1, command: 'destroy', project: 'proj', provider: 'vultr', refusals: [r.message] });
  });

  it('--dry-run --json without --instance emits the instance list', async () => {
    const emitted: any[] = [];
    vi.spyOn(json, 'emitJson').mockImplementation((v) => void emitted.push(v));
    await runPickDestroy(opts({ instance: undefined, dryRun: true, json: true }), fakeIo());
    expect(emitted[0].instances[0]).toMatchObject({ id: 'v1', label: 'builder-2', disabled: null });
  });

  it('warns and goes on when the Cloudflare lookup fails', async () => {
    const io = fakeIo({ findDnsRecords: async () => { throw new Error('HTTP 403'); } });
    const r = await runPickDestroy(opts({ dryRun: true }), io);
    expect(r.exitCode).toBe(0);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain("Couldn't list Cloudflare records (HTTP 403)");
  });

  it('looks up no DNS for an instance with no address', async () => {
    let looked = false;
    const d = details({ addresses: [] });
    const io = fakeIo({ instances: [d], findDnsRecords: async () => ((looked = true), []) });
    expect((await runPickDestroy(opts(), io)).exitCode).toBe(0);
    expect(looked).toBe(false);
    expect(io.calls).not.toContain('forget 192.0.2.10');
  });

  it("--resume continues after the instance delete and skips what's done", async () => {
    const rec = failedRecord({ completedPhases: ['snapshot'] }, { deleted: ['instance:v1'] });
    const io = fakeIo({ existing: [rec] });
    const r = await runPickDestroy(opts({ resume: true, instance: undefined }), io);
    expect(r.exitCode).toBe(0);
    expect(io.calls).toEqual(['deleteVolume vol-1', 'forget 192.0.2.10']);
    expect(rec.status).toBe('completed');
  });

  it('--resume with two active runs asks for --instance, and --instance picks one', async () => {
    const a = failedRecord();
    const b = failedRecord({ id: 'other', environment: 'web' }, { instance: details({ id: 'v2', label: 'web' }), deleteVolumes: [] });
    const r = await runPickDestroy(opts({ resume: true, instance: undefined }), fakeIo({ existing: [a, b] }));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('--instance');
    const io = fakeIo({ existing: [a, b] });
    expect((await runPickDestroy(opts({ resume: true, instance: 'web' }), io)).exitCode).toBe(0);
    expect(io.calls).toContain('deleteInstance v2');
    expect(io.calls).not.toContain('deleteInstance v1');
  });

  it('--resume with nothing to resume refuses', async () => {
    const r = await runPickDestroy(opts({ resume: true }), fakeIo({ existing: [failedRecord({ status: 'completed' })] }));
    expect(r.status).toBe('refused');
    expect(r.message).toMatch(/No .*destroy run/);
  });

  it('--cleanup deletes kept snapshots of finished runs after the provider name is typed', async () => {
    const done = failedRecord({ status: 'completed', snapshotIds: ['snap-a', 'snap-b'] });
    let asked = '';
    const io = fakeIo({
      existing: [done],
      typed: async (m) => ((asked = m), 'vultr'),
      deleteSnapshot: async (_p, id) => {
        if (id === 'snap-b') throw new Error('in use');
      },
    });
    const r = await runPickDestroy(opts({ cleanup: true, instance: undefined }), io);
    expect(r.exitCode).toBe(0);
    expect(asked).toContain('Type vultr');
    expect(done.snapshotIds).toEqual(['snap-b']);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('snap-b');
  });

  it('--cleanup --instance confirms with the label and touches only that instance', async () => {
    const mine = failedRecord({ status: 'completed', snapshotIds: ['snap-a'] });
    const other = failedRecord({ id: 'o', status: 'completed', snapshotIds: ['snap-o'] }, { instance: details({ id: 'v2', label: 'web' }) });
    const io = fakeIo({ existing: [mine, other], typed: undefined });
    const r = await runPickDestroy(opts({ cleanup: true, instance: 'builder-2', confirm: 'builder-2' }), io);
    expect(r.exitCode).toBe(0);
    expect(io.calls).toEqual(['deleteSnapshot snap-a']);
    expect(other.snapshotIds).toEqual(['snap-o']);
  });

  it('--cleanup records each deleted snapshot as deleted in the cost ledger and closes the run', async () => {
    const seen: string[] = [];
    vi.spyOn(ledger, 'recordSnapshot').mockImplementation(async (owner, snap, event) => void seen.push(`${owner.environment}/${owner.provider} ${snap.remoteId} ${event}`));
    const done = failedRecord({ status: 'completed', snapshotIds: ['snap-a'] });
    const io = fakeIo({ existing: [done], typed: async () => 'vultr' });
    expect((await runPickDestroy(opts({ cleanup: true, instance: undefined }), io)).exitCode).toBe(0);
    expect(seen).toEqual(['builder-2/vultr snap-a deleted']);
    expect(done.status).toBe('cleaned_up');
  });

  it('--cleanup abandons a stopped run that deleted nothing, deleting its snapshot, so the instance can be kept', async () => {
    vi.spyOn(ledger, 'recordSnapshot').mockImplementation(async () => undefined);
    const stopped = failedRecord({ completedPhases: [], snapshotIds: ['snap-p'] }, { deleted: [] });
    const io = fakeIo({ existing: [stopped], typed: async () => 'vultr' });
    expect((await runPickDestroy(opts({ cleanup: true, instance: undefined }), io)).exitCode).toBe(0);
    expect(io.calls).toEqual(['deleteSnapshot snap-p']);
    expect(stopped.status).toBe('rolled_back');
    expect(stopped.snapshotIds).toEqual([]);
    const again = fakeIo({ existing: [stopped] });
    expect((await runPickDestroy(opts({ dryRun: true }), again)).exitCode).toBe(0);
  });

  it('--cleanup leaves a stopped run that already deleted something for --resume', async () => {
    const started = failedRecord({ completedPhases: ['snapshot'] }, { deleted: ['instance:v1'] });
    const io = fakeIo({ existing: [started], typed: async () => 'vultr' });
    await runPickDestroy(opts({ cleanup: true, instance: undefined }), io);
    expect(io.calls).toEqual([]);
    expect(started.status).toBe('failed');
  });
});
