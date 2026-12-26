import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import { createRequire } from 'module';
import Database from 'better-sqlite3';
import { resolveNativeBinding, runtimeKey } from '../src/db/native-binding';

const require = createRequire(import.meta.url);

describe('resolveNativeBinding', () => {
  let cacheRoot: string;

  beforeEach(async () => {
    cacheRoot = await fs.mkdtemp(join(tmpdir(), 'boundary-binding-'));
  });

  afterEach(async () => {
    await fs.remove(cacheRoot);
  });

  it('keys addons by package version, Node ABI, platform and arch', () => {
    expect(runtimeKey('12.2.0')).toBe(
      `12.2.0-node-${process.versions.modules}-${process.platform}-${process.arch}`
    );
  });

  it('uses the installed addon when it loads and caches it for this runtime', () => {
    const first = resolveNativeBinding({ cacheRoot });
    expect(first).toMatch(/better-sqlite3[/\\]build[/\\]Release[/\\]better_sqlite3\.node$/);

    const [key] = fs.readdirSync(cacheRoot);
    expect(key).toContain(`-node-${process.versions.modules}-`);
    const cached = join(cacheRoot, key!, 'better_sqlite3.node');
    expect(resolveNativeBinding({ cacheRoot })).toBe(cached);

    const db = new Database(':memory:', { nativeBinding: cached });
    expect(db.prepare('select 1 as one').get()).toEqual({ one: 1 });
    db.close();
  });

  it('prefers an existing addon for this runtime', () => {
    const { version } = fs.readJsonSync(require.resolve('better-sqlite3/package.json'));
    const cached = join(cacheRoot, runtimeKey(version), 'better_sqlite3.node');
    fs.outputFileSync(cached, 'placeholder');
    expect(resolveNativeBinding({ cacheRoot })).toBe(cached);
  });
});
