#!/usr/bin/env node
/**
 * Copy non-TypeScript package assets into dist/ after `tsc`.
 * Required so published installs (dist-only) ship migrations + versions.tf.
 */
import { chmodSync, cpSync, existsSync, mkdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, '..');
const distDir = join(packageRoot, 'dist');

function mustExist(path, label) {
  if (!existsSync(path)) {
    console.error(`copy-package-assets: missing ${label}: ${path}`);
    process.exit(1);
  }
}

mustExist(distDir, 'dist/ (run tsc first)');

const cliEntry = join(distDir, 'index.js');
mustExist(cliEntry, 'dist/index.js (run tsc first)');
chmodSync(cliEntry, 0o755);
console.log(`Marked executable → ${cliEntry}`);

const migrationsSrc = join(packageRoot, 'src', 'db', 'migrations');
const migrationsDest = join(distDir, 'db', 'migrations');
mustExist(migrationsSrc, 'src/db/migrations');
mkdirSync(dirname(migrationsDest), { recursive: true });
cpSync(migrationsSrc, migrationsDest, { recursive: true });
console.log(`Copied migrations → ${migrationsDest}`);

const versionsSrc = join(packageRoot, 'versions.tf');
const versionsDest = join(distDir, 'versions.tf');
mustExist(versionsSrc, 'versions.tf');
cpSync(versionsSrc, versionsDest);
console.log(`Copied versions.tf → ${versionsDest}`);

const userDataModulesSrc = join(packageRoot, 'user-data-modules');
const userDataModulesDest = join(distDir, 'user-data-modules');
mustExist(userDataModulesSrc, 'user-data-modules');
cpSync(userDataModulesSrc, userDataModulesDest, { recursive: true });
console.log(`Copied user-data-modules → ${userDataModulesDest}`);
