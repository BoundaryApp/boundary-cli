import { createRequire } from 'module';
import { spawnSync } from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs-extra';

const require = createRequire(import.meta.url);

/**
 * better-sqlite3's native addon only loads in the Node ABI it was compiled for, and
 * `node_modules` holds a single copy. With more than one Node on the machine (nvm, Homebrew),
 * whoever last ran `npm install` / `npm rebuild` broke the CLI for everyone else.
 *
 * Instead, keep one addon per runtime under `node_modules/.cache/boundary-cli/better-sqlite3/`
 * and pass it to better-sqlite3 as `nativeBinding`. A runtime without one reuses the installed
 * addon when it loads, and otherwise builds its own once.
 */

export interface NativeBindingOptions {
  /** Directory holding per-runtime addons. Defaults to `node_modules/.cache/boundary-cli/better-sqlite3`. */
  cacheRoot?: string;
}

function packageDir(): string {
  return path.dirname(require.resolve('better-sqlite3/package.json'));
}

/** better-sqlite3 version, Node ABI, platform and arch: everything a compiled addon is tied to. */
export function runtimeKey(version: string): string {
  return `${version}-node-${process.versions.modules}-${process.platform}-${process.arch}`;
}

export function defaultCacheRoot(): string {
  return path.join(packageDir(), '..', '.cache', 'boundary-cli', 'better-sqlite3');
}

function copyAtomic(src: string, dest: string): void {
  fs.ensureDirSync(path.dirname(dest));
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

function loads(addonPath: string): boolean {
  try {
    require(addonPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the addon for this runtime in a temp copy of the package, so the shared install is
 * untouched. Runs the package's own install script (`prebuild-install || node-gyp rebuild`)
 * with this runtime's node and npm first on PATH, which makes both target this ABI.
 */
function buildForThisRuntime(pkgDir: string, dest: string): void {
  process.stderr.write(
    `Building better-sqlite3 for Node ${process.version} (once per Node version)...\n`
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-sqlite-'));
  try {
    const buildDir = path.join(pkgDir, 'build');
    fs.copySync(pkgDir, tmp, { filter: (src) => src !== buildDir });

    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const pathDirs = [
      path.dirname(process.execPath),
      path.join(pkgDir, '..', '.bin'), // prebuild-install
      process.env['PATH'] ?? '',
    ];
    const result = spawnSync(npm, ['run', 'install'], {
      cwd: tmp,
      stdio: ['ignore', 2, 2],
      env: { ...process.env, PATH: pathDirs.join(path.delimiter) },
      shell: process.platform === 'win32',
    });

    const built = path.join(tmp, 'build', 'Release', 'better_sqlite3.node');
    if (result.status !== 0 || !fs.existsSync(built)) {
      const reason = result.error ? result.error.message : `exit code ${result.status}`;
      throw new Error(
        `Could not build better-sqlite3 for Node ${process.version} (${reason}). ` +
          `It downloads a prebuilt binary, or compiles with node-gyp (needs Python and Xcode Command Line Tools / build-essential).`
      );
    }
    copyAtomic(built, dest);
  } finally {
    fs.removeSync(tmp);
  }
}

/** Path of a better-sqlite3 addon that loads in this runtime, building one if needed. */
export function resolveNativeBinding(options: NativeBindingOptions = {}): string {
  const pkgDir = packageDir();
  const { version } = fs.readJsonSync(path.join(pkgDir, 'package.json')) as { version: string };
  const cached = path.join(
    options.cacheRoot ?? defaultCacheRoot(),
    runtimeKey(version),
    'better_sqlite3.node'
  );

  if (fs.existsSync(cached)) {
    return cached;
  }

  const installed = path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node');
  if (fs.existsSync(installed) && loads(installed)) {
    // Already loaded from this path, so use it for this run and keep a copy for later ones.
    copyAtomic(installed, cached);
    return installed;
  }

  buildForThisRuntime(pkgDir, cached);
  return cached;
}
