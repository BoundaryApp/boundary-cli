import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { listRows } from '../src/db/resource-ledger';
import { recordStateInLedger, recordSnapshot, recordReservedIp, recordTerraformStateInLedger } from '../src/cost/ledger-hooks';

const owner = { project: 'p', environment: 'prod', provider: 'hetzner' };
const T0 = new Date('2026-03-01T00:00:00Z');
const T1 = new Date('2026-03-05T00:00:00Z');

const showJson = {
  values: {
    root_module: {
      resources: [
        {
          address: 'hcloud_server.server',
          mode: 'managed',
          type: 'hcloud_server',
          values: { id: '100', name: 'p-prod', location: 'fsn1', server_type: 'cx22' },
        },
      ],
    },
  },
};

function readRows(dbPath: string) {
  const h = openWorkspaceDatabase(dbPath);
  try {
    return listRows(h.db);
  } finally {
    h.close();
  }
}

describe('ledger hooks', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ledger-hooks-'));
    dbPath = join(dir, 'boundary.db');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('recordStateInLedger writes rows to the given db path', async () => {
    await recordStateInLedger(owner, showJson, { dbPath, now: T0 });
    const rows = readRows(dbPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ remoteId: '100', project: 'p', provider: 'hetzner', account: null });
  });

  it('recordStateInLedger swallows a thrown error and warns', async () => {
    const warn = vi.fn();
    await expect(
      recordStateInLedger(owner, showJson, { dbPath: join(dir, 'missing', 'x.db'), warn })
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('closes every Terraform row when state is empty', async () => {
    await recordStateInLedger(owner, showJson, { dbPath, now: T0 });
    await recordStateInLedger(owner, { values: { root_module: {} } }, { dbPath, now: T1 });
    const rows = readRows(dbPath);
    expect(rows[0]!.destroyedAt?.getTime()).toBe(T1.getTime());
  });

  it('unsupported provider is a no-op', async () => {
    const warn = vi.fn();
    await recordStateInLedger({ ...owner, provider: 'aws' }, showJson, { dbPath, warn });
    await recordSnapshot({ ...owner, provider: 'aws' }, { remoteId: 's', region: null, sizeGb: null }, 'created', { dbPath, warn });
    expect(warn).not.toHaveBeenCalled();
    // The db was never opened, so the file doesn't exist.
    expect(() => require('fs').statSync(dbPath)).toThrow();
  });

  it('snapshot created then deleted leaves one closed row', async () => {
    const snap = { remoteId: 'snap-1', region: 'fsn1', sizeGb: 40 };
    await recordSnapshot(owner, snap, 'created', { dbPath, now: T0 });
    await recordSnapshot(owner, snap, 'created', { dbPath, now: T0 });
    await recordSnapshot(owner, snap, 'deleted', { dbPath, now: T1 });
    const rows = readRows(dbPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resourceType: 'snapshot', terraformAddress: null });
    expect(rows[0]!.destroyedAt?.getTime()).toBe(T1.getTime());
    expect(rows[0]!.segments[0]).toMatchObject({ priceKey: 'hetzner:snapshot:gb:fsn1', quantity: 40 });
  });

  it('snapshot with unknown size has a null price key; deleting a missing one is a no-op', async () => {
    const warn = vi.fn();
    await recordSnapshot(owner, { remoteId: 'x', region: null, sizeGb: null }, 'created', { dbPath, now: T0 });
    await recordSnapshot(owner, { remoteId: 'nope', region: null, sizeGb: null }, 'deleted', { dbPath, warn });
    const rows = readRows(dbPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.segments[0]).toMatchObject({ priceKey: null, quantity: 0 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('reserved ip allocate and release', async () => {
    const ip = { remoteId: 'ip-1', region: 'ewr' };
    await recordReservedIp({ ...owner, provider: 'vultr' }, ip, 'allocated', { dbPath, now: T0 });
    let rows = readRows(dbPath);
    expect(rows[0]).toMatchObject({ resourceType: 'reserved_ip', terraformAddress: null, destroyedAt: null });
    expect(rows[0]!.segments[0]).toMatchObject({ priceKey: 'vultr:reserved_ip:ip:ewr', quantity: 1 });
    await recordReservedIp({ ...owner, provider: 'vultr' }, ip, 'released', { dbPath, now: T1 });
    rows = readRows(dbPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.destroyedAt?.getTime()).toBe(T1.getTime());
  });

  it('recordTerraformStateInLedger warns instead of throwing when terraform show fails', async () => {
    const warn = vi.fn();
    await expect(
      recordTerraformStateInLedger(owner, join(dir, 'no-such-dir'), { dbPath, warn })
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does nothing under SKIP_DB_INIT without a dbPath', async () => {
    vi.stubEnv('SKIP_DB_INIT', '1');
    const warn = vi.fn();
    await recordStateInLedger(owner, showJson, { warn });
    vi.unstubAllEnvs();
    expect(warn).not.toHaveBeenCalled();
  });
});
