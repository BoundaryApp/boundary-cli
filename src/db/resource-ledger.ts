import { and, desc, eq, isNull, isNotNull, inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { resourceLedger, resourceLedgerSegments, costBackfills } from './schema';
import type { WorkspaceDb } from './workspace-db';

export type LedgerRow = typeof resourceLedger.$inferSelect;
export type SegmentRow = typeof resourceLedgerSegments.$inferSelect;

export function listOpenRows(
  db: WorkspaceDb,
  project: string,
  environment: string,
  provider: string,
  opts: { terraformOnly: boolean }
): LedgerRow[] {
  const conds = [
    eq(resourceLedger.project, project),
    eq(resourceLedger.environment, environment),
    eq(resourceLedger.provider, provider),
    isNull(resourceLedger.destroyedAt),
  ];
  if (opts.terraformOnly) conds.push(isNotNull(resourceLedger.terraformAddress));
  return db.select().from(resourceLedger).where(and(...conds)).all();
}

export function listRows(
  db: WorkspaceDb,
  filter: { project?: string; environment?: string } = {}
): (LedgerRow & { segments: SegmentRow[] })[] {
  const conds = [];
  if (filter.project !== undefined) conds.push(eq(resourceLedger.project, filter.project));
  if (filter.environment !== undefined) conds.push(eq(resourceLedger.environment, filter.environment));
  const rows = db.select().from(resourceLedger).where(conds.length ? and(...conds) : undefined).all();
  if (rows.length === 0) return [];
  const segments = db
    .select()
    .from(resourceLedgerSegments)
    .where(inArray(resourceLedgerSegments.ledgerId, rows.map((r) => r.id)))
    .all();
  return rows.map((r) => ({
    ...r,
    segments: segments
      .filter((s) => s.ledgerId === r.id)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()),
  }));
}

export function insertResource(
  db: WorkspaceDb,
  row: Omit<LedgerRow, 'id'>,
  firstSegment: { startsAt: Date; priceKey: string | null; quantity: number }
): string {
  const id = randomUUID();
  db.transaction((tx) => {
    tx.insert(resourceLedger).values({ ...row, id }).run();
    tx.insert(resourceLedgerSegments)
      .values({ id: randomUUID(), ledgerId: id, ...firstSegment, endsAt: null })
      .run();
  });
  return id;
}

function endOpenSegment(tx: Pick<WorkspaceDb, 'update'>, ledgerId: string, at: Date): void {
  tx.update(resourceLedgerSegments)
    .set({ endsAt: at })
    .where(and(eq(resourceLedgerSegments.ledgerId, ledgerId), isNull(resourceLedgerSegments.endsAt)))
    .run();
}

export function closeResource(db: WorkspaceDb, ledgerId: string, at: Date): void {
  db.transaction((tx) => {
    tx.update(resourceLedger).set({ destroyedAt: at }).where(eq(resourceLedger.id, ledgerId)).run();
    endOpenSegment(tx, ledgerId, at);
  });
}

export function changeSegment(
  db: WorkspaceDb,
  ledgerId: string,
  at: Date,
  priceKey: string | null,
  quantity: number
): void {
  db.transaction((tx) => {
    endOpenSegment(tx, ledgerId, at);
    tx.insert(resourceLedgerSegments)
      .values({ id: randomUUID(), ledgerId, startsAt: at, endsAt: null, priceKey, quantity })
      .run();
  });
}

/**
 * Records `account` on the rows of one project, environment and provider that have none.
 * Rows that already name an account keep it. Returns how many rows were updated.
 */
export function stampAccount(
  db: WorkspaceDb,
  project: string,
  environment: string,
  provider: string,
  account: string
): number {
  return db.transaction((tx) =>
    tx
      .update(resourceLedger)
      .set({ account })
      .where(
        and(
          eq(resourceLedger.project, project),
          eq(resourceLedger.environment, environment),
          eq(resourceLedger.provider, provider),
          isNull(resourceLedger.account)
        )
      )
      .run().changes
  );
}

export function markBackfilled(db: WorkspaceDb, project: string, environment: string): void {
  db.insert(costBackfills)
    .values({ project, environment, ranAt: new Date() })
    .onConflictDoNothing()
    .run();
}

export function hasBackfilled(db: WorkspaceDb, project: string, environment: string): boolean {
  return (
    db
      .select()
      .from(costBackfills)
      .where(and(eq(costBackfills.project, project), eq(costBackfills.environment, environment)))
      .get() !== undefined
  );
}

export function getOpenSegment(db: WorkspaceDb, ledgerId: string): SegmentRow | undefined {
  return db
    .select()
    .from(resourceLedgerSegments)
    .where(and(eq(resourceLedgerSegments.ledgerId, ledgerId), isNull(resourceLedgerSegments.endsAt)))
    .get();
}

/** Most recently closed row for a provider resource, if any. */
export function findClosedRow(
  db: WorkspaceDb,
  provider: string,
  resourceType: string,
  remoteId: string
): LedgerRow | undefined {
  return db
    .select()
    .from(resourceLedger)
    .where(
      and(
        eq(resourceLedger.provider, provider),
        eq(resourceLedger.resourceType, resourceType),
        eq(resourceLedger.remoteId, remoteId),
        isNotNull(resourceLedger.destroyedAt)
      )
    )
    .orderBy(desc(resourceLedger.destroyedAt))
    .limit(1)
    .get();
}

/** Clears destroyed_at on a closed row and opens a new segment at `at`. */
export function reopenResource(
  db: WorkspaceDb,
  ledgerId: string,
  at: Date,
  priceKey: string | null,
  quantity: number
): void {
  db.transaction((tx) => {
    tx.update(resourceLedger).set({ destroyedAt: null }).where(eq(resourceLedger.id, ledgerId)).run();
    endOpenSegment(tx, ledgerId, at);
    tx.insert(resourceLedgerSegments)
      .values({ id: randomUUID(), ledgerId, startsAt: at, endsAt: null, priceKey, quantity })
      .run();
  });
}
