import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { forgetWorkspaces, readWorkspaces, registerWorkspace } from '../src/cost/workspaces';

describe('workspace list', () => {
  let tmp: string;
  let prevXdg: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-'));
    prevXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = path.join(tmp, 'xdg');
  });

  afterEach(() => {
    if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = prevXdg;
    fs.removeSync(tmp);
  });

  function makeWorkspace(name: string, project: string): string {
    const dir = path.join(tmp, name);
    fs.ensureDirSync(dir);
    fs.writeJsonSync(path.join(dir, 'infra.json'), { project });
    return dir;
  }

  it('registers a workspace that has infra.json', () => {
    const dir = makeWorkspace('a', 'alpha');
    const now = new Date('2026-11-20T10:00:00.000Z');
    registerWorkspace(dir, now);
    expect(readWorkspaces()).toEqual([
      { path: dir, project: 'alpha', lastSeen: now.toISOString() },
    ]);
  });

  it('skips a directory without infra config', () => {
    const dir = path.join(tmp, 'empty');
    fs.ensureDirSync(dir);
    registerWorkspace(dir);
    expect(readWorkspaces()).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'xdg', 'boundary', 'workspaces.json'))).toBe(false);
  });

  it('refreshes lastSeen and project without duplicating the path', () => {
    const dir = makeWorkspace('a', 'alpha');
    registerWorkspace(dir, new Date('2026-11-20T10:00:00.000Z'));
    fs.writeJsonSync(path.join(dir, 'infra.json'), { project: 'beta' });
    registerWorkspace(dir, new Date('2026-11-21T10:00:00.000Z'));
    expect(readWorkspaces()).toEqual([
      { path: dir, project: 'beta', lastSeen: '2026-11-21T10:00:00.000Z' },
    ]);
  });

  it('two paths with the same project name are both kept', () => {
    const a = makeWorkspace('a', 'same');
    const b = makeWorkspace('b', 'same');
    registerWorkspace(a);
    registerWorkspace(b);
    expect(readWorkspaces().map((w) => w.path).sort()).toEqual([a, b].sort());
  });

  it('readWorkspaces returns [] when the file is missing', () => {
    expect(readWorkspaces()).toEqual([]);
  });

  it('readWorkspaces throws naming the file when the JSON is invalid', () => {
    const file = path.join(tmp, 'xdg', 'boundary', 'workspaces.json');
    fs.outputFileSync(file, '{nope');
    expect(() => readWorkspaces()).toThrow(file);
  });

  it('forgetWorkspaces removes the folder and the workspaces inside it, and keeps the rest', () => {
    const run = path.join(tmp, 'run');
    const host = makeWorkspace('run/host', 'host');
    const app = makeWorkspace('run/apps/app', 'app');
    const sibling = makeWorkspace('run-other', 'other');
    for (const dir of [host, app, sibling]) registerWorkspace(dir);
    fs.removeSync(run);
    expect(forgetWorkspaces(run)).toBe(2);
    expect(readWorkspaces().map((w) => w.path)).toEqual([sibling]);
  });

  it('forgetWorkspaces leaves a missing list alone', () => {
    expect(forgetWorkspaces(path.join(tmp, 'run'))).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'xdg', 'boundary', 'workspaces.json'))).toBe(false);
  });
});
