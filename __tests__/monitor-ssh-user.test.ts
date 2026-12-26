import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

vi.mock('../src/db/connection', () => ({ db: {} }));

import { MonitorManager } from '../src/commands/monitor';

describe('monitor SSH users', () => {
  let workspace: string;
  const savedRoot = process.env['BOUNDARY_WORKSPACE_ROOT'];

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-monitor-'));
    process.env['BOUNDARY_WORKSPACE_ROOT'] = workspace;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (savedRoot === undefined) delete process.env['BOUNDARY_WORKSPACE_ROOT'];
    else process.env['BOUNDARY_WORKSPACE_ROOT'] = savedRoot;
    await fs.remove(workspace);
  });

  const resolve = (options: { username?: string; environment?: string }) =>
    new MonitorManager().resolveUsernames({ ipAddress: '203.0.113.10', ...options });

  it('tries sudo_username from .env.user_data first', async () => {
    await fs.writeFile(path.join(workspace, '.env.user_data'), 'sudo_username=deployer\n');
    expect(await resolve({})).toEqual(['deployer', 'root', 'ubuntu']);
  });

  it('reads .env.user_data.<env> with --environment', async () => {
    await fs.writeFile(path.join(workspace, '.env.user_data'), 'sudo_username=deployer\n');
    await fs.writeFile(path.join(workspace, '.env.user_data.staging'), 'sudo_username=stager\n');
    expect(await resolve({ environment: 'staging' })).toEqual(['stager', 'root', 'ubuntu']);
  });

  it('falls back to root and ubuntu without an env file', async () => {
    expect(await resolve({})).toEqual(['root', 'ubuntu']);
  });

  it('uses only --username when given', async () => {
    await fs.writeFile(path.join(workspace, '.env.user_data'), 'sudo_username=deployer\n');
    expect(await resolve({ username: 'ops' })).toEqual(['ops']);
  });
});
