import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');

describe('command name', () => {
  // `npx <package>` finds the command only when a bin matches the package name.
  it('matches the package name in the installed bin and in --help', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(Object.keys(pkg.bin)).toEqual([pkg.name]);

    const help = execFileSync('npx', ['tsx', path.join(root, 'src/index.ts'), '--help'], {
      encoding: 'utf8',
      env: { ...process.env, SKIP_DB_INIT: '1' },
    });
    expect(help).toContain(`Usage: ${pkg.name} `);
  }, 30_000);
});
