import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveNativeBinding } from '../db/native-binding';
import { getUserConfigDir } from '../utils/paths';
import type { PriceTable } from './catalog';

export interface BillingStore {
  getCached<T>(key: string, maxAgeMs: number, now: Date): T | null;
  putCached(key: string, value: unknown, now: Date): void;
  getClosedInvoice<T>(account: string, invoiceId: string): T | null;
  putClosedInvoice(account: string, invoiceId: string, value: unknown): void;
  putCatalog(provider: string, fetchedAt: Date, prices: PriceTable): void;
  /** The snapshot nearest `at`; the latest one when `at` is before every snapshot. */
  catalogFor(provider: string, at: Date): PriceTable | null;
  /** When the latest snapshot for `provider` was fetched. */
  latestCatalogDate(provider: string): Date | null;
  close(): void;
}

export function defaultBillingDbPath(): string {
  return join(getUserConfigDir(), 'billing.db');
}

/**
 * Opens (creating if needed) the billing database. With no `path` it lives in the user
 * config dir, which is created here. Holds prices and provider responses only, never keys.
 */
export function openBillingStore(path?: string): BillingStore {
  const file = path ?? defaultBillingDbPath();
  if (!path) mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { nativeBinding: resolveNativeBinding() });
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS cache (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, fetched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS closed_invoices (
        account TEXT NOT NULL, invoice_id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (account, invoice_id));
      CREATE TABLE IF NOT EXISTS catalogs (
        provider TEXT NOT NULL, fetched_at INTEGER NOT NULL, prices TEXT NOT NULL,
        PRIMARY KEY (provider, fetched_at));
    `);
  } catch (err) {
    db.close();
    throw err;
  }

  const getCached = db.prepare('SELECT value, fetched_at FROM cache WHERE key = ?');
  const putCached = db.prepare('INSERT OR REPLACE INTO cache (key, value, fetched_at) VALUES (?, ?, ?)');
  const getInv = db.prepare('SELECT value FROM closed_invoices WHERE account = ? AND invoice_id = ?');
  const putInv = db.prepare('INSERT OR REPLACE INTO closed_invoices (account, invoice_id, value) VALUES (?, ?, ?)');
  const putCat = db.prepare('INSERT OR REPLACE INTO catalogs (provider, fetched_at, prices) VALUES (?, ?, ?)');
  const allCat = db.prepare('SELECT fetched_at FROM catalogs WHERE provider = ? ORDER BY fetched_at');
  const oneCat = db.prepare('SELECT prices FROM catalogs WHERE provider = ? AND fetched_at = ?');

  return {
    getCached<T>(key: string, maxAgeMs: number, now: Date): T | null {
      const row = getCached.get(key) as { value: string; fetched_at: number } | undefined;
      if (!row || now.getTime() - row.fetched_at > maxAgeMs) return null;
      return JSON.parse(row.value) as T;
    },
    putCached(key, value, now) {
      putCached.run(key, JSON.stringify(value), now.getTime());
    },
    getClosedInvoice<T>(account: string, invoiceId: string): T | null {
      const row = getInv.get(account, invoiceId) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : null;
    },
    putClosedInvoice(account, invoiceId, value) {
      putInv.run(account, invoiceId, JSON.stringify(value));
    },
    putCatalog(provider, fetchedAt, prices) {
      putCat.run(provider, fetchedAt.getTime(), JSON.stringify(prices));
    },
    catalogFor(provider, at) {
      const rows = allCat.all(provider) as { fetched_at: number }[];
      if (rows.length === 0) return null;
      const t = at.getTime();
      let best = rows[rows.length - 1]!;
      if (t >= rows[0]!.fetched_at) {
        let dist = Infinity;
        // Ascending order and `<=` make a tie go to the later snapshot.
        for (const r of rows) {
          const d = Math.abs(r.fetched_at - t);
          if (d <= dist) { dist = d; best = r; }
        }
      }
      const row = oneCat.get(provider, best.fetched_at) as { prices: string };
      return JSON.parse(row.prices) as PriceTable;
    },
    latestCatalogDate(provider) {
      const rows = allCat.all(provider) as { fetched_at: number }[];
      return rows.length ? new Date(rows[rows.length - 1]!.fetched_at) : null;
    },
    close() {
      db.close();
    },
  };
}
