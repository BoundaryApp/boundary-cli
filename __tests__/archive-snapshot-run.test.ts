import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Writable } from 'stream';
import { emitJson, enterJsonMode, resetJsonModeForTests } from '../src/utils/json-output';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  runSnapshotArchive,
  snapshotRows,
  deletePromptText,
  userData,
  type SnapshotPickIo,
  type SnapshotPickOptions,
} from '../src/commands/archive-snapshot';
import { scopeChoices, type HostArchiveDetails, type HostArchiveOptions } from '../src/commands/archive-host';
import type { SnapshotSourceClient, SnapshotSummary, Leftover } from '../src/providers/snapshot-source';
import { COMPLETED, EXIT, type RunOutcome } from '../src/utils/phase-runner';
import { writeRunFile } from '../src/utils/snapshot-runs';
import type { MigrationRecord } from '../src/db/migration-records';

const GB = 1024 ** 3;

vi.mock('../src/cost/ledger-hooks', () => ({ recordSnapshot: vi.fn(async () => undefined) }));
import { recordSnapshot } from '../src/cost/ledger-hooks';

const snap = (over: Partial<SnapshotSummary> = {}): SnapshotSummary => ({
  provider: 'digitalocean',
  id: '111',
  name: 'old-app-2019',
  regions: ['nyc3'],
  bytes: 10 * GB,
  minDiskGb: 25,
  arch: null,
  available: true,
  providerState: 'available',
  createdAt: '2019-09-01T00:00:00Z',
  ...over,
});

interface FakeClient extends SnapshotSourceClient {
  calls: string[];
  leftovers: Leftover[];
}

function fakeClient(snapshots: SnapshotSummary[], over: Partial<SnapshotSourceClient> = {}): FakeClient {
  const calls: string[] = [];
  const c: FakeClient = {
    provider: 'digitalocean',
    blocksOutbound: true,
    calls,
    leftovers: [],
    listSnapshots: async () => snapshots,
    cheapestPlan: async (_s, region) => ({ slug: 's-1vcpu-1gb', region, diskGb: 25, hourly: 0.009, monthly: 6 }),
    createSshKey: async (name) => (calls.push(`createSshKey ${name}`), 'key1'),
    createFirewall: async (name) => (calls.push(`createFirewall ${name}`), 'fw1'),
    createServer: async (p) => {
      calls.push(`createServer ${p.name} ${p.plan.region}`);
      return { id: 'srv1', addresses: ['192.0.2.5'] };
    },
    serverAddress: async () => '192.0.2.5',
    deleteServer: async (id) => void calls.push(`deleteServer ${id}`),
    deleteFirewall: async (id) => void calls.push(`deleteFirewall ${id}`),
    deleteSshKey: async (id) => void calls.push(`deleteSshKey ${id}`),
    deleteSnapshot: async (id) => void calls.push(`deleteSnapshot ${id}`),
    listLeftovers: async () => c.leftovers,
    ...over,
  };
  return c;
}

const details = (over: Partial<HostArchiveDetails> = {}): HostArchiveDetails =>
  ({
    archiveId: '2026-12-09-abcd1234',
    storePath: '/store',
    entries: [{ source: '/var/www', bytes: 3 * GB }],
    notArchived: [{ source: '/home/old', bytes: 2 * GB, reason: 'not proposed' }],
    ...over,
  }) as unknown as HostArchiveDetails;

interface FakeIo extends SnapshotPickIo {
  hostRuns: HostArchiveOptions[];
  asked: string[];
  signalsAtHost: number;
}

function fakeIo(client: FakeClient | null, over: Partial<SnapshotPickIo> & { hostOutcome?: RunOutcome } = {}): FakeIo {
  const hostRuns: HostArchiveOptions[] = [];
  const { hostOutcome, ...rest } = over;
  const io: FakeIo = {
    client,
    hostRuns,
    asked: [],
    signalsAtHost: 0,
    monthlyRate: async () => 0.06,
    keptSnapshots: async () => new Map(),
    archivedSnapshots: async () => new Map(),
    environmentArchived: async () => null,
    publicKey: async () => 'ssh-ed25519 AAAA test',
    runsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'snap-runs-')),
    defaultRegion: () => null,
    waitForSsh: async (address) => void client?.calls.push(`ssh ${address}`),
    outboundOpen: async () => false,
    pause: async () => {},
    runHost: async (o) => {
      hostRuns.push(o);
      client?.calls.push('runHost');
      return hostOutcome ?? COMPLETED;
    },
    latestRecord: async () => ({ details: details() }) as unknown as MigrationRecord,
    ...rest,
  };
  return io;
}

const opts = (over: Partial<SnapshotPickOptions> = {}): SnapshotPickOptions => ({
  provider: 'digitalocean',
  snapshot: 'old-app-2019',
  createInstance: true,
  wholeFilesystem: true,
  confirm: 'old-app-2019',
  ...over,
});

const created = (c: FakeClient) => c.calls.filter((x) => x.startsWith('create'));

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.mocked(recordSnapshot).mockClear();
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')));
});

describe('snapshotRows', () => {
  const rate = (s: SnapshotSummary) => (s.bytes / GB) * 0.06;
  it('sorts by monthly cost, highest first, unknown last, and disables with the design reasons', () => {
    const list = [
      snap({ id: 'a', bytes: 1 * GB }),
      snap({ id: 'b', bytes: 50 * GB }),
      snap({ id: 'c', bytes: 5 * GB, available: false, providerState: 'pending' }),
      snap({ id: 'd', bytes: 20 * GB }),
      snap({ id: 'e', bytes: 30 * GB }),
    ];
    const rows = snapshotRows(list, {
      kept: new Map([['d', 'prod']]),
      archived: new Map([['e', '2026-01-01-x']]),
      rate: (s) => (s.id === 'a' ? null : rate(s)),
    });
    expect(rows.map((r) => r.snapshot.id)).toEqual(['b', 'e', 'd', 'c', 'a']);
    expect(rows.find((r) => r.snapshot.id === 'd')!.disabled).toBe('kept by an archive of prod; use `boundary-cli archive prod --cleanup`');
    expect(rows.find((r) => r.snapshot.id === 'e')!.disabled).toBe('archived as 2026-01-01-x');
    expect(rows.find((r) => r.snapshot.id === 'c')!.disabled).toBe('pending');
    expect(rows.find((r) => r.snapshot.id === 'b')!.disabled).toBeNull();
    expect(rows.find((r) => r.snapshot.id === 'a')!.monthlyCost).toBeNull();
  });
});

