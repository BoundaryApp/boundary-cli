import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve, dirname } from 'path';
import fs from 'fs-extra';
import * as schema from './schema';
import { getBoundaryDbPath, resolveMigrationsDir } from '../utils/paths';
import { resolveNativeBinding } from './native-binding';

let progressToStderr = false;

/** Sends this module's progress messages to stderr, for a command whose stdout must stay clean. */
export function setProgressToStderr(on: boolean): void {
  progressToStderr = on;
}

function progress(...args: unknown[]): void {
  (progressToStderr ? console.error : console.log)(...args);
}

const MIGRATIONS_DIR = resolveMigrationsDir(import.meta.url);

type DrizzleDB = ReturnType<typeof drizzle<typeof schema>>;

let sqlite: Database.Database | null = null;
let drizzleDb: DrizzleDB | null = null;

function openDatabase(): Database.Database {
  if (sqlite) {
    return sqlite;
  }

  const dbPath = getBoundaryDbPath();
  fs.ensureDirSync(dirname(dbPath));

  const nativeBinding = resolveNativeBinding();
  try {
    sqlite = new Database(dbPath, { nativeBinding });
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as NodeJS.ErrnoException).code)
        : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 'ERR_DLOPEN_FAILED' || msg.includes('NODE_MODULE_VERSION')) {
      throw new Error(
        `better-sqlite3 addon ${nativeBinding} does not load in this runtime (${process.version}, modules ${process.versions.modules}). ` +
          `Delete it and run boundary-cli again to rebuild it.\n` +
          `Original: ${msg}`
      );
    }
    throw err;
  }

  sqlite.pragma('journal_mode = WAL');
  drizzleDb = drizzle(sqlite, { schema });
  return sqlite;
}

function getDrizzle(): DrizzleDB {
  openDatabase();
  return drizzleDb!;
}

/**
 * Lazy Drizzle DB bound to `<workspace>/.boundary/boundary.db`.
 * Opens on first access so `--workspace-root` can be applied first.
 */
export const db: DrizzleDB = new Proxy({} as DrizzleDB, {
  get(_target, prop, receiver) {
    const instance = getDrizzle();
    const value = Reflect.get(instance as object, prop, receiver);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});

export function isDatabaseInitialized(): boolean {
  try {
    const result = openDatabase()
      .prepare(
        `
      SELECT name FROM sqlite_master 
      WHERE type='table' AND name='deployments'
    `
      )
      .get() as { name: string } | undefined;

    return result !== undefined;
  } catch (error) {
    console.error('Database schema check failed:', error);
    return false;
  }
}

function hasMigrationJournal(): boolean {
  const row = openDatabase()
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'`)
    .get();
  return row !== undefined;
}

export function hasMigrationFiles(): boolean {
  try {
    if (!fs.existsSync(MIGRATIONS_DIR)) {
      return false;
    }

    const migrationFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith('.sql'));

    return migrationFiles.length > 0;
  } catch (error) {
    console.error('Migration files check failed:', error);
    return false;
  }
}

/**
 * Dev-only: generate migrations when running from a source checkout.
 * Published installs must ship SQL under dist/db/migrations (see copy-package-assets).
 */
export async function generateMigrationsIfNeeded(): Promise<void> {
  if (hasMigrationFiles()) {
    return;
  }

  const { getProjectRootCached } = await import('../utils/paths');
  const projectRoot = getProjectRootCached();
  const drizzleConfig = resolve(projectRoot, 'drizzle.config.ts');

  if (!fs.existsSync(drizzleConfig)) {
    throw new Error(
      `No database migrations found at ${MIGRATIONS_DIR}. ` +
        `This usually means the CLI package was installed without bundled migration assets. ` +
        `Reinstall the package or run \`npm run build\` in the CLI source checkout.`
    );
  }

  try {
    progress('📝 No migration files found. Generating initial migration...');
    const { execSync } = await import('child_process');
    progress(`📁 Using package root: ${projectRoot}`);
    execSync('npm run db:generate', {
      cwd: projectRoot,
      stdio: 'inherit',
    });
    progress('✅ Migration files generated successfully');
  } catch (error) {
    console.error('❌ Failed to generate migration files:', error);
    throw new Error(
      'Failed to generate database migration files automatically. Run `npm run db:generate` in the CLI package.'
    );
  }
}

export async function runMigrations(): Promise<void> {
  try {
    openDatabase();
    if (fs.existsSync(MIGRATIONS_DIR)) {
      await migrate(getDrizzle(), { migrationsFolder: MIGRATIONS_DIR });
      progress('✅ Database migrations completed');
    } else {
      throw new Error(
        `No migrations folder found at ${MIGRATIONS_DIR}. ` +
          `Rebuild the CLI (\`npm run build\`) or reinstall so dist/db/migrations is present.`
      );
    }
  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  }
}

export async function initializeDatabase(): Promise<void> {
  try {
    openDatabase();
    if (isDatabaseInitialized()) {
      // Databases created by drizzle's migrator record what they've applied; apply anything newer.
      // Older databases without that journal are left alone, since rerunning 0000 would fail.
      if (hasMigrationJournal() && fs.existsSync(MIGRATIONS_DIR)) {
        await migrate(getDrizzle(), { migrationsFolder: MIGRATIONS_DIR });
      }
      progress('✅ Database already initialized');
      return;
    }

    await generateMigrationsIfNeeded();
    await runMigrations();

    progress('✅ Database initialized successfully');
  } catch (error) {
    console.error('❌ Database initialization failed:', error);
    throw error;
  }
}

export function closeDatabase(): void {
  if (sqlite) {
    sqlite.close();
    sqlite = null;
    drizzleDb = null;
  }
}

export function checkDatabaseHealth(): boolean {
  try {
    const result = openDatabase().prepare('SELECT 1').get() as { '1': number };
    return result['1'] === 1;
  } catch (error) {
    console.error('Database health check failed:', error);
    return false;
  }
}
