import { describe, it, expect, beforeEach, vi } from 'vitest';

const sshExec = vi.fn(async (..._args: unknown[]) => '');

vi.mock('../src/utils/ssh-remote', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/ssh-remote')>(
    '../src/utils/ssh-remote'
  );
  return { ...actual, sshExec: (...args: unknown[]) => sshExec(...args) };
});

import {
  buildAcquireLockCommand,
  buildProjectDirEnv,
  buildReleaseLockCommand,
  buildWriteEntryCommand,
  findHostConflicts,
  findMoveConflicts,
  findSyncConflicts,
  openHostSession,
  parseLockOutput,
  parseRegistryOutput,
  projectDirVarName,
  HostRegistryError,
  type HostProjectEntry,
  type LockOwner,
} from '../src/utils/host-registry';

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

function entry(project: string, workdir: string, ports: number[] = []): HostProjectEntry {
  return {
    project,
    environment: 'staging',
    workdir,
    ssh_user: 'deploy',
    ports,
    status: 'succeeded',
    updated_at: '2026-11-02T00:00:00.000Z',
  };
}

const owner: LockOwner = {
  project: 'storefront',
  environment: 'staging',
  user: 'deploy',
  started_at: '2026-11-02T14:02:11.000Z',
  token: 'abc123',
};

describe('lock output', () => {
  it('ignores login-shell noise before the marker', () => {
    expect(parseLockOutput('Welcome to fish\nboundary-lock:acquired\n')).toEqual({
      state: 'acquired',
      broken: undefined,
    });
  });

  it('decodes the owner of a held lock', () => {
    const result = parseLockOutput(`boundary-lock:held ${b64(JSON.stringify(owner))}\n`);
    expect(result).toEqual({ state: 'held', owner });
  });

  it('reports a held lock whose owner file is missing', () => {
    expect(parseLockOutput('boundary-lock:held \n')).toEqual({ state: 'held', owner: undefined });
  });

  it('reports the owner of a broken lock', () => {
    const out = `boundary-lock:broken ${b64(JSON.stringify(owner))}\nboundary-lock:acquired\n`;
    expect(parseLockOutput(out)).toEqual({ state: 'acquired', broken: owner });
  });

  it('throws on output without a marker', () => {
    expect(() => parseLockOutput('')).toThrow(HostRegistryError);
  });

  it('only removes a leftover lock with --break-lock', () => {
    expect(buildAcquireLockCommand(owner, false)).not.toContain('rm -rf');
    expect(buildAcquireLockCommand(owner, true)).toContain('rm -rf "$lock"');
  });

  it('releases only a lock holding our token', () => {
    expect(buildReleaseLockCommand('abc123')).toContain(`grep -q '"token":"abc123"'`);
  });
});

describe('registry output', () => {
  it('parses entries and keeps unreadable ones apart', () => {
    const good = entry('indexer', '/home/deploy/indexer', [8081]);
    const out = [
      'motd line',
      'boundary-registry:writable',
      `boundary-entry:${b64(JSON.stringify(good))}`,
      `boundary-entry:${b64('{not json')}`,
    ].join('\n');
    const parsed = parseRegistryOutput(out);
    expect(parsed.writable).toBe(true);
    expect(parsed.entries).toEqual([good]);
    expect(parsed.invalid).toEqual(['{not json']);
  });

  it('defaults ports for entries written without them', () => {
    const { ports: _ports, ...noPorts } = entry('a', '/srv/a');
    const parsed = parseRegistryOutput(
      `boundary-registry:unwritable\nboundary-entry:${b64(JSON.stringify(noPorts))}\n`
    );
    expect(parsed.writable).toBe(false);
    expect(parsed.entries[0]!.ports).toEqual([]);
  });

  it('writes the entry through a temp file in the registry', () => {
    const cmd = buildWriteEntryCommand(entry('indexer', '/home/deploy/indexer'));
    expect(cmd).toContain("> '/var/lib/boundary/projects/.indexer.json.tmp'");
    expect(cmd).toContain(
      "mv -f '/var/lib/boundary/projects/.indexer.json.tmp' '/var/lib/boundary/projects/indexer.json'"
    );
  });
});

describe('findHostConflicts', () => {
  const app = entry('storefront', '/home/deploy/app', [8080, 5432]);

  it('allows sibling workdirs that share a prefix', () => {
    expect(findHostConflicts({ workdir: '/home/deploy/app2', ports: [], others: [app] })).toEqual([]);
  });

  it('refuses the same, a nested or a parent workdir', () => {
    for (const workdir of ['/home/deploy/app', '/home/deploy/app/sub', '/home/deploy', '/home/deploy/app/']) {
      expect(findHostConflicts({ workdir, ports: [], others: [app] })).toHaveLength(1);
    }
  });

  it('refuses shared ports and names them', () => {
    expect(
      findHostConflicts({ workdir: '/home/deploy/indexer', ports: [5432, 8081], others: [app] })
    ).toEqual(['port 5432 already used by storefront']);
  });
});

describe('findSyncConflicts', () => {
  it('flags destinations inside another project only', () => {
    const others = [entry('storefront', '/home/deploy/app')];
    expect(
      findSyncConflicts(['/home/deploy/indexer/.env', '/home/deploy/app/.env'], others)
    ).toEqual(["/home/deploy/app/.env is inside storefront's workdir /home/deploy/app"]);
  });
});

