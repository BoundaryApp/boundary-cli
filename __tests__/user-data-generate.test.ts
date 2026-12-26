import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { generateUserDataTftpl } from '../src/commands/user-data';
import {
  CUSTOM_BEGIN,
  CUSTOM_END,
  CustomRegionNotFoundError,
  extractCustomRegion,
  findCustomRegion,
} from '../src/utils/user-data-assembler';
import { skipsLocalState } from '../src/utils/local-state-argv';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Absolute, because the CLI runs from a temp directory where `tsx` doesn't resolve.
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

// Not a line the stub contains, so a test can tell the two apart.
const BOOTSTRAP = 'sudo -u ${sudo_username} /opt/app/start.sh';

describe('findCustomRegion', () => {
  it('returns the body between one pair of markers', () => {
    const lookup = findCustomRegion(['#!/bin/bash', CUSTOM_BEGIN, BOOTSTRAP, CUSTOM_END, ''].join('\n'));
    expect(lookup).toEqual({ found: true, body: BOOTSTRAP });
  });

  it.each([
    ['no markers', ['#!/bin/bash', BOOTSTRAP], /no ".*" or ".*" marker/],
    ['BEGIN only', [CUSTOM_BEGIN, BOOTSTRAP], /BEGIN" without ".*END"/],
    ['END only', [BOOTSTRAP, CUSTOM_END], /END" without ".*BEGIN"/],
    ['END before BEGIN', [CUSTOM_END, BOOTSTRAP, CUSTOM_BEGIN], /END" comes before/],
    ['two BEGINs', [CUSTOM_BEGIN, CUSTOM_BEGIN, BOOTSTRAP, CUSTOM_END], /2 ".*" and 1 ".*" markers/],
    ['two pairs', [CUSTOM_BEGIN, 'a', CUSTOM_END, CUSTOM_BEGIN, 'b', CUSTOM_END], /2 ".*" and 2 ".*" markers/],
  ])('reports %s', (_name, lines, reason) => {
    const lookup = findCustomRegion(lines.join('\n'));
    expect(lookup.found).toBe(false);
    if (!lookup.found) expect(lookup.reason).toMatch(reason);
  });
});

describe('generateUserDataTftpl', () => {
  let dir: string;
  let outPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-generate-'));
    outPath = path.join(dir, 'user_data.tftpl');
    await fs.writeJson(path.join(dir, 'infra.json'), {
      infrastructure: {
        initialization: {
          user_data: {
            modules: ['git', 'sudo-user', 'github-clone'],
            options: { 'github-clone': { url: 'https://github.com/org/app.git' } },
          },
        },
      },
    });
  });

  afterEach(async () => {
    await fs.remove(dir);
  });

  it('writes the stub when no file exists', async () => {
    await generateUserDataTftpl(dir, {});
    const custom = extractCustomRegion(await fs.readFile(outPath, 'utf-8'));
    expect(custom).toContain('Add your app startup command');
  });

  it('keeps a non-default custom region', async () => {
    await generateUserDataTftpl(dir, {});
    const first = await fs.readFile(outPath, 'utf-8');
    await fs.writeFile(outPath, first.replace(extractCustomRegion(first), BOOTSTRAP));

    await generateUserDataTftpl(dir, {});
    const custom = extractCustomRegion(await fs.readFile(outPath, 'utf-8'));
    expect(custom).toBe(BOOTSTRAP);
  });

  it.each([
    ['no markers', ['#!/bin/bash', BOOTSTRAP, '']],
    ['a single marker', ['#!/bin/bash', CUSTOM_BEGIN, BOOTSTRAP, '']],
    ['END before BEGIN', ['#!/bin/bash', CUSTOM_END, BOOTSTRAP, CUSTOM_BEGIN, '']],
  ])('refuses on %s and leaves the file unchanged', async (_name, lines) => {
    const existing = lines.join('\n');
    await fs.writeFile(outPath, existing);

    const run = generateUserDataTftpl(dir, {});
    await expect(run).rejects.toBeInstanceOf(CustomRegionNotFoundError);
    await expect(generateUserDataTftpl(dir, {})).rejects.toThrow(outPath);
    expect(await fs.readFile(outPath, 'utf-8')).toBe(existing);
  });

  it('--no-preserve-custom replaces the region with the stub', async () => {
    await fs.writeFile(outPath, ['#!/bin/bash', BOOTSTRAP, ''].join('\n'));
    await generateUserDataTftpl(dir, { preserveCustom: false });
    const content = await fs.readFile(outPath, 'utf-8');
    expect(content).not.toContain(BOOTSTRAP);
    expect(extractCustomRegion(content)).toContain('Add your app startup command');
  });

  it('writes the stub over an empty file', async () => {
    await fs.writeFile(outPath, '');
    await generateUserDataTftpl(dir, {});
    expect(extractCustomRegion(await fs.readFile(outPath, 'utf-8'))).toContain('Add your app startup command');
  });
});

describe('user-data commands and local state', () => {
  it('skipsLocalState matches user-data subcommands and cost --all only', () => {
    const argv = (...args: string[]) => ['node', 'boundary', ...args];
    expect(skipsLocalState(argv('user-data', 'generate'))).toBe(true);
    expect(skipsLocalState(argv('--workspace-root', '/tmp/x', 'user-data', 'list'))).toBe(true);
    expect(skipsLocalState(argv('cost', '--all'))).toBe(true);
    expect(skipsLocalState(argv('--workspace-root', 'user-data', 'deploy'))).toBe(false);
    expect(skipsLocalState(argv('deploy'))).toBe(false);
    expect(skipsLocalState(argv('cost'))).toBe(false);
  });

  it('user-data generate in a fresh directory creates no .boundary/', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'boundary-ud-cwd-'));
    try {
      await fs.writeJson(path.join(dir, 'infra.json'), {
        infrastructure: { initialization: { user_data: { modules: ['git'] } } },
      });
      const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, 'xdg') };
      delete env['BOUNDARY_WORKSPACE_ROOT'];
      delete env['SKIP_DB_INIT'];
      const result = spawnSync(
        process.execPath,
        ['--import', tsxLoader, path.join(packageRoot, 'src', 'index.ts'), 'user-data', 'generate'],
        { cwd: dir, env, encoding: 'utf-8' }
      );
      expect(result.status, result.stderr).toBe(0);
      expect(await fs.pathExists(path.join(dir, 'user_data.tftpl'))).toBe(true);
      expect(await fs.pathExists(path.join(dir, '.boundary'))).toBe(false);
    } finally {
      await fs.remove(dir);
    }
  }, 60_000);
});
