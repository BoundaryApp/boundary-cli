import { describe, it, expect, afterEach } from 'vitest';
import { Writable } from 'stream';
import { leftoverJson, emitSnapshotRunEnd, newSnapshotRunReport } from '../src/utils/snapshot-run-json';
import { enterJsonMode, resetJsonModeForTests } from '../src/utils/json-output';
import { COMPLETED } from '../src/utils/phase-runner';

afterEach(() => resetJsonModeForTests());

describe('leftoverJson', () => {
  it('bills for a server only', () => {
    expect(leftoverJson({ kind: 'server', id: '1', name: 'n' }).billing).toBe(true);
    expect(leftoverJson({ kind: 'firewall', id: '2', name: 'n' }).billing).toBe(false);
    expect(leftoverJson({ kind: 'sshKey', id: '3', name: 'n' }).billing).toBe(false);
  });
});

describe('emitSnapshotRunEnd', () => {
  it('prints one run.end line in JSON mode', () => {
    const lines: string[] = [];
    const out = new Writable({ write: (c, _e, cb) => (lines.push(c.toString()), cb()) }) as unknown as NodeJS.WriteStream;
    const err = new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream;
    enterJsonMode({ stdout: out, stderr: err });
    const report = { ...newSnapshotRunReport(), leftovers: [{ kind: 'firewall' as const, id: 'fw1', name: 'boundary-snapshot-x' }] };
    emitSnapshotRunEnd({ ...COMPLETED, archiveId: 'ignored', reported: true }, report);
    expect(lines).toHaveLength(1);
    const e = JSON.parse(lines[0]!);
    expect(e).toMatchObject({ schemaVersion: 1, command: 'archive', type: 'run.end', status: 'completed', exitCode: 0, logDir: null, temporaryServer: null, sourceSnapshot: null });
    expect(e.leftovers).toEqual([{ kind: 'firewall', id: 'fw1', name: 'boundary-snapshot-x', billing: false }]);
    expect('archiveId' in e || 'reported' in e).toBe(false);
  });

  it('prints nothing outside JSON mode', () => {
    const before = process.stdout.write;
    let wrote = false;
    process.stdout.write = (() => ((wrote = true), true)) as typeof process.stdout.write;
    try {
      emitSnapshotRunEnd(COMPLETED, newSnapshotRunReport());
    } finally {
      process.stdout.write = before;
    }
    expect(wrote).toBe(false);
  });

  it('reports resumable false and scrubs secrets from the message', () => {
    const lines: string[] = [];
    const out = new Writable({ write: (c, _e, cb) => (lines.push(c.toString()), cb()) }) as unknown as NodeJS.WriteStream;
    const err = new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream;
    enterJsonMode({ stdout: out, stderr: err });
    process.env['TEST_SNAPSHOT_API_TOKEN'] = 'sekrit-value-123';
    try {
      emitSnapshotRunEnd({ status: 'failed', phase: 'copy', message: 'copy failed: token sekrit-value-123 rejected', resumable: true, appRestarted: true, exitCode: 1 }, newSnapshotRunReport());
    } finally {
      delete process.env['TEST_SNAPSHOT_API_TOKEN'];
    }
    const e = JSON.parse(lines[0]!);
    expect(e.resumable).toBe(false);
    expect(e.message).toBe('copy failed: token [redacted] rejected');
  });
});