describe('findMoveConflicts', () => {
  it('flags moved paths inside or containing another project only', () => {
    const others = [entry('storefront', '/home/deploy/app'), entry('notes', '/srv/notes-app')];
    expect(
      findMoveConflicts(['/home/deploy/app/uploads', '/srv', '/srv/notes', '/home/deploy/indexer/data'], others)
    ).toEqual([
      "/home/deploy/app/uploads is inside storefront's workdir /home/deploy/app",
      "/srv contains notes's workdir /srv/notes-app",
    ]);
  });
});

describe('project dir env', () => {
  it('upper-cases names and replaces other characters', () => {
    expect(projectDirVarName('storefront-api')).toBe('BOUNDARY_PROJECT_DIR_STOREFRONT_API');
    expect(projectDirVarName('a.b_c')).toBe('BOUNDARY_PROJECT_DIR_A_B_C');
  });

  it('throws when two projects map to one variable', () => {
    expect(() =>
      buildProjectDirEnv([
        { project: 'my-app', workdir: '/a' },
        { project: 'my_app', workdir: '/b' },
      ])
    ).toThrow(/my-app and my_app/);
  });
});

describe('openHostSession', () => {
  const warn = vi.fn();
  const base = {
    host: '203.0.113.10',
    user: 'deploy',
    sshOpts: {},
    project: 'indexer',
    environment: 'staging',
    warn,
  };
  const others = [entry('storefront', '/home/deploy/app'), entry('indexer', '/home/deploy/indexer')];
  const registry = (state: 'writable' | 'unwritable') =>
    [`boundary-registry:${state}`, ...others.map((e) => `boundary-entry:${b64(JSON.stringify(e))}`)].join('\n');

  beforeEach(() => {
    sshExec.mockReset();
    warn.mockReset();
  });

  it('takes the lock, leaves itself out of others, records and releases', async () => {
    sshExec
      .mockResolvedValueOnce('boundary-lock:acquired\n')
      .mockResolvedValueOnce(registry('writable'))
      .mockResolvedValue('');
    const session = await openHostSession({ ...base, required: true });
    expect(session.others.map((e) => e.project)).toEqual(['storefront']);

    await session.record(entry('indexer', '/home/deploy/indexer'));
    expect(sshExec.mock.calls[2]![2]).toContain('/var/lib/boundary/projects/indexer.json');

    await session.release();
    const releaseCmd = sshExec.mock.calls[3]![2] as string;
    const token = /"token":"([0-9a-f]+)"/.exec(releaseCmd)?.[1];
    const acquireCmd = sshExec.mock.calls[0]![2] as string;
    const ownerB64 = /printf %s '([^']+)'/.exec(acquireCmd)?.[1];
    expect(JSON.parse(Buffer.from(ownerB64!, 'base64').toString()).token).toBe(token);
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the command in the lock owner, and in a held lock', async () => {
    sshExec
      .mockResolvedValueOnce('boundary-lock:acquired\n')
      .mockResolvedValueOnce(registry('writable'));
    await openHostSession({ ...base, required: false, command: 'migrate' });
    const acquireCmd = sshExec.mock.calls[0]![2] as string;
    const ownerB64 = /printf %s '([^']+)'/.exec(acquireCmd)?.[1];
    expect(JSON.parse(Buffer.from(ownerB64!, 'base64').toString()).command).toBe('migrate');

    sshExec.mockReset();
    sshExec.mockResolvedValueOnce(`boundary-lock:held ${b64(JSON.stringify({ ...owner, command: 'migrate' }))}\n`);
    await expect(openHostSession({ ...base, required: false })).rejects.toThrow(
      /being updated by storefront \(staging, migrate, as deploy, since /
    );
  });

  it('fails when another run holds the lock', async () => {
    sshExec.mockResolvedValueOnce(`boundary-lock:held ${b64(JSON.stringify(owner))}\n`);
    await expect(openHostSession({ ...base, required: false })).rejects.toThrow(
      /being updated by storefront \(staging, as deploy, since 2026-11-02T14:02:11.000Z\).*--break-lock/
    );
    expect(sshExec).toHaveBeenCalledTimes(1);
  });

  it('warns and carries on without lock or registry when not required', async () => {
    sshExec
      .mockResolvedValueOnce('boundary-lock:unavailable\n')
      .mockResolvedValueOnce(registry('unwritable'));
    const session = await openHostSession({ ...base, required: false });
    expect(warn).toHaveBeenCalledTimes(2);
    await session.record(entry('indexer', '/home/deploy/indexer'));
    await session.release();
    expect(sshExec).toHaveBeenCalledTimes(2);
  });

  it('requires the lock for attached projects', async () => {
    sshExec.mockResolvedValueOnce('boundary-lock:unavailable\n');
    await expect(openHostSession({ ...base, required: true })).rejects.toThrow(/\/run\/lock/);
  });

  it('requires a writable registry for attached projects and releases the lock', async () => {
    sshExec
      .mockResolvedValueOnce('boundary-lock:acquired\n')
      .mockResolvedValueOnce(registry('unwritable'))
      .mockResolvedValue('');
    await expect(openHostSession({ ...base, required: true })).rejects.toThrow(
      /sudo install -d -m 1777 \/var\/lib\/boundary\/projects/
    );
    expect(sshExec.mock.calls[2]![2]).toContain('rm -rf');
  });
});
