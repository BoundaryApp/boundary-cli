import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>();
  return { ...actual, execSync: vi.fn(actual.execSync) };
});

import { PreflightManager } from '../src/commands/preflight';
import { ProviderValidator } from '../src/utils/provider-validation';

let dir: string;
const originalCwd = process.cwd();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-first-run-'));
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  vi.mocked(execSync).mockReset();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Hetzner location check', () => {
  const unauthorized = { error: { code: 'unauthorized', message: 'the token you are trying to use is invalid' } };
  const locations = { locations: [{ name: 'fsn1' }, { name: 'hel1' }] };
  const respond = (body: unknown) => vi.mocked(execSync).mockReturnValue(Buffer.from(JSON.stringify(body)));
  const validate = () =>
    new ProviderValidator(dir).validateProviderValues({ provider: 'hetzner', environment: 'dev' });

  beforeEach(() => {
    vi.stubEnv('TF_VAR_hcloud_token', 'test-token');
    vi.stubEnv('TF_VAR_hetzner_location', 'fsn1');
  });

  it('blames the token when Hetzner rejects it, and passes once it is fixed', async () => {
    respond(unauthorized);
    const rejected = await validate();
    expect(rejected.isValid).toBe(false);
    expect(rejected.message).toMatch(/rejected the API token/);
    expect(rejected.message).not.toMatch(/location/i);

    respond(locations);
    expect(await validate()).toMatchObject({ isValid: true });
  });

  it('ignores an empty list cached by an earlier version', async () => {
    const cache = path.join(dir, '.cache', 'provider-data');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'hetzner_locations.json'), JSON.stringify({ timestamp: Date.now(), data: [] }));
    respond(locations);
    expect(await validate()).toMatchObject({ isValid: true });
  });

  it('still names the valid locations for a wrong one', async () => {
    vi.stubEnv('TF_VAR_hetzner_location', 'nowhere');
    respond(locations);
    expect((await validate()).message).toContain('Available locations: fsn1, hel1');
  });
});

describe('uncommitted changes check', () => {
  const check = () => (new PreflightManager() as any).hasUncommittedChanges() as Promise<boolean>;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    vi.mocked(execSync).mockImplementation(actual.execSync as any);
    process.chdir(dir);
  });

  it('reports nothing outside a git repository', async () => {
    expect(await check()).toBe(false);
  });

  it('reports an edited tracked file', async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    fs.writeFileSync('infra.json', '{}');
    actual.execSync('git init -q && git add . && git -c user.name=t -c user.email=t@example.com commit -qm x');
    expect(await check()).toBe(false);
    fs.writeFileSync('infra.json', '{"a":1}');
    expect(await check()).toBe(true);
  });
});
