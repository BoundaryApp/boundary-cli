import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, chmodSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { deployRecords } from '../src/db/schema';
import { startDeployRecord } from '../src/utils/deploy-recorder';
import type { ResolvedSha } from '../src/utils/deploy-sha';

const resolved: ResolvedSha = {
  sha: 'a'.repeat(40),
  ref: 'origin/staging',
  shaSource: 'github_deployment',
  onRemote: true,
  repo: 'acme/api',
  warnings: [],
};

function rows(dbPath: string) {
  const h = openWorkspaceDatabase(dbPath);
  try {
    return h.db.select().from(deployRecords).all();
  } finally {
    h.close();
  }
}

describe('startDeployRecord', () => {
  let dir: string;
  let dbPath: string;
  const T0 = new Date('2026-12-04T10:00:00Z');
  const T1 = new Date('2026-12-04T10:05:00Z');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-recorder-'));
    dbPath = join(dir, 'boundary.db');
  });
  afterEach(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  function start(now: () => Date, warn = vi.fn()) {
    const recorder = startDeployRecord({
      dbPath,
      project: 'api',
      environment: 'staging',
      provider: 'vultr',
      command: 'update',
      resolved,
      now,
      warn,
    });
    return { recorder, warn };
  }

  it('writes a running row, then the outcome', () => {
    const clock = [T0, T1];
    const { recorder, warn } = start(() => clock.shift()!);
    expect(recorder.id).toEqual(expect.any(String));
    let [row] = rows(dbPath);
    expect(row).toMatchObject({
      id: recorder.id,
      project: 'api',
      environment: 'staging',
      provider: 'vultr',
      command: 'update',
      sha: resolved.sha,
      ref: 'origin/staging',
      shaSource: 'github_deployment',
      onRemote: true,
      repo: 'acme/api',
      outcome: 'running',
      finishedAt: null,
    });
    expect(row!.startedAt.toISOString()).toBe(T0.toISOString());

    recorder.finish('success');
    [row] = rows(dbPath);
    expect(row!.outcome).toBe('success');
    expect(row!.finishedAt?.toISOString()).toBe(T1.toISOString());
    expect(warn).not.toHaveBeenCalled();
  });

  it('finishes only once', () => {
    const { recorder } = start(() => T0);
    recorder.finish('interrupted');
    recorder.finish('failure');
    expect(rows(dbPath)[0]!.outcome).toBe('interrupted');
  });

  it('discard deletes the row', () => {
    const { recorder } = start(() => T0);
    recorder.discard();
    expect(rows(dbPath)).toEqual([]);
  });

  it('a database that cannot be opened warns once and never throws', () => {
    dbPath = join(dir, 'missing', 'boundary.db');
    const { recorder, warn } = start(() => T0);
    expect(recorder.id).toBeNull();
    expect(() => recorder.finish('success')).not.toThrow();
    expect(() => recorder.discard()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/directory/));
  });

  it('the default warning is a yellow Warning line', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      startDeployRecord({
        dbPath: join(dir, 'missing', 'boundary.db'),
        project: 'api',
        environment: 'staging',
        provider: 'vultr',
        command: 'deploy',
        resolved,
      });
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]![0])).toMatch(/Warning: could not record this deploy in boundary\.db/);
    } finally {
      log.mockRestore();
    }
  });

  it('a read-only database warns once and never throws', () => {
    rows(dbPath); // create and migrate
    chmodSync(dbPath, 0o444);
    chmodSync(dir, 0o555);
    const { recorder, warn } = start(() => T0);
    expect(recorder.id).toBeNull();
    expect(() => recorder.finish('success')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a write that fails after start warns and does not throw', () => {
    const { recorder, warn } = start(() => T0);
    chmodSync(dbPath, 0o444);
    chmodSync(dir, 0o555);
    expect(() => recorder.finish('success')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
