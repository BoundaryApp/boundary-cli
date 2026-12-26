import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fragmentPath = path.join(packageRoot, 'user-data-modules', 'fish', 'fragment.sh');
const hasFish = spawnSync('fish', ['--version']).status === 0;

/** The config.fish body written by the fragment's quoted heredoc. */
function extractConfigFish(fragment: string): string {
  const match = fragment.match(/<< 'EOF'\n([\s\S]*?)\nEOF\n/);
  if (!match) throw new Error('config.fish heredoc not found in fish fragment');
  return match[1]!;
}

describe('fish user-data module', () => {
  let fragment: string;
  let configFish: string;

  beforeAll(async () => {
    fragment = await fs.readFile(fragmentPath, 'utf8');
    configFish = extractConfigFish(fragment);
  });

  it('leaves root on its POSIX login shell', () => {
    expect(fragment).not.toMatch(/chsh[^\n]*\broot\b/);
  });

  it('uses (…) command substitution, which fish before 3.4 also parses', () => {
    expect(configFish).not.toContain('$(');
  });

  describe.runIf(hasFish)('config.fish under fish', () => {
    let dir: string;
    let configPath: string;

    beforeAll(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-fish-config-'));
      configPath = path.join(dir, 'config.fish');
      await fs.writeFile(configPath, configFish);
    });

    afterAll(async () => {
      await fs.remove(dir);
    });

    const runFish = (args: string[], command: string) =>
      spawnSync('fish', ['--no-config', ...args, '-c', `source ${configPath}; ${command}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    it('prints nothing in non-interactive sessions (ssh commands, scp/sftp)', () => {
      const result = runFish([], 'true');
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    });

    it('still defines its functions and greets interactive shells', () => {
      expect(runFish([], 'functions -q sysinfo deployment-info').status).toBe(0);
      expect(runFish(['-i'], 'true').stdout).toContain('Welcome to fish shell on');
    });
  });
});
