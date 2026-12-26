import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runPickArchive, type PickIo, type PickOptions } from '../src/commands/archive-pick';
import type { InstanceClient, InstanceSummary } from '../src/providers/instances';
import type { HostArchiveOptions } from '../src/commands/archive-host';
import { COMPLETED, type RunOutcome } from '../src/utils/phase-runner';

const summary = (over: Partial<InstanceSummary> = {}): InstanceSummary => ({
  provider: 'vultr',
  id: 'v2',
  label: 'tidepool-os-a1b2c3d4e5',
  region: 'ewr',
  plan: 'vc2-1c-1gb',
  createdAt: '2024-01-01T00:00:00Z',
  addresses: ['192.0.2.10'],
  state: 'stopped',
  providerState: 'stopped',
  ...over,
});

interface FakeIo extends PickIo {
  calls: string[];
  hostRuns: HostArchiveOptions[];
}

/** A provider whose instance changes state (and, optionally, address) when powered on or off. */
function fakeIo(start: InstanceSummary, over: Partial<PickIo> & { addressAfterPowerOn?: string; hostOutcome?: RunOutcome } = {}): FakeIo {
  let current = { ...start };
  const calls: string[] = [];
  const hostRuns: HostArchiveOptions[] = [];
  const client: InstanceClient = {
    findByAddress: async () => [],
    deleteInstance: async () => undefined,
    deleteVolume: async () => undefined,
    listInstances: async () => [current],
    powerOn: async (id) => {
      calls.push(`powerOn ${id}`);
      current = { ...current, state: 'running', providerState: 'running', addresses: [over.addressAfterPowerOn ?? current.addresses[0]!] };
    },
    powerOff: async (id) => {
      calls.push(`powerOff ${id}`);
      current = { ...current, state: 'stopped', providerState: 'stopped' };
    },
  };
  return {
    calls,
    hostRuns,
    client,
    terraformMentions: async () => [],
    archived: async () => new Map(),
    environmentArchived: async () => null,
    waitForSsh: async (address) => void calls.push(`ssh ${address}`),
    runHost: async (o) => {
      hostRuns.push(o);
      calls.push('runHost');
      return over.hostOutcome ?? COMPLETED;
    },
    ...over,
  };
}

