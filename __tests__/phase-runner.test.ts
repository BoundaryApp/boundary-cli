import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import { MigrationRunLog } from '../src/utils/migration-log';
import { RunEvents, type RunEvent } from '../src/utils/run-events';
import { runPhaseList, outcomeFromError, RunRefusal, endRun } from '../src/utils/phase-runner';
import { enterJsonMode, resetJsonModeForTests } from '../src/utils/json-output';
import type { MigrationRecord } from '../src/db/migration-records';

let dir: string;
let lines: string[];

function record(completedPhases: string[] = []): MigrationRecord {
  return {
    id: 'run-1',
    project: 'atlas',
    environment: 'production',
    provider: 'hetzner',
    kind: 'archive',
    status: 'running',
    completedPhases,
    configSha256: 'x',
    snapshotIds: [],
    details: { archiveId: '2026-12-04-ab12cd34' },
  };
}

/** Events as the dashboard would read them, with times fixed so the samples don't change between runs. */
function events(): RunEvent[] {
  return lines.map((l) => JSON.parse(l) as RunEvent).map((e) => ({
    ...e,
    t: '2026-12-04T10:00:00.000Z',
    ...('ms' in e ? { ms: 1200 } : {}),
    ...('logDir' in e ? { logDir: '/work/atlas/.boundary/logs/migrate/20261204-100000-production-hetzner-archive-run' } : {}),
  }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-runner-'));
  lines = [];
  const out = new Writable({
    write(chunk, _e, cb) {
      lines.push(...chunk.toString().split('\n').filter(Boolean));
      cb();
    },
  }) as unknown as NodeJS.WriteStream;
  const err = new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream;
  enterJsonMode({ stdout: out, stderr: err });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  resetJsonModeForTests();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(rec: MigrationRecord, secrets: string[] = []) {
  const log = new MigrationRunLog(dir, secrets);
  const ev = new RunEvents(log, 'archive');
  return { log, ev, rec, save: vi.fn(async () => {}) };
}

const base = { mode: 'run' as const, logDir: '/logs/run', ids: { archiveId: '2026-12-04-ab12cd34' }, resumeCommand: 'boundary-cli archive production hetzner --resume' };

describe('runPhaseList', () => {
  it('runs every phase and reports a completed run', async () => {
    const { ev, rec, save } = setup(record());
    const outcome = await runPhaseList({ ...base, record: rec, phases: ['stop', 'copy'], events: ev, save, run: async () => {} });
    expect(outcome).toEqual({ status: 'completed', phase: null, message: 'completed', resumable: false, appRestarted: false, exitCode: 0 });
    expect(rec.status).toBe('completed');
    expect(rec.completedPhases).toEqual(['stop', 'copy']);
    expect(rec.details['logDir']).toBe('/logs/run');
    expect(events().map((e) => `${e.type}${'phase' in e && e.phase ? ` ${e.phase}` : ''}`)).toEqual([
      'run.start', 'phase.start stop', 'phase.end stop', 'phase.start copy', 'phase.end copy', 'run.end',
    ]);
  });

  it('writes the completed sample', async () => {
    const { ev, rec, save } = setup(record());
    await runPhaseList({ ...base, record: rec, phases: ['snapshot', 'stop', 'copy', 'verify-archive', 'destroy', 'record'], events: ev, save, run: async () => {} });
    await expect(events().map((e) => JSON.stringify(e)).join('\n') + '\n').toMatchFileSnapshot('../docs/samples/archive-json/run-completed.jsonl');
  });

  it('skips phases a resumed run finished earlier', async () => {
    const { ev, rec, save } = setup(record(['stop']));
    const run = vi.fn(async () => {});
    await runPhaseList({ ...base, mode: 'resume', record: rec, phases: ['stop', 'copy'], events: ev, save, run });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('copy');
    expect(events().find((e) => e.type === 'phase.skip')).toMatchObject({ phase: 'stop', reason: 'done earlier' });
  });

  it('reports a failed phase without throwing, and keeps the error on the record', async () => {
    const { ev, rec, save } = setup(record());
    const outcome = await runPhaseList({
      ...base, record: rec, phases: ['stop', 'copy'], events: ev, save,
      run: async (p) => { if (p === 'copy') throw new Error('boom'); },
    });
    expect(outcome).toEqual({ status: 'failed', phase: 'copy', message: 'boom', resumable: true, appRestarted: false, exitCode: 1 });
    expect(rec.status).toBe('failed');
    expect(rec.details['error']).toBe('boom');
    const end = events().at(-1)!;
    expect(end).toMatchObject({ type: 'run.end', status: 'failed', phase: 'copy', message: 'boom', exitCode: 1, resumable: true });
    expect(events().find((e) => e.type === 'phase.end' && e.phase === 'copy')).toMatchObject({ ok: false, error: 'boom' });
  });

  it('names no resume command for a run that cannot be resumed', async () => {
    const { ev, rec, save } = setup(record());
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runPhaseList({ ...base, resumeCommand: null, record: rec, phases: ['copy'], events: ev, save, run: async () => { throw new Error('boom'); } });
    const printed = err.mock.calls.map((c) => String(c[0])).join('\n');
    err.mockRestore();
    expect(printed).toContain('Stopped at copy.');
    expect(printed).not.toContain('--resume');
  });

  it('says when the app was started again after a failure', async () => {
    const { ev, rec, save } = setup(record());
    const outcome = await runPhaseList({
      ...base, record: rec, phases: ['stop', 'copy'], events: ev, save,
      run: async (p) => { if (p === 'copy') throw new Error('disk full'); },
      onFailure: async () => ({ appRestarted: true }),
    });
    expect(outcome.appRestarted).toBe(true);
    expect(events().at(-1)).toMatchObject({ appRestarted: true });
    await expect(events().map((e) => JSON.stringify(e)).join('\n') + '\n').toMatchFileSnapshot('../docs/samples/archive-json/run-failed.jsonl');
  });

  it('clears the error of an earlier failed invocation when resumed', async () => {
    const rec = record(['stop']);
    rec.details['error'] = 'old';
    const { ev, save } = setup(rec);
    await runPhaseList({ ...base, mode: 'resume', record: rec, phases: ['stop', 'copy'], events: ev, save, run: async () => {} });
    expect(rec.details['error']).toBeUndefined();
  });

  it('scrubs secrets from emitted lines', async () => {
    const { ev, rec, save } = setup(record(), ['hunter2-secret-token']);
    await runPhaseList({
      ...base, record: rec, phases: ['copy'], events: ev, save,
      run: async () => { throw new Error('auth failed with hunter2-secret-token'); },
    });
    expect(lines.join('\n')).not.toContain('hunter2-secret-token');
    expect(lines.join('\n')).toContain('[redacted]');
  });
});

describe('outcomeFromError', () => {
  it('is a refusal before any phase started', () => {
    expect(outcomeFromError(new RunRefusal('no paths'), false)).toMatchObject({ status: 'refused', exitCode: 3, phase: null, message: 'no paths', resumable: false });
    expect(outcomeFromError(new Error('x'), false).exitCode).toBe(3);
  });

  it('is a failure once a phase started', () => {
    expect(outcomeFromError(new Error('x'), true)).toMatchObject({ status: 'failed', exitCode: 1 });
  });

  it('is resumable when a run is left to resume, as after a refused --resume', () => {
    expect(outcomeFromError(new Error('infra.json changed'), false, true)).toMatchObject({ status: 'refused', exitCode: 3, resumable: true });
    expect(outcomeFromError(new Error('x'), true, true)).toMatchObject({ status: 'failed', resumable: true });
    expect(outcomeFromError(new Error('x'), true).resumable).toBe(false);
  });
});

describe('endRun', () => {
  it('emits only run.end for a refusal', () => {
    const { ev } = setup(record());
    endRun(ev, outcomeFromError(new RunRefusal('These paths don\'t exist on the server:\n  /srv/missing'), false), '/logs/run');
    expect(events()).toEqual([
      expect.objectContaining({ schemaVersion: 1, type: 'run.end', command: 'archive', status: 'refused', exitCode: 3, phase: null }),
    ]);
  });
});

describe('runPhaseList during an interrupt', () => {
  it('leaves a phase that fails because of the interrupt to the interrupt handler', async () => {
    const { setInterrupting } = await import('../src/utils/interrupt-state');
    const { ev, rec, save } = setup(record());
    try {
      setInterrupting(true);
      const pending = runPhaseList({ ...base, record: rec, phases: ['copy'], events: ev, save, run: async () => { throw new Error('ssh killed'); } });
      const settled = await Promise.race([pending.then(() => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 100))]);
      expect(settled).toBe('pending');
      expect(rec.status).toBe('running');
      expect(events().some((e) => e.type === 'run.end')).toBe(false);
    } finally {
      setInterrupting(false);
    }
  });
});

describe('endRunWithoutLog', () => {
  it('prints run.end with no log folder for a refusal before the run log exists', async () => {
    const { endRunWithoutLog } = await import('../src/utils/phase-runner');
    const outcome = endRunWithoutLog('archive', new Error("--json isn't supported with --cleanup."));
    expect(outcome.exitCode).toBe(3);
    expect(lines.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ type: 'run.end', status: 'refused', logDir: null, command: 'archive' })]);
  });
});

