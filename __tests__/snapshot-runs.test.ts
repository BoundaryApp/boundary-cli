import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import { join } from 'path';
import {
  newRunId,
  resourceName,
  runIdOf,
  writeRunFile,
  removeRunFile,
  orphaned,
  type SnapshotRunFile,
} from '../src/utils/snapshot-runs';
import type { Leftover } from '../src/providers/snapshot-source';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'snapshot-runs-'));
});
afterEach(() => {
  fs.removeSync(dir);
});

const file = (runId: string, pid: number): SnapshotRunFile => ({
  runId,
  pid,
  provider: 'hetzner',
  startedAt: '2026-12-09T00:00:00.000Z',
  resources: [],
});
const server = (runId: string): Leftover => ({ kind: 'server', id: '1', name: resourceName(runId) });

describe('names', () => {
  it('makes 8 lowercase hex run ids', () => {
    expect(newRunId()).toMatch(/^[0-9a-f]{8}$/);
  });
  it('round-trips run ids through resource names', () => {
    expect(resourceName('abcd1234')).toBe('boundary-snapshot-abcd1234');
    expect(runIdOf('boundary-snapshot-abcd1234')).toBe('abcd1234');
    expect(runIdOf('web-1')).toBeNull();
    expect(runIdOf('boundary-snapshot-ABCD1234')).toBeNull();
  });
});

describe('run files', () => {
  it('round-trips through a directory and removes', () => {
    const f = file('abcd1234', 42);
    writeRunFile(dir, f);
    expect(fs.readJsonSync(join(dir, 'abcd1234.json'))).toEqual(f);
    removeRunFile(dir, 'abcd1234');
    expect(fs.existsSync(join(dir, 'abcd1234.json'))).toBe(false);
    expect(() => removeRunFile(dir, 'abcd1234')).not.toThrow();
  });
});

describe('orphaned', () => {
  it('keeps a leftover with no run file', () => {
    expect(orphaned([server('aaaaaaaa')], dir, () => true)).toHaveLength(1);
  });
  it('keeps a leftover whose run pid is dead', () => {
    writeRunFile(dir, file('aaaaaaaa', 1));
    expect(orphaned([server('aaaaaaaa')], dir, () => false)).toHaveLength(1);
  });
  it('drops a leftover whose run pid is alive', () => {
    writeRunFile(dir, file('aaaaaaaa', 1));
    expect(orphaned([server('aaaaaaaa')], dir, () => true)).toEqual([]);
  });
  it('treats an unparseable run file as no run file', () => {
    fs.writeFileSync(join(dir, 'aaaaaaaa.json'), '{nope');
    expect(orphaned([server('aaaaaaaa')], dir, () => true)).toHaveLength(1);
  });
  it('treats a run file with a pid of 0 as no run file', () => {
    writeRunFile(dir, file('aaaaaaaa', 0));
    expect(orphaned([server('aaaaaaaa')], dir, () => true)).toHaveLength(1);
  });
  it('checks a live pid with the default isAlive', () => {
    writeRunFile(dir, file('aaaaaaaa', process.pid));
    expect(orphaned([server('aaaaaaaa')], dir)).toEqual([]);
  });
  it('keeps leftovers whose name carries no run id', () => {
    const l: Leftover = { kind: 'sshKey', id: '2', name: 'boundary-snapshot-' };
    expect(orphaned([l], dir, () => true)).toEqual([l]);
  });
});
