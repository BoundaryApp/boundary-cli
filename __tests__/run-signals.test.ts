import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import {
  trackChild,
  stopChildren,
  installRunSignals,
  handleInterrupt,
  isInterrupting,
  resetRunSignalsForTests,
} from '../src/utils/run-signals';
import { MigrationRunLog } from '../src/utils/migration-log';
import { RunEvents, type RunEvent } from '../src/utils/run-events';
import { enterJsonMode, resetJsonModeForTests } from '../src/utils/json-output';
import type { MigrationRecord } from '../src/db/migration-records';

afterEach(() => {
  resetRunSignalsForTests();
  resetJsonModeForTests();
  vi.restoreAllMocks();
});

describe('stopChildren', () => {
  it('stops a tracked child with the forwarded signal', async () => {
    const child = spawn('sleep', ['30']);
    trackChild(child);
    const started = Date.now();
    const r = await stopChildren({ forward: 'SIGINT', timeoutMs: 5000 });
    expect(r).toEqual({ stillRunning: 0 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(child.signalCode).toBe('SIGINT');
  });

  it('kills a child that ignores SIGINT once the wait is over', async () => {
    const child = spawn('node', ['-e', "process.on('SIGINT',()=>{});console.log('ready');setInterval(()=>{},1000)"]);
    trackChild(child);
    await new Promise((r) => child.stdout!.once('data', r));
    const r = await stopChildren({ forward: 'SIGINT', timeoutMs: 500 });
    expect(r).toEqual({ stillRunning: 1 });
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r(null) : child.once('exit', r)));
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('waits without signalling when told not to forward', async () => {
    const child = spawn('sleep', ['0.3']);
    trackChild(child);
    const r = await stopChildren({ forward: null, timeoutMs: 5000 });
    expect(r).toEqual({ stillRunning: 0 });
    expect(child.exitCode).toBe(0);
  });
});

describe('installRunSignals', () => {
  it('hands the first signal to onInterrupt and exits at once on a second', async () => {
    const exit = vi.fn();
    let release!: () => void;
    const onInterrupt = vi.fn(() => new Promise<void>((r) => (release = r)));
    const remove = installRunSignals({ onInterrupt, exit });
    process.emit('SIGTERM');
    expect(onInterrupt).toHaveBeenCalledWith('SIGTERM');
    expect(isInterrupting()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGTERM');
    expect(exit).toHaveBeenCalledWith(143);
    release();
    remove();
  });
});

describe('handleInterrupt', () => {
  it('marks the running record interrupted, releases the lock and reports the end', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-signals-'));
    const lines: string[] = [];
    const out = new Writable({ write(c, _e, cb) { lines.push(...c.toString().split('\n').filter(Boolean)); cb(); } }) as unknown as NodeJS.WriteStream;
    enterJsonMode({ stdout: out, stderr: new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = new MigrationRunLog(dir, []);
    const events = new RunEvents(log, 'archive');
    const record = {
      id: 'run-1', status: 'running', completedPhases: ['snapshot', 'stop'],
      details: { inProgressPhase: 'copy' },
    } as unknown as MigrationRecord;
    const save = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const outcome = await handleInterrupt({ signal: 'SIGINT', record, save, release, events, logDir: '/logs/run', forward: 'SIGINT', timeoutMs: 1000 });
    expect(outcome).toEqual({ status: 'interrupted', phase: 'copy', message: 'Interrupted by SIGINT during copy', resumable: true, appRestarted: false, exitCode: 130 });
    expect(record.status).toBe('interrupted');
    expect(save).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    const evs = lines.map((l) => ({ ...(JSON.parse(l) as RunEvent), t: '2026-12-04T10:00:00.000Z', logDir: '/work/atlas/.boundary/logs/migrate/20261204-100000-production-hetzner-archive-run' }));
    expect(evs).toHaveLength(1);
    await expect(evs.map((e) => JSON.stringify(e)).join('\n') + '\n').toMatchFileSnapshot('../docs/samples/archive-json/run-interrupted.jsonl');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves a record that already failed as failed, still resumable, and exits 143 on SIGTERM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-signals-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new RunEvents(new MigrationRunLog(dir, []), 'restore');
    const record = { id: 'r', status: 'failed', completedPhases: [], details: { inProgressPhase: 'restore-volumes' } } as unknown as MigrationRecord;
    const outcome = await handleInterrupt({ signal: 'SIGTERM', record, save: async () => {}, release: async () => {}, events, logDir: dir, forward: null, timeoutMs: 100 });
    expect(record.status).toBe('failed');
    expect(outcome.exitCode).toBe(143);
    expect(outcome.phase).toBe('restore-volumes');
    expect(outcome.resumable).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports no phase and nothing to resume without a record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-signals-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new RunEvents(new MigrationRunLog(dir, []), 'archive');
    const outcome = await handleInterrupt({ signal: 'SIGINT', record: undefined, save: async () => {}, release: async () => {}, events, logDir: dir, forward: null, timeoutMs: 100 });
    expect(outcome).toMatchObject({ phase: null, resumable: false, message: 'Interrupted by SIGINT' });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the record running when it cannot be saved as interrupted, and says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-signals-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new RunEvents(new MigrationRunLog(dir, []), 'archive');
    const record = { id: 'r', status: 'running', completedPhases: [], details: { inProgressPhase: 'copy' } } as unknown as MigrationRecord;
    const save = vi.fn(async () => { throw new Error('disk full'); });
    const outcome = await handleInterrupt({ signal: 'SIGINT', record, save, release: async () => {}, events, logDir: dir, forward: null, timeoutMs: 100 });
    expect(record.status).toBe('running');
    expect(outcome.phase).toBe('copy');
    expect(outcome.resumable).toBe(true);
    expect(outcome.message).toBe("Interrupted by SIGINT during copy; the run is still recorded as running: couldn't save it as interrupted (Error: disk full)");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('forwardFor', () => {
  it('forwards SIGINT unless a terminal Ctrl-C already reached the children', async () => {
    const { forwardFor } = await import('../src/utils/run-signals');
    expect(forwardFor('SIGINT', true)).toBeNull();
    expect(forwardFor('SIGINT', false)).toBe('SIGINT');
    expect(forwardFor('SIGTERM', true)).toBe('SIGINT');
  });
});

describe('handleInterrupt with a restart', () => {
  it('starts the app again before marking the run, and says so in run.end', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-signals-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = new RunEvents(new MigrationRunLog(dir, []), 'archive');
    const record = { id: 'r', status: 'running', completedPhases: ['snapshot', 'stop'], details: { inProgressPhase: 'copy' } } as unknown as MigrationRecord;
    const order: string[] = [];
    const outcome = await handleInterrupt({
      signal: 'SIGTERM', record, events, logDir: dir, forward: 'SIGINT', timeoutMs: 100,
      save: async () => { order.push(`save ${record.status}`); },
      release: async () => { order.push('release'); },
      restart: async (phase) => { order.push(`restart ${phase}`); return true; },
    });
    expect(order).toEqual(['restart copy', 'save interrupted', 'release']);
    expect(outcome).toMatchObject({ status: 'interrupted', phase: 'copy', appRestarted: true, resumable: true, exitCode: 143 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('trackChild without a child', () => {
  it('ignores a missing child, as a mocked execFile returns', () => {
    expect(() => trackChild(undefined)).not.toThrow();
  });
});