describe('runPhaseList when an interrupt arrives between phases', () => {
  it('starts no further phase and leaves run.end to the interrupt handler', async () => {
    const { setInterrupting } = await import('../src/utils/interrupt-state');
    const { ev, rec, save } = setup(record());
    const run = vi.fn(async (p: string) => { if (p === 'verify-archive') setInterrupting(true); });
    try {
      const pending = runPhaseList({ ...base, record: rec, phases: ['verify-archive', 'destroy'], events: ev, save, run });
      const settled = await Promise.race([pending.then(() => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 100))]);
      expect(settled).toBe('pending');
      expect(run).not.toHaveBeenCalledWith('destroy');
      expect(rec.status).toBe('running');
      expect(events().some((e) => e.type === 'run.end')).toBe(false);
    } finally {
      setInterrupting(false);
    }
  });
});

describe('handOverToInterrupt', () => {
  it('suspends the caller so its finally block does not run', async () => {
    const { handOverToInterrupt } = await import('../src/utils/interrupt-state');
    let finallyRan = false;
    const f = async () => {
      try {
        throw new Error('x');
      } catch {
        await handOverToInterrupt();
      } finally {
        finallyRan = true;
      }
    };
    void f();
    await new Promise((r) => setTimeout(r, 50));
    expect(finallyRan).toBe(false);
  });
});