describe('scopeChoices', () => {
  it('puts the whole filesystem first and leaves it alone for an empty proposal', () => {
    const entry = { source: '/var/www', bytes: 3 * GB, role: 'data', reason: 'x' } as never;
    expect(scopeChoices(12 * GB, [entry]).map((c) => c.name)).toEqual(['Whole filesystem (12 GB)', 'Only these paths (3.0 GB)']);
    expect(scopeChoices(12 * GB, []).map((c) => c.value)).toEqual(['whole']);
  });
});

describe('choosing', () => {
  it('passes the sorted rows and the total to choose', async () => {
    const c = fakeClient([snap({ id: 'a', bytes: 10 * GB }), snap({ id: 'b', name: 'big', bytes: 100 * GB }), snap({ id: 'k', name: 'kept', bytes: 10 * GB })]);
    let seen: { ids: string[]; total: number | null } | null = null;
    const io = fakeIo(c, {
      keptSnapshots: async () => new Map([['k', 'prod']]),
      choose: async (rows, total) => {
        seen = { ids: rows.map((r) => r.snapshot.id), total };
        return rows[0]!.snapshot;
      },
      confirmCreate: async () => true,
    });
    const r = await runSnapshotArchive(opts({ snapshot: true, confirm: undefined }), io);
    expect(seen!.ids).toEqual(['b', 'a', 'k']);
    expect(seen!.total).toBeCloseTo(120 * 0.06);
    expect(r.exitCode).toBe(0);
    expect(io.hostRuns[0]!.sourceSnapshot).toMatchObject({ id: 'b', name: 'big' });
  });

  it('refuses a disabled pick', async () => {
    const c = fakeClient([snap({ id: 'k' })]);
    const io = fakeIo(c, { keptSnapshots: async () => new Map([['k', 'prod']]) });
    const r = await runSnapshotArchive(opts({ snapshot: 'k' }), io);
    expect(r.status).toBe('refused');
    expect(r.message).toContain('kept by an archive of prod');
    expect(created(c)).toEqual([]);
  });

  it('picks by name, and by ID first', async () => {
    const c = fakeClient([snap({ id: '1', name: 'two' }), snap({ id: '2', name: '1' })]);
    const io = fakeIo(c);
    await runSnapshotArchive(opts({ snapshot: '1', confirm: 'two' }), io);
    expect(io.hostRuns[0]!.sourceSnapshot!.id).toBe('1');
    const io2 = fakeIo(fakeClient([snap({ id: '1', name: 'two' })]));
    await runSnapshotArchive(opts({ snapshot: 'two', confirm: 'two' }), io2);
    expect(io2.hostRuns[0]!.sourceSnapshot!.id).toBe('1');
  });

  it('refuses a name two snapshots share and lists both IDs', async () => {
    const c = fakeClient([snap({ id: '1', name: 'dup' }), snap({ id: '2', name: 'dup' })]);
    const r = await runSnapshotArchive(opts({ snapshot: 'dup' }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('1, 2');
    expect(created(c)).toEqual([]);
  });

  it('prints the list as JSON with --json --dry-run and no value', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    const c = fakeClient([snap({ id: 'a' })]);
    c.leftovers = [{ kind: 'server', id: 'srv-old', name: 'boundary-snapshot-0ldrun00' }];
    const r = await runSnapshotArchive(opts({ snapshot: true, json: true, dryRun: true }), fakeIo(c));
    expect(r.exitCode).toBe(0);
    const doc = JSON.parse(out.join(''));
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'archive', provider: 'digitalocean', refusals: [] });
    expect(doc.snapshots[0]).toEqual({
      id: 'a',
      name: 'old-app-2019',
      regions: ['nyc3'],
      bytes: 10 * GB,
      minDiskGb: 25,
      monthlyCost: expect.closeTo(0.6),
      createdAt: '2019-09-01T00:00:00Z',
      disabled: null,
    });
    expect(doc.earlierRunLeftovers).toEqual([{ kind: 'server', id: 'srv-old', name: 'boundary-snapshot-0ldrun00', billing: true }]);
    expect(created(c)).toEqual([]);
    const fixed = { ...doc, snapshots: doc.snapshots.map((s: Record<string, unknown>) => ({ ...s, monthlyCost: 0.6 })) };
    await expect(`${JSON.stringify(fixed, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-list.json');
  });

  it('a list refusal prints the list shape with refusals', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    enterJsonMode();
    try {
      const r = await runSnapshotArchive(opts({ snapshot: true, json: true, dryRun: true }), fakeIo(null));
      expect(r.exitCode).toBe(3);
    } finally {
      resetJsonModeForTests();
    }
    const doc = JSON.parse(out.join(''));
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'archive', provider: 'digitalocean', snapshots: [], earlierRunLeftovers: [] });
    expect(doc.refusals).toEqual([expect.stringContaining('credentials')]);
  });

  it('a snapshot dry run passes earlier leftovers to the plan', async () => {
    const c = fakeClient([snap()]);
    c.leftovers = [{ kind: 'firewall', id: 'fw-old', name: 'boundary-snapshot-0ldrun00' }];
    const io = fakeIo(c);
    await runSnapshotArchive(opts({ dryRun: true }), io);
    expect(io.hostRuns[0]!.earlierRunLeftovers).toEqual([{ kind: 'firewall', id: 'fw-old', name: 'boundary-snapshot-0ldrun00', billing: false }]);
  });

  it('needs a value without a terminal', async () => {
    const r = await runSnapshotArchive(opts({ snapshot: true }), fakeIo(fakeClient([snap()])));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('--snapshot <name or id>');
  });
});

describe('refusals before any create', () => {
  it('scaleway', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ provider: 'scaleway' }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toBe('Archiving a snapshot works on DigitalOcean, Hetzner and Vultr so far.');
  });

  it('vultr without --allow-outbound', async () => {
    const c = fakeClient([snap({ provider: 'vultr' })], { provider: 'vultr', blocksOutbound: false, createFirewall: async () => null });
    const r = await runSnapshotArchive(opts({ provider: 'vultr' }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('inbound traffic only');
    expect(created(c)).toEqual([]);
  });

  it('vultr with --allow-outbound creates no firewall id', async () => {
    const c = fakeClient([snap({ provider: 'vultr', regions: [] })], { provider: 'vultr', blocksOutbound: false, createFirewall: async () => null });
    const io = fakeIo(c, { defaultRegion: () => 'ewr' });
    const r = await runSnapshotArchive(opts({ provider: 'vultr', allowOutbound: true }), io);
    expect(r.exitCode).toBe(0);
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteServer srv1', 'deleteSshKey key1']);
  });

  it('--delete-snapshot with --accept-proposed and no terminal', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ wholeFilesystem: undefined, deleteSnapshot: true, acceptProposed: true }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toBe("--delete-snapshot needs --whole-filesystem or paths named with --path: a proposal can miss data, and deleting the snapshot can't be undone.");
    expect(created(c)).toEqual([]);
  });

  it('options that conflict with --snapshot', async () => {
    const c = fakeClient([snap()]);
    for (const o of [{ resume: true }, { list: true }, { cleanup: true }, { deleteArchive: 'x' }, { forget: true }, { destroy: true }, { skipSnapshot: true }, { instance: 'x' }]) {
      const r = await runSnapshotArchive(opts(o as never), fakeIo(c));
      expect(r.status).toBe('refused');
      expect(r.message).toMatch(/^--[a-z-]+ doesn't apply with --snapshot\.$/);
    }
    expect(created(c)).toEqual([]);
  });

  it('whole filesystem with --path', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ paths: ['/srv'] }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(created(c)).toEqual([]);
  });

  it('missing credentials and an already archived name', async () => {
    expect((await runSnapshotArchive(opts(), fakeIo(null))).message).toContain('No DigitalOcean credentials');
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts(), fakeIo(c, { environmentArchived: async () => '2026-x' }));
    expect(r.message).toContain('already archived as 2026-x');
    expect(created(c)).toEqual([]);
  });

  it('no create without --create-instance or a terminal', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ createInstance: false }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('--create-instance');
    expect(created(c)).toEqual([]);
  });

  it('no plan fits: names the min disk and creates nothing', async () => {
    const c = fakeClient([snap({ minDiskGb: 4000 })], { cheapestPlan: async () => null });
    const r = await runSnapshotArchive(opts(), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('4000 GB');
    expect(created(c)).toEqual([]);
  });

  it('a region outside the snapshot regions: uses one of the snapshot regions', async () => {
    const c = fakeClient([snap({ regions: ['sfo3', 'ams3'] })]);
    await runSnapshotArchive(opts(), fakeIo(c, { defaultRegion: () => 'nyc1' }));
    expect(c.calls).toContain('createServer boundary-snapshot-' + c.calls.find((x) => x.startsWith('createSshKey'))!.split('-').pop() + ' sfo3');
    const c2 = fakeClient([snap({ regions: ['sfo3', 'ams3'] })]);
    await runSnapshotArchive(opts(), fakeIo(c2, { defaultRegion: () => 'ams3' }));
    expect(c2.calls.find((x) => x.startsWith('createServer'))).toMatch(/ ams3$/);
  });

  it('no region for Hetzner without a default', async () => {
    const c = fakeClient([snap({ provider: 'hetzner', regions: [] })], { provider: 'hetzner' });
    const r = await runSnapshotArchive(opts({ provider: 'hetzner' }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('hetzner_location');
    expect(created(c)).toEqual([]);
  });
});

describe('a run', () => {
  it('creates key, firewall, server, archives with the right options, then deletes server, firewall, key', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c);
    const r = await runSnapshotArchive(opts(), io);
    expect(r.exitCode).toBe(0);
    expect(c.calls.map((x) => x.split(' ')[0])).toEqual([
      'createSshKey', 'createFirewall', 'createServer', 'ssh', 'runHost', 'deleteServer', 'deleteFirewall', 'deleteSshKey',
    ]);
    expect(io.hostRuns[0]).toMatchObject({
      host: 'root@192.0.2.5',
      environment: 'old-app-2019',
      only: 'digitalocean',
      destroy: true,
      skipSnapshot: true,
      wholeFilesystem: true,
      stopServices: true,
      sourceSnapshot: { provider: 'digitalocean', id: '111', name: 'old-app-2019' },
    });
    expect(typeof io.hostRuns[0]!.onInterruptExit).toBe('function');
    expect(fs.readdirSync(io.runsDir)).toEqual([]);
    expect(c.calls.some((x) => x.startsWith('deleteSnapshot'))).toBe(false);
  });

  it('says what it deleted once the run ends', async () => {
    const c = fakeClient([snap()]);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runSnapshotArchive(opts(), fakeIo(c));
    const printed = out.mock.calls.map((x) => String(x[0])).join('\n');
    out.mockRestore();
    expect(printed).toContain('Deleted the temporary server, firewall and SSH key.');
  });

  it('waits for the firewall to block outbound traffic before archiving', async () => {
    const c = fakeClient([snap()]);
    const answers = [true, true, false];
    const io = fakeIo(c, { outboundOpen: async () => (c.calls.push('outbound'), answers.shift()!) });
    const r = await runSnapshotArchive(opts(), io);
    expect(r.exitCode).toBe(0);
    expect(c.calls.filter((x) => x === 'outbound' || x === 'runHost')).toEqual(['outbound', 'outbound', 'outbound', 'runHost']);
  });

  it('archives nothing and deletes everything when outbound traffic stays open', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { outboundOpen: async () => true });
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('failed');
    expect(r.message).toContain("The firewall didn't block outbound traffic from 192.0.2.5 within 5 minutes (outbound traffic was still open). Nothing was archived.");
    expect(io.hostRuns).toEqual([]);
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteServer srv1', 'deleteFirewall fw1', 'deleteSshKey key1']);
  });

  it('keeps checking through SSH errors and names the last one', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { outboundOpen: async () => { throw new Error('connection reset'); } });
    const r = await runSnapshotArchive(opts(), io);
    expect(r.message).toContain('(the check over SSH failed: connection reset)');
    expect(io.hostRuns).toEqual([]);
  });

  it('skips the outbound check with --allow-outbound', async () => {
    const c = fakeClient([snap()]);
    const outboundOpen = vi.fn(async () => true);
    const r = await runSnapshotArchive(opts({ allowOutbound: true }), fakeIo(c, { outboundOpen }));
    expect(r.exitCode).toBe(0);
    expect(outboundOpen).not.toHaveBeenCalled();
  });

  it('asks for the whole filesystem choice on a terminal', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { confirmCreate: async () => true, confirmDelete: async () => false });
    await runSnapshotArchive(opts({ wholeFilesystem: undefined, createInstance: false }), io);
    expect(io.hostRuns[0]!.wholeFilesystem).toBe('ask');
  });

  it('declining the create prompt creates nothing', async () => {
    const c = fakeClient([snap()]);
    const asked: string[] = [];
    const io = fakeIo(c, { confirmCreate: async (t) => (asked.push(t), false) });
    const r = await runSnapshotArchive(opts({ createInstance: false }), io);
    expect(r.status).toBe('refused');
    expect(asked[0]).toBe('Create a temporary s-1vcpu-1gb server in nyc3 from old-app-2019 ($0.009 an hour)? It is deleted when the run ends.');
    expect(created(c)).toEqual([]);
  });

  it('a dry run creates and deletes the same resources and never deletes the snapshot', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { confirmDelete: async () => true });
    const r = await runSnapshotArchive(opts({ dryRun: true, deleteSnapshot: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.hostRuns[0]!.dryRun).toBe(true);
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteServer srv1', 'deleteFirewall fw1', 'deleteSshKey key1']);
  });

  it('an SSH wait failure deletes all three and returns failed with the SSH error and the cloud-init message', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { waitForSsh: async () => { throw new Error('root@192.0.2.5: Permission denied (publickey)'); } });
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('failed');
    expect(r.message).toContain(
      'SSH as root to 192.0.2.5 failed: root@192.0.2.5: Permission denied (publickey). The image may not run cloud-init, or may not allow root login.'
    );
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteServer srv1', 'deleteFirewall fw1', 'deleteSshKey key1']);
    expect(io.hostRuns).toEqual([]);
  });

  it('a thrown error from the host run still cleans up once', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { runHost: async () => { throw new Error('boom'); } });
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('failed');
    expect(r.message).toContain('boom');
    expect(c.calls.filter((x) => x.startsWith('delete'))).toHaveLength(3);
  });

  it('a refused host run cleans up and is not offered a snapshot delete', async () => {
    const c = fakeClient([snap()]);
    const refused: RunOutcome = { status: 'refused', phase: null, message: 'no', resumable: false, appRestarted: false, exitCode: EXIT.refused };
    const io = fakeIo(c, { hostOutcome: refused, confirmDelete: async () => true });
    const r = await runSnapshotArchive(opts({ deleteSnapshot: true }), io);
    expect(r.status).toBe('refused');
    expect(c.calls.filter((x) => x.startsWith('delete')).length).toBe(3);
  });

  it('a firewall delete that throws still deletes the key, names the firewall as billing, and fails', async () => {
    const c = fakeClient([snap()], {
      deleteFirewall: async () => { throw new Error('HTTP 500'); },
    });
    const io = fakeIo(c);
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('failed');
    expect(c.calls).toContain('deleteSshKey key1');
    expect(logs.join('\n')).toMatch(/firewall.*fw1.*is still there/s);
    expect(logs.join('\n')).not.toMatch(/fw1.*still billing/s);
    expect(logs.join('\n')).toContain('doctl compute firewall delete fw1');
    expect(fs.readdirSync(io.runsDir)).toHaveLength(1);
  });

  it('a completed archive whose only leftover is a firewall still offers the snapshot delete, and still fails', async () => {
    const c = fakeClient([snap()], { deleteFirewall: async () => { throw new Error('HTTP 422 resource_in_use'); } });
    const r = await runSnapshotArchive(opts({ deleteSnapshot: true }), fakeIo(c));
    expect(c.calls.some((x) => x.startsWith('deleteSnapshot'))).toBe(true);
    expect(r.status).toBe('failed');
    expect(r.exitCode).not.toBe(0);
    expect(r.message).toMatch(/firewall fw1 couldn't be deleted\.$/);
  });

  it('a leftover server keeps the snapshot and says it still bills', async () => {
    const c = fakeClient([snap()], { deleteServer: async () => { throw new Error('HTTP 500'); } });
    const r = await runSnapshotArchive(opts({ deleteSnapshot: true }), fakeIo(c));
    expect(c.calls.some((x) => x.startsWith('deleteSnapshot'))).toBe(false);
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/still bills/);
  });

  it('a reused SSH key is not in the run file and is not deleted', async () => {
    const c = fakeClient([snap()], { reusedSshKeyIds: new Set(['key1']) });
    const io = fakeIo(c);
    let during = '';
    io.runHost = async () => {
      during = fs.readFileSync(path.join(io.runsDir, fs.readdirSync(io.runsDir)[0]!), 'utf8');
      return COMPLETED;
    };
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('completed');
    expect(JSON.parse(during).resources.map((x: { kind: string }) => x.kind)).toEqual(['firewall', 'server']);
    expect(c.calls.some((x) => x.startsWith('deleteSshKey'))).toBe(false);
    expect(c.calls).toContain('deleteServer srv1');
    expect(fs.readdirSync(io.runsDir)).toHaveLength(0);
  });

  it('writes the run file while resources exist', async () => {
    const c = fakeClient([snap()]);
    let during: string[] = [];
    const io = fakeIo(c);
    io.runHost = async () => {
      during = fs.readdirSync(io.runsDir);
      return COMPLETED;
    };
    await runSnapshotArchive(opts(), io);
    expect(during).toHaveLength(1);
  });

  it('cleans up when the server creation fails after the key and firewall', async () => {
    const c = fakeClient([snap()], { createServer: async () => { throw new Error('quota'); } });
    const r = await runSnapshotArchive(opts(), fakeIo(c));
    expect(r.status).toBe('failed');
    expect(r.message).toContain('quota');
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteFirewall fw1', 'deleteSshKey key1']);
  });
});

describe('deleting the snapshot', () => {
  it('deletePromptText lists archived paths, not archived entries with sizes, and ends with the question', () => {
    const text = deletePromptText(details(), snap(), 0.6);
    expect(text).toContain('/var/www (3.0 GB)');
    expect(text).toContain('/home/old (2.0 GB)');
    expect(text.trim().split('\n').pop()).toBe("Delete snapshot old-app-2019? It costs $0.60 a month and can't be undone. The archive is in /store.");
  });

  it('describes a whole-filesystem archive', () => {
    const d = details({ entries: [{ source: '/', bytes: 12 * GB, wholeFilesystem: true }] as never, notArchived: [] });
    expect(deletePromptText(d, snap(), null)).toContain('the whole filesystem (12 GB)');
  });

  it('default no deletes nothing', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { confirmDelete: async () => false });
    await runSnapshotArchive(opts(), io);
    expect(c.calls.some((x) => x.startsWith('deleteSnapshot'))).toBe(false);
    expect(logs.join('\n')).toContain('doctl compute snapshot delete 111');
    expect(vi.mocked(recordSnapshot)).not.toHaveBeenCalled();
  });

  it('yes deletes it and closes it in the ledger', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { confirmDelete: async () => true });
    await runSnapshotArchive(opts(), io);
    expect(c.calls).toContain('deleteSnapshot 111');
    expect(vi.mocked(recordSnapshot)).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'old-app-2019', provider: 'digitalocean' }),
      { remoteId: '111', region: 'nyc3', sizeGb: 10 },
      'deleted'
    );
  });

  it('--delete-snapshot without a terminal deletes', async () => {
    const c = fakeClient([snap()]);
    await runSnapshotArchive(opts({ deleteSnapshot: true }), fakeIo(c));
    expect(c.calls).toContain('deleteSnapshot 111');
    expect(c.calls.indexOf('deleteSnapshot 111')).toBeGreaterThan(c.calls.indexOf('deleteSshKey key1'));
  });

  it('a failed snapshot delete fails the run and keeps the snapshot named', async () => {
    const c = fakeClient([snap()], { deleteSnapshot: async () => { throw new Error('HTTP 409'); } });
    const r = await runSnapshotArchive(opts({ deleteSnapshot: true }), fakeIo(c));
    expect(r.status).toBe('failed');
    expect(r.message).toContain('HTTP 409');
  });
});

describe('the sweep', () => {
  it('offers only orphans and deletes them on yes', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, { confirmSweep: async () => true, confirmCreate: async () => true });
    writeRunFile(io.runsDir, { runId: 'aaaaaaaa', pid: process.pid, provider: 'digitalocean', startedAt: 'x', resources: [] });
    c.leftovers = [
      { kind: 'server', id: 's-live', name: 'boundary-snapshot-aaaaaaaa' },
      { kind: 'server', id: 's-old', name: 'boundary-snapshot-bbbbbbbb' },
      { kind: 'firewall', id: 'f-old', name: 'boundary-snapshot-bbbbbbbb' },
    ];
    let offered: Leftover[] = [];
    io.confirmSweep = async (l) => ((offered = l), true);
    await runSnapshotArchive(opts({ createInstance: false }), io);
    expect(offered.map((l) => l.id)).toEqual(['s-old', 'f-old']);
    expect(c.calls.slice(0, 2)).toEqual(['deleteServer s-old', 'deleteFirewall f-old']);
    expect(c.calls).not.toContain('deleteServer s-live');
  });

  it('removes the run file of a swept run, and keeps it while a resource of that run is left', async () => {
    const c = fakeClient([snap()], { deleteFirewall: async (id) => { if (id === 'f-bad') throw new Error('HTTP 500'); } });
    const io = fakeIo(c, { confirmSweep: async () => true, confirmCreate: async () => true });
    // A pid that is not running: the run is dead and its resources are orphans.
    const dead = 2 ** 22 + 12345;
    writeRunFile(io.runsDir, { runId: 'bbbbbbbb', pid: dead, provider: 'digitalocean', startedAt: 'x', resources: [] });
    writeRunFile(io.runsDir, { runId: 'cccccccc', pid: dead, provider: 'digitalocean', startedAt: 'x', resources: [] });
    c.leftovers = [
      { kind: 'server', id: 's-old', name: 'boundary-snapshot-bbbbbbbb' },
      { kind: 'server', id: 's-c', name: 'boundary-snapshot-cccccccc' },
      { kind: 'firewall', id: 'f-bad', name: 'boundary-snapshot-cccccccc' },
    ];
    await runSnapshotArchive(opts({ createInstance: false }), io);
    expect(fs.existsSync(path.join(io.runsDir, 'bbbbbbbb.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.runsDir, 'cccccccc.json'))).toBe(true);
  });

  it('a failed host run is marked as already printed; a runner failure is not', async () => {
    const hostFailed: RunOutcome = { status: 'failed', phase: null, message: 'copy broke', resumable: false, appRestarted: false, exitCode: EXIT.failed };
    const r = await runSnapshotArchive(opts(), fakeIo(fakeClient([snap()]), { hostOutcome: hostFailed }));
    expect(r.reported).toBe(true);
    expect(r.message).toBe('copy broke');
    const c = fakeClient([snap()], { createServer: async () => { throw new Error('quota'); } });
    const own = await runSnapshotArchive(opts(), fakeIo(c));
    expect(own.status).toBe('failed');
    expect(own.reported).toBeUndefined();
  });

  it('a host failure plus a leftover server does not repeat the host message', async () => {
    const hostFailed: RunOutcome = { status: 'failed', phase: null, message: 'copy broke', resumable: false, appRestarted: false, exitCode: EXIT.failed };
    const c = fakeClient([snap()], { deleteServer: async () => { throw new Error('HTTP 500'); } });
    const r = await runSnapshotArchive(opts(), fakeIo(c, { hostOutcome: hostFailed }));
    expect(r.message).not.toContain('copy broke');
    expect(r.message).toMatch(/server srv1 couldn't be deleted and still bills/);
  });

  it('prints orphans without a terminal and goes on', async () => {
    const c = fakeClient([snap()]);
    c.leftovers = [{ kind: 'server', id: 's-old', name: 'boundary-snapshot-bbbbbbbb' }];
    const r = await runSnapshotArchive(opts(), fakeIo(c));
    expect(r.exitCode).toBe(0);
    expect(c.calls).not.toContain('deleteServer s-old');
    expect(logs.join('\n')).toContain('doctl compute droplet delete s-old');
  });
});

describe('interrupts', () => {
  it('SIGINT during the SSH wait deletes everything once and exits 130', async () => {
    const { resetRunSignalsForTests } = await import('../src/utils/run-signals');
    const c = fakeClient([snap()]);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const exited = new Promise<void>((resolve) => exit.mockImplementation((() => resolve()) as never));
    const io = fakeIo(c, {
      waitForSsh: async () => {
        process.emit('SIGINT');
        await exited;
      },
    });
    await runSnapshotArchive(opts(), io);
    expect(exit).toHaveBeenCalledWith(130);
    expect(c.calls.filter((x) => x.startsWith('delete'))).toEqual(['deleteServer srv1', 'deleteFirewall fw1', 'deleteSshKey key1']);
    exit.mockRestore();
    resetRunSignalsForTests();
  });

  it('onInterruptExit and the final cleanup delete once between them', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c, {
      runHost: async (o) => {
        await o.onInterruptExit!();
        return COMPLETED;
      },
    });
    await runSnapshotArchive(opts(), io);
    expect(c.calls.filter((x) => x.startsWith('delete'))).toHaveLength(3);
  });
});

describe('run file and races', () => {
  it('writes the run file before the first create', async () => {
    const io = fakeIo(null);
    let seen: string[] = [];
    const c = fakeClient([snap()], { createSshKey: async () => { seen = fs.readdirSync(io.runsDir); return 'key1'; } });
    io.client = c;
    await runSnapshotArchive(opts(), io);
    expect(seen).toHaveLength(1);
  });

  for (const pendingCall of ['createServer', 'createFirewall'] as const) {
    it(`a signal while ${pendingCall} is pending deletes each resource once and leaves no run file`, async () => {
      const { resetRunSignalsForTests } = await import('../src/utils/run-signals');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const exited = new Promise<void>((resolve) => exit.mockImplementation((() => resolve()) as never));
      const c = fakeClient([snap()]);
      const real = c[pendingCall].bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as Record<string, unknown>)[pendingCall] = async (...a: unknown[]) => {
        setTimeout(() => process.emit('SIGINT'), 0);
        await gate;
        return real(...a);
      };
      // The provider lists the resource by name, as a real one does once created.
      const listed = c.listLeftovers;
      c.listLeftovers = async () => {
        const n = c.calls.find((x) => x.startsWith('createSshKey'))?.split(' ')[1];
        return n ? [...(await listed()), { kind: 'server' as const, id: 'srv1', name: n }] : listed();
      };
      const io = fakeIo(c);
      const run = runSnapshotArchive(opts(), io).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 20));
      release();
      await exited;
      await run;
      const deletes = c.calls.filter((x) => x.startsWith('delete'));
      expect(new Set(deletes).size).toBe(deletes.length);
      expect(deletes).toContain('deleteSshKey key1');
      expect(fs.readdirSync(io.runsDir)).toEqual([]);
      exit.mockRestore();
      resetRunSignalsForTests();
    });
  }

  it('refuses without --confirm and without a terminal, before any create', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ confirm: undefined }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('--confirm old-app-2019');
    expect(created(c)).toEqual([]);
  });

  it('keeps the outcome when the ledger update throws', async () => {
    vi.mocked(recordSnapshot).mockRejectedValueOnce(new Error('db locked'));
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ deleteSnapshot: true }), fakeIo(c));
    expect(r.exitCode).toBe(0);
    expect(logs.join('\n')).toContain('db locked');
  });

  it('uses the first region the provider lists when no region is set', async () => {
    const c = fakeClient([snap({ provider: 'hetzner', regions: [] })], { provider: 'hetzner', firstRegion: async () => 'fsn1' });
    await runSnapshotArchive(opts({ provider: 'hetzner' }), fakeIo(c));
    expect(c.calls.find((x) => x.startsWith('createServer'))).toMatch(/ fsn1$/);
  });
});

describe('follow-up fixes', () => {
  it('SIGINT during the delete prompt gives one cleanup and exit 130', async () => {
    const { resetRunSignalsForTests } = await import('../src/utils/run-signals');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const exited = new Promise<void>((resolve) => exit.mockImplementation((() => resolve()) as never));
    const c = fakeClient([snap()]);
    const io = fakeIo(c, {
      confirmDelete: async () => {
        process.emit('SIGINT');
        await exited;
        return false;
      },
    });
    await runSnapshotArchive(opts({ createInstance: true }), io);
    expect(exit).toHaveBeenCalledWith(130);
    const deletes = c.calls.filter((x) => x.startsWith('delete'));
    expect(deletes).toEqual(['deleteServer srv1', 'deleteFirewall fw1', 'deleteSshKey key1']);
    exit.mockRestore();
    resetRunSignalsForTests();
  });

  it('a failing run-file write leaves no handler installed and creates nothing', async () => {
    const c = fakeClient([snap()]);
    const io = fakeIo(c);
    io.runsDir = path.join(io.runsDir, 'blocked');
    fs.writeFileSync(io.runsDir, 'a file, not a directory');
    const before = process.listenerCount('SIGINT');
    const r = await runSnapshotArchive(opts(), io);
    expect(r.status).toBe('failed');
    expect(created(c)).toEqual([]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('refuses when the region list fails', async () => {
    const c = fakeClient([snap({ provider: 'hetzner', regions: [] })], {
      provider: 'hetzner',
      firstRegion: async () => { throw new Error('HTTP 500'); },
    });
    const r = await runSnapshotArchive(opts({ provider: 'hetzner' }), fakeIo(c));
    expect(r.status).toBe('refused');
    expect(r.message).toContain('hetzner_location');
    expect(created(c)).toEqual([]);
  });
});

describe('run events with --json', () => {
  const T = '2026-12-10T12:00:00.000Z';
  const LOG = '/work/old-app/.boundary/logs/migrate/20261210-120000-old-app-2019-host-archive-run';
  const ARCHIVE = '2026-12-10-ab12cd34';
  let lines: string[];

  beforeEach(() => {
    lines = [];
    const out = new Writable({ write: (c, _e, cb) => (lines.push(...c.toString().split('\n').filter(Boolean)), cb()) }) as unknown as NodeJS.WriteStream;
    const err = new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream;
    enterJsonMode({ stdout: out, stderr: err });
  });
  afterEach(() => resetJsonModeForTests());

  /** The events the host archive prints on stdout for a snapshot run: everything but its run.end. */
  function hostRun(o: HostArchiveOptions): RunOutcome {
    const phases = ['stop', 'copy', 'verify-archive', 'destroy', 'record'];
    const base = { schemaVersion: 1, t: T, command: 'archive' };
    emitJson({ ...base, type: 'run.start', runId: 'run-1', mode: 'run', logDir: LOG, phases, completedPhases: [], archiveId: ARCHIVE, temporaryServer: o.temporaryServer });
    phases.forEach((phase, index) => {
      emitJson({ ...base, type: 'phase.start', phase, index, count: phases.length });
      emitJson({ ...base, type: 'phase.end', phase, ok: true, ms: 1200 });
    });
    return { ...COMPLETED, archiveId: ARCHIVE, logDir: LOG };
  }

  const jsonIo = (c: FakeClient, over: Partial<SnapshotPickIo> = {}) =>
    fakeIo(c, { runHost: async (o) => (c.calls.push('runHost'), hostRun(o)), latestRecord: async () => ({ details: details({ archiveId: ARCHIVE }) }) as unknown as MigrationRecord, ...over });

  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const ends = () => parsed().filter((e) => e['type'] === 'run.end');
  /** Fixed times and run names, so the samples don't change between runs. */
  const sample = () =>
    parsed()
      .map((e) => JSON.stringify({ ...e, t: T }).replace(/boundary-snapshot-[a-z0-9]+/g, 'boundary-snapshot-ab12cd34'))
      .join('\n') + '\n';

  it('a kept snapshot ends with one run.end', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true }), jsonIo(c));
    expect(r.exitCode).toBe(0);
    expect(ends()).toHaveLength(1);
    const end = parsed().at(-1)!;
    expect(end).toMatchObject({ type: 'run.end', status: 'completed', exitCode: 0, logDir: LOG, leftovers: [] });
    expect(end['sourceSnapshot']).toEqual({ provider: 'digitalocean', id: '111', name: 'old-app-2019', archiveId: ARCHIVE, deleted: false, error: null });
    expect(end['temporaryServer']).toMatchObject({ provider: 'digitalocean', id: 'srv1', plan: 's-1vcpu-1gb', region: 'nyc3', hourly: 0.009 });
    expect(parsed()[0]!['temporaryServer']).toMatchObject({ id: 'srv1' });
    await expect(sample()).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-run-kept.jsonl');
  });

  it('a deleted snapshot reports deleted', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true, deleteSnapshot: true }), jsonIo(c));
    expect(r.exitCode).toBe(0);
    expect(ends()).toHaveLength(1);
    expect(ends()[0]!['sourceSnapshot']).toMatchObject({ archiveId: ARCHIVE, deleted: true, error: null });
    await expect(sample()).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-run-deleted.jsonl');
  });

  it('a failed delete after a completed archive', async () => {
    const c = fakeClient([snap()], { deleteSnapshot: async () => { throw new Error('busy'); } });
    const r = await runSnapshotArchive(opts({ json: true, deleteSnapshot: true }), jsonIo(c));
    expect(r.exitCode).toBe(1);
    expect(ends()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(ends()[0]!['sourceSnapshot']).toEqual({ provider: 'digitalocean', id: '111', name: 'old-app-2019', archiveId: ARCHIVE, deleted: false, error: 'busy' });
    await expect(sample()).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-run-delete-failed.jsonl');
  });

  it('a leftover firewall', async () => {
    const c = fakeClient([snap()], { deleteFirewall: async () => { throw new Error('HTTP 422 resource_in_use'); } });
    const r = await runSnapshotArchive(opts({ json: true, deleteSnapshot: true }), jsonIo(c));
    expect(r.exitCode).toBe(1);
    expect(c.calls).toContain('deleteSnapshot 111');
    expect(ends()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(ends()[0]!['leftovers']).toEqual([{ kind: 'firewall', id: 'fw1', name: expect.stringMatching(/^boundary-snapshot-/), billing: false }]);
    expect(ends()[0]!['sourceSnapshot']).toMatchObject({ archiveId: ARCHIVE, deleted: true });
    await expect(sample()).toMatchFileSnapshot('../docs/samples/archive-json/snapshot-run-leftover.jsonl');
  });

  it('a leftover server after a completed archive bills and keeps the snapshot', async () => {
    const c = fakeClient([snap()], { deleteServer: async () => { throw new Error('HTTP 500'); } });
    const r = await runSnapshotArchive(opts({ json: true, deleteSnapshot: true }), jsonIo(c));
    expect(r.exitCode).toBe(1);
    expect(ends()[0]!['leftovers']).toEqual([expect.objectContaining({ kind: 'server', id: 'srv1', billing: true })]);
    expect(ends()[0]!['sourceSnapshot']).toMatchObject({ archiveId: ARCHIVE, deleted: false, error: null });
  });

  it('a refusal before any create prints run.end', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true, confirm: undefined }), jsonIo(c));
    expect(r.exitCode).toBe(3);
    expect(parsed()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'refused', exitCode: 3, logDir: null, temporaryServer: null, leftovers: [] });
    expect(ends()[0]!['sourceSnapshot']).toMatchObject({ id: '111', archiveId: null, deleted: false });
  });

  it('an SSH wait failure prints run.end with the server', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true }), jsonIo(c, { waitForSsh: async () => { throw new Error('refused'); } }));
    expect(r.exitCode).toBe(1);
    expect(parsed()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'failed', exitCode: 1, logDir: null, leftovers: [] });
    expect(ends()[0]!['temporaryServer']).toMatchObject({ id: 'srv1' });
  });

  it('an interrupt during the host run ends once, after cleanup', async () => {
    const c = fakeClient([snap()], { deleteServer: async () => { throw new Error('HTTP 500'); } });
    const io = jsonIo(c, {
      runHost: async (o) => {
        c.calls.push('runHost');
        await o.onInterruptExit!({ status: 'interrupted', phase: 'copy', message: 'Interrupted by SIGTERM during copy', resumable: false, appRestarted: true, exitCode: 143, logDir: LOG });
        // The real host run exits the process here; a fake one returns, and nothing more is printed.
        return { status: 'interrupted', phase: 'copy', message: 'x', resumable: false, appRestarted: true, exitCode: 143 };
      },
    });
    await runSnapshotArchive(opts({ json: true }), io);
    expect(ends()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'interrupted', exitCode: 143, logDir: LOG });
    expect(ends()[0]!['leftovers']).toEqual([expect.objectContaining({ kind: 'server', id: 'srv1', billing: true })]);
    expect(c.calls.indexOf('runHost')).toBeLessThan(c.calls.indexOf('deleteFirewall fw1'));
  });

  it('a dry run with a value refused before the host run prints a refused plan', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true, dryRun: true, createInstance: false }), jsonIo(c));
    expect(r.exitCode).toBe(3);
    const doc = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'archive', origin: 'host', archiveId: null, temporaryServer: null, earlierRunLeftovers: [] });
    expect(doc['refusals']).toEqual([expect.stringContaining('--create-instance')]);
    expect(doc['sourceSnapshot']).toEqual({ provider: 'digitalocean', id: '111', name: 'old-app-2019' });
  });

  it('a dry run that fails after the server exists prints a refused plan', async () => {
    const c = fakeClient([snap()]);
    const r = await runSnapshotArchive(opts({ json: true, dryRun: true }), jsonIo(c, { waitForSsh: async () => { throw new Error('refused'); } }));
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(doc).toMatchObject({ origin: 'host', archiveId: null });
    expect(doc['refusals']).toEqual([expect.stringContaining('SSH as root')]);
    expect(doc['temporaryServer']).toMatchObject({ id: 'srv1' });
  });

  it('a cleanup that throws during an interrupt still prints run.end and lets the host exit', async () => {
    const c = fakeClient([snap()]);
    let finished = false;
    const io = jsonIo(c, {
      runHost: async (o) => {
        fs.chmodSync(io.runsDir, 0o500);
        try {
          await o.onInterruptExit!({ status: 'interrupted', phase: 'copy', message: 'Interrupted by SIGINT during copy', resumable: true, appRestarted: true, exitCode: 130, logDir: LOG });
          finished = true;
        } finally {
          fs.chmodSync(io.runsDir, 0o700);
        }
        return { status: 'interrupted', phase: 'copy', message: 'x', resumable: false, appRestarted: true, exitCode: 130 };
      },
    });
    await runSnapshotArchive(opts({ json: true }), io);
    expect(finished).toBe(true);
    expect(ends()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'interrupted', exitCode: 130, resumable: false });
  });

  it('a signal after the host run releases its handlers deletes the server and prints run.end', async () => {
    const { resetRunSignalsForTests } = await import('../src/utils/run-signals');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const exited = new Promise<void>((resolve) => exit.mockImplementation((() => resolve()) as never));
    const c = fakeClient([snap()]);
    const io = jsonIo(c, {
      runHost: async (o) => {
        c.calls.push('runHost');
        // As the host's finally does: its handlers are gone, the lock release is still pending.
        o.onSignalsReleased?.();
        process.emit('SIGTERM');
        await exited;
        return { ...COMPLETED, archiveId: ARCHIVE, logDir: LOG };
      },
    });
    await runSnapshotArchive(opts({ json: true }), io);
    expect(exit).toHaveBeenCalledWith(143);
    expect(c.calls).toContain('deleteServer srv1');
    expect(ends()[0]).toMatchObject({ status: 'interrupted', exitCode: 143 });
    exit.mockRestore();
    resetRunSignalsForTests();
  });

  it('an API error while listing snapshots prints a refused run.end with null snapshot fields', async () => {
    const c = fakeClient([snap()], { listSnapshots: async () => { throw new Error('HTTP 503'); } });
    const r = await runSnapshotArchive(opts({ json: true }), jsonIo(c));
    expect(r.exitCode).toBe(3);
    expect(parsed()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'refused', exitCode: 3, message: 'HTTP 503', sourceSnapshot: null, temporaryServer: null, leftovers: [] });
  });

  it('an API error after the snapshot is chosen keeps sourceSnapshot', async () => {
    const c = fakeClient([snap()], { cheapestPlan: async () => { throw new Error('HTTP 503'); } });
    const r = await runSnapshotArchive(opts({ json: true }), jsonIo(c));
    expect(r.exitCode).toBe(3);
    expect(ends()[0]!['sourceSnapshot']).toMatchObject({ id: '111', archiveId: null });
    expect(created(c)).toEqual([]);
  });

  it('an API error in list mode prints the list shape', async () => {
    const c = fakeClient([snap()], { listSnapshots: async () => { throw new Error('HTTP 503'); } });
    const r = await runSnapshotArchive(opts({ snapshot: true, json: true, dryRun: true }), jsonIo(c));
    expect(r.exitCode).toBe(3);
    const doc = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(doc).toMatchObject({ command: 'archive', provider: 'digitalocean', snapshots: [], refusals: ['HTTP 503'] });
  });

  it('a refused dry run plan names earlier runs\' leftovers', async () => {
    const c = fakeClient([snap()]);
    c.leftovers = [{ kind: 'firewall', id: 'fw-old', name: 'boundary-snapshot-0ldrun00' }];
    await runSnapshotArchive(opts({ json: true, dryRun: true, createInstance: false }), jsonIo(c));
    const doc = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(doc['earlierRunLeftovers']).toEqual([{ kind: 'firewall', id: 'fw-old', name: 'boundary-snapshot-0ldrun00', billing: false }]);
  });

  it('a run file that cannot be written reports no temporary server', async () => {
    const c = fakeClient([snap()]);
    const io = jsonIo(c);
    const file = path.join(io.runsDir, 'not-a-dir');
    fs.writeFileSync(file, '');
    io.runsDir = path.join(file, 'runs');
    const r = await runSnapshotArchive(opts({ json: true }), io);
    expect(r.exitCode).toBe(1);
    expect(r.message).toContain('Nothing was created');
    expect(ends()[0]).toMatchObject({ status: 'failed', temporaryServer: null });
  });

  it('a create call that fails before anything exists reports no temporary server', async () => {
    const c = fakeClient([snap()], { createSshKey: async () => { throw new Error('HTTP 422'); } });
    await runSnapshotArchive(opts({ json: true }), jsonIo(c));
    expect(ends()[0]).toMatchObject({ status: 'failed', temporaryServer: null });
  });

  it('a create call that fails after the key keeps the temporary server with a null id', async () => {
    const c = fakeClient([snap()], { createServer: async () => { throw new Error('HTTP 422'); } });
    await runSnapshotArchive(opts({ json: true }), jsonIo(c));
    expect(ends()[0]!['temporaryServer']).toMatchObject({ id: null, plan: 's-1vcpu-1gb', region: 'nyc3' });
  });

  it('an interrupt during the outbound check never starts the host run', async () => {
    const { resetRunSignalsForTests } = await import('../src/utils/run-signals');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const c = fakeClient([snap()]);
    const io = jsonIo(c, {
      outboundOpen: async () => {
        process.emit('SIGINT');
        return false;
      },
    });
    await runSnapshotArchive(opts({ json: true }), io);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.calls).not.toContain('runHost');
    expect(ends()).toHaveLength(1);
    expect(ends()[0]).toMatchObject({ status: 'interrupted' });
    exit.mockRestore();
    resetRunSignalsForTests();
  });
});

describe('userData', () => {
  const script = userData("ssh-ed25519 AAAA it's-me\n");

  it("appends the key to root's authorized_keys, quoted for sh", () => {
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain("echo 'ssh-ed25519 AAAA it'\\''s-me' >> /root/.ssh/authorized_keys");
  });

  it('turns on root login with a key in sshd_config and its drop-ins, then restarts sshd', () => {
    expect(script).toContain('for f in "$c" /etc/ssh/sshd_config.d/*.conf; do');
    expect(script).toMatch(/sed -i -E 's\/\^\[\[:space:\]\]\*\[Pp\]\[Ee\].*\/PermitRootLogin without-password\/' "\$f"/);
    expect(script).toContain("{ echo 'PermitRootLogin without-password'; cat \"$c\"; }");
    expect(script).toMatch(/service ssh restart \|\| systemctl restart ssh .*\|\| rc-service sshd restart; \} >\/dev\/null 2>&1\n$/);
  });
});