const opts = (over: Partial<PickOptions> = {}): PickOptions => ({ provider: 'vultr', instance: 'tidepool-os-a1b2c3d4e5', ...over });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('runPickArchive', () => {
  it('powers on a stopped pick, reads the new address, and hands off with poweredOn', async () => {
    const io = fakeIo(summary({ provider: 'scaleway', id: 'fr-par-1/s1', label: 'sc' }), { addressAfterPowerOn: '192.0.2.99' });
    const r = await runPickArchive(opts({ provider: 'scaleway', instance: 'sc', powerOn: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.calls).toEqual(['powerOn fr-par-1/s1', 'ssh 192.0.2.99', 'runHost']);
    expect(io.hostRuns[0]).toMatchObject({ host: 'root@192.0.2.99', environment: 'sc', only: 'scaleway', poweredOn: { provider: 'scaleway', id: 'fr-par-1/s1' } });
  });

  it('picks a stopped Scaleway instance with no address and uses the one it gets on power-on', async () => {
    const io = fakeIo(summary({ provider: 'scaleway', id: 'fr-par-1/s1', label: 'sc', addresses: [] }), { addressAfterPowerOn: '192.0.2.77' });
    const r = await runPickArchive(opts({ provider: 'scaleway', instance: 'sc', powerOn: true }), io);
    expect(r.exitCode).toBe(0);
    expect(io.hostRuns[0]!.host).toBe('root@192.0.2.77');
  });

  it('powers off and exits 1 when a provider call fails after power-on', async () => {
    const io = fakeIo(summary(), {});
    const list = io.client!.listInstances;
    let n = 0;
    io.client!.listInstances = async () => {
      if (++n === 2) throw new Error('HTTP 500');
      return list();
    };
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(1);
    expect(r.status).toBe('failed');
    expect(r.message).toContain('HTTP 500');
    expect(r.message).toContain('tidepool-os-a1b2c3d4e5 was powered off again');
    expect(io.calls).toEqual(['powerOn v2', 'powerOff v2']);
  });

  it('reports both errors when powering off after a failure fails too', async () => {
    const io = fakeIo(summary(), {
      waitForSsh: async () => {
        throw new Error('Connection refused');
      },
    });
    io.client!.powerOff = async () => {
      throw new Error('HTTP 503');
    };
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(1);
    expect(r.message).toContain('Connection refused');
    expect(r.message).toMatch(/couldn't power .*off again: HTTP 503/);
  });

  it('fails when the instance is missing from the list after power-on, rather than using the old address', async () => {
    const io = fakeIo(summary(), {});
    const list = io.client!.listInstances;
    let n = 0;
    io.client!.listInstances = async () => (++n === 2 ? [] : list());
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(1);
    expect(io.hostRuns).toEqual([]);
    expect(io.calls).toContain('powerOff v2');
  });

  it('powers off again when SSH never answers and exits 1', async () => {
    const io = fakeIo(summary(), {
      waitForSsh: async () => {
        throw new Error('Connection refused');
      },
    });
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(1);
    expect(r.message).toBe('SSH as root to 192.0.2.10 failed: Connection refused. tidepool-os-a1b2c3d4e5 was powered off again.');
    expect(io.calls).toEqual(['powerOn v2', 'powerOff v2']);
  });

  it('refuses a stopped pick without --power-on and without a terminal', async () => {
    const io = fakeIo(summary());
    const r = await runPickArchive(opts(), io);
    expect(r.exitCode).toBe(3);
    expect(r.message).toContain('tidepool-os-a1b2c3d4e5 is stopped. Add --power-on to power it on.');
    expect(io.calls).toEqual([]);
  });

  it('keeps stdout clean in JSON mode when refusing a stopped instance', async () => {
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((t) => (out.push(String(t)), true));
    const log = vi.mocked(console.log);
    log.mockClear();
    await runPickArchive(opts({ dryRun: true, json: true }), fakeIo(summary()));
    write.mockRestore();
    expect(log).not.toHaveBeenCalled();
    expect(out.join('')).toBe('');
  });

  it('in a dry run without --power-on, says how to power it on for the plan', async () => {
    const io = fakeIo(summary());
    const r = await runPickArchive(opts({ dryRun: true }), io);
    expect(r.exitCode).toBe(3);
    expect(r.message).toContain('the plan needs it running. Add --power-on');
    expect(io.calls).toEqual([]);
  });

  it('in a dry run, powers on only after confirmation and off again after', async () => {
    const asked: boolean[] = [];
    const io = fakeIo(summary(), { confirmPowerOn: async (_i, dryRun) => (asked.push(dryRun), true) });
    const r = await runPickArchive(opts({ dryRun: true }), io);
    expect(r.exitCode).toBe(0);
    expect(asked).toEqual([true]);
    expect(io.calls).toEqual(['powerOn v2', 'ssh 192.0.2.10', 'runHost', 'powerOff v2']);
  });

  it('does not power on when the confirmation is declined', async () => {
    const io = fakeIo(summary(), { confirmPowerOn: async () => false });
    const r = await runPickArchive(opts(), io);
    expect(r.exitCode).toBe(3);
    expect(io.calls).toEqual([]);
  });

  it('powers off again when the archive refuses before changing anything', async () => {
    const io = fakeIo(summary(), { hostOutcome: { ...COMPLETED, status: 'refused', exitCode: 3, message: 'no paths' } });
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(3);
    expect(io.calls).toEqual(['powerOn v2', 'ssh 192.0.2.10', 'runHost', 'powerOff v2']);
  });

  it('leaves it on after a failure so --resume can continue', async () => {
    const io = fakeIo(summary(), { hostOutcome: { ...COMPLETED, status: 'failed', exitCode: 1, resumable: true, message: 'copy failed' } });
    await runPickArchive(opts({ powerOn: true }), io);
    expect(io.calls).toEqual(['powerOn v2', 'ssh 192.0.2.10', 'runHost']);
  });

  it('does not power on or off a running pick, and hands off without poweredOn', async () => {
    const io = fakeIo(summary({ state: 'running', providerState: 'running' }));
    await runPickArchive(opts({ dryRun: true }), io);
    expect(io.calls).toEqual(['ssh 192.0.2.10', 'runHost']);
    expect(io.hostRuns[0]!.poweredOn).toBeUndefined();
  });

  it('refuses a disabled pick with its reason', async () => {
    const io = fakeIo(summary({ state: 'running' }), { terraformMentions: async () => ['production/vultr'] });
    const r = await runPickArchive(opts(), io);
    expect(r.exitCode).toBe(3);
    expect(r.message).toContain('deployed by Boundary as production');
    expect(io.calls).toEqual([]);
  });

  it('refuses a name that is already archived, before powering anything on', async () => {
    const io = fakeIo(summary(), { environmentArchived: async (name) => (name === 'tidepool-os-a1b2c3d4e5' ? 'arch-1' : null) });
    const r = await runPickArchive(opts({ powerOn: true }), io);
    expect(r.exitCode).toBe(3);
    expect(r.message).toBe('`tidepool-os-a1b2c3d4e5` is already archived as arch-1. Pick another name with --name.');
    expect(io.calls).toEqual([]);
  });

  it('records the archive under --name', async () => {
    const io = fakeIo(summary({ state: 'running' }));
    await runPickArchive(opts({ name: 'rss' }), io);
    expect(io.hostRuns[0]!.environment).toBe('rss');
  });

  it('falls back to instance-<id> for a label with no usable characters', async () => {
    const io = fakeIo(summary({ state: 'running', label: '...', id: 'abcdef1234567' }));
    await runPickArchive(opts({ instance: 'abcdef1234567' }), io);
    expect(io.hostRuns[0]!.environment).toBe('instance-abcdef12');
  });

  it('asks which instance without --instance, and refuses without a terminal', async () => {
    const chosen = fakeIo(summary({ state: 'running' }), { choose: async (rows) => rows[0]!.instance });
    await runPickArchive(opts({ instance: undefined }), chosen);
    expect(chosen.calls).toContain('runHost');
    const r = await runPickArchive(opts({ instance: undefined }), fakeIo(summary()));
    expect(r.message).toBe('Pass --instance <label or id> to pick without a terminal.');
  });

  it('prints the list as JSON for --json --dry-run without --instance', async () => {
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    const io = fakeIo(summary());
    const r = await runPickArchive(opts({ instance: undefined, json: true, dryRun: true }), io);
    write.mockRestore();
    expect(r.exitCode).toBe(0);
    const doc = JSON.parse(out.join(''));
    expect(doc.instances[0]).toMatchObject({ id: 'v2', label: 'tidepool-os-a1b2c3d4e5', state: 'stopped', providerState: 'stopped', addresses: ['192.0.2.10'], disabled: null });
    expect(io.calls).toEqual([]);
  });

  it('refuses --resume and the other follow-up modes, pointing at the --host form', async () => {
    const r = await runPickArchive(opts({ resume: true }), fakeIo(summary()));
    expect(r.exitCode).toBe(3);
    expect(r.message).toMatch(/--host root@<address> --resume/);
  });

  it('refuses without credentials for the provider', async () => {
    const r = await runPickArchive(opts(), { ...fakeIo(summary()), client: null });
    expect(r.message).toBe('No Vultr credentials were found (.env.vultr or the shell).');
  });
});

import { sshErrorIsFinal, sshFailureDetail } from '../src/commands/archive-pick';

describe('sshFailureDetail', () => {
  it("keeps what ssh printed and drops the probe prefix and execFile's command line", () => {
    const message =
      'SSH probe failed for root@192.0.2.1: Command failed: ssh -o BatchMode=yes -o ConnectTimeout=10 root@192.0.2.1 true\nroot@192.0.2.1: Permission denied (publickey).\n';
    expect(sshFailureDetail(message)).toBe('root@192.0.2.1: Permission denied (publickey).');
  });
  it('joins several lines from ssh', () => {
    expect(sshFailureDetail('Command failed: ssh x\nfirst\nsecond')).toBe('first second');
  });
  it('returns the whole message when nothing else is left', () => {
    expect(sshFailureDetail('Command failed: ssh x')).toBe('Command failed: ssh x');
    expect(sshFailureDetail('Connection refused')).toBe('Connection refused');
  });
});

describe('sshErrorIsFinal', () => {
  it('stops waiting on errors that retrying cannot fix', () => {
    expect(sshErrorIsFinal('Host key verification failed.')).toBe(true);
    expect(sshErrorIsFinal('root@192.0.2.1: Permission denied (publickey).')).toBe(true);
    expect(sshErrorIsFinal('REMOTE HOST IDENTIFICATION HAS CHANGED')).toBe(true);
  });
  it('keeps waiting while the server boots', () => {
    expect(sshErrorIsFinal('connect to host 192.0.2.1 port 22: Connection refused')).toBe(false);
    expect(sshErrorIsFinal('Connection timed out during banner exchange')).toBe(false);
  });
  it('with retryDenied, waits out a refused key but not a host key problem', () => {
    expect(sshErrorIsFinal('root@192.0.2.1: Permission denied (publickey).', { retryDenied: true })).toBe(false);
    expect(sshErrorIsFinal('Host key verification failed.', { retryDenied: true })).toBe(true);
    expect(sshErrorIsFinal('REMOTE HOST IDENTIFICATION HAS CHANGED', { retryDenied: true })).toBe(true);
  });
});

import { ensureHostKnown, type HostKeyDeps } from '../src/commands/archive-pick';

describe('ensureHostKnown', () => {
  const LINES = ['192.0.2.10 ssh-ed25519 AAAAC3Nza', '192.0.2.10 ecdsa-sha2-nistp256 AAAAE2Vj'];
  const deps = (over: Partial<HostKeyDeps> = {}): HostKeyDeps & { appended: string[][] } => {
    const appended: string[][] = [];
    return {
      appended,
      known: async () => false,
      scan: async () => LINES,
      fingerprints: async () => ['256 SHA256:abc 192.0.2.10 (ED25519)', '256 SHA256:def 192.0.2.10 (ECDSA)'],
      append: async (lines) => void appended.push(lines),
      ...over,
    };
  };

  it('adds the scanned keys after the user trusts their fingerprints', async () => {
    const shown: string[][] = [];
    const d = deps({ confirm: async (fps) => (shown.push(fps), true) });
    expect(await ensureHostKnown('192.0.2.10', d)).toBe('added');
    expect(shown[0]).toContain('256 SHA256:abc 192.0.2.10 (ED25519)');
    expect(d.appended).toEqual([LINES]);
  });

  it('adds nothing when the user declines', async () => {
    const d = deps({ confirm: async () => false });
    expect(await ensureHostKnown('192.0.2.10', d)).toBe('declined');
    expect(d.appended).toEqual([]);
  });

  it('accepts a new host without a terminal, as accept-new does', async () => {
    const d = deps();
    expect(await ensureHostKnown('192.0.2.10', d)).toBe('added');
    expect(d.appended).toEqual([LINES]);
  });

  it('leaves a host that is already known alone, so a changed key stays refused', async () => {
    const d = deps({ known: async () => true, confirm: async () => true });
    expect(await ensureHostKnown('192.0.2.10', d)).toBe('known');
    expect(d.appended).toEqual([]);
  });

  it('reports when the scan finds no keys', async () => {
    const d = deps({ scan: async () => [] });
    expect(await ensureHostKnown('192.0.2.10', d)).toBe('no-keys');
    expect(d.appended).toEqual([]);
  });
});