describe('runPhaseList when an interrupt arrives during onFailure', () => {
  it('leaves run.end to the interrupt handler', async () => {
    const { setInterrupting } = await import('../src/utils/interrupt-state');
    const { ev, rec, save } = setup(record());
    try {
      const pending = runPhaseList({
        ...base, record: rec, phases: ['copy'], events: ev, save,
        run: async () => { throw new Error('disk full'); },
        onFailure: async () => { setInterrupting(true); return { appRestarted: true }; },
      });
      const settled = await Promise.race([pending.then(() => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 100))]);
      expect(settled).toBe('pending');
      expect(events().some((e) => e.type === 'run.end')).toBe(false);
    } finally {
      setInterrupting(false);
    }
  });
});

describe('RunEvents options', () => {
  it('holdEnd keeps run.end off stdout but in the run log', async () => {
    const log = new MigrationRunLog(dir, []);
    const ev = new RunEvents(log, 'archive', { holdEnd: true });
    ev.emit({ type: 'run.start', runId: 'r', mode: 'run', logDir: dir, phases: [], completedPhases: [] });
    endRun(ev, { status: 'completed', phase: null, message: 'completed', resumable: false, appRestarted: false, exitCode: 0 }, dir);
    expect(events().map((e) => e.type)).toEqual(['run.start']);
    const logged = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
    expect(logged).toContain('run.end');
  });

  it('startFields are merged into run.start', async () => {
    const log = new MigrationRunLog(dir, []);
    const server = { provider: 'digitalocean', id: '42', name: 'boundary-snapshot-x', plan: 's-1vcpu-1gb', region: 'nyc3', hourly: 0.009 };
    const ev = new RunEvents(log, 'archive', { startFields: { temporaryServer: server } });
    ev.emit({ type: 'run.start', runId: 'r', mode: 'run', logDir: dir, phases: [], completedPhases: [] });
    ev.emit({ type: 'warning', message: 'w' });
    const [start, warning] = events() as Array<Record<string, unknown>>;
    expect(start!['temporaryServer']).toEqual(server);
    expect(warning!['temporaryServer']).toBeUndefined();
  });
});
