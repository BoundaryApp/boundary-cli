import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema';
import { resolveMigrationsDir } from '../utils/paths';
import { resolveNativeBinding } from './native-binding';

const MIGRATIONS_DIR = resolveMigrationsDir(import.meta.url);

export type WorkspaceDb = BetterSQLite3Database<typeof schema>;

/**
 * Opens (and migrates) the database at `dbPath`, which may be another workspace's
 * `.boundary/boundary.db` or ':memory:'. Never creates directories: a missing parent
 * directory makes better-sqlite3 throw. Lives apart from connection.ts, which tests mock.
 */
export function openWorkspaceDatabase(dbPath: string): { db: WorkspaceDb; close(): void } {
  const nativeBinding = resolveNativeBinding();
  let sqlite: Database.Database;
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

  try {
    sqlite.pragma('journal_mode = WAL');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    return { db, close: () => sqlite.close() };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}
