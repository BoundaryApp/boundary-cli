import {
  changeSegment,
  closeResource,
  findClosedRow,
  getOpenSegment,
  insertResource,
  listOpenRows,
  reopenResource,
} from '../db/resource-ledger';
import type { WorkspaceDb } from '../db/workspace-db';
import type { StateResource } from './state-resources';
import type { CostProvider } from './types';

export interface LedgerOwner {
  project: string;
  environment: string;
  provider: CostProvider;
  account: string | null;
}

export interface SyncResult {
  created: number;
  closed: number;
  resized: number;
}

/**
 * Brings the ledger's open Terraform rows for one project/environment/provider in line
 * with the resources in Terraform state. All changes happen in one transaction.
 */
export function syncLedger(
  db: WorkspaceDb,
  owner: LedgerOwner,
  state: StateResource[],
  now: Date
): SyncResult {
  return db.transaction((tx) => {
    const txDb = tx as unknown as WorkspaceDb;
    const result: SyncResult = { created: 0, closed: 0, resized: 0 };
    const open = listOpenRows(txDb, owner.project, owner.environment, owner.provider, { terraformOnly: true });
    const keyOf = (r: { resourceType: string; remoteId: string }) => `${r.resourceType}:${r.remoteId}`;
    const stateByKey = new Map<string, StateResource>();
    for (const res of state) {
      const key = keyOf(res);
      const prior = stateByKey.get(key);
      if (prior) {
        throw new Error(
          `Duplicate resource ${key} in Terraform state: ${prior.terraformAddress} and ${res.terraformAddress}`
        );
      }
      stateByKey.set(key, res);
    }
    const openByKey = new Map(open.map((r) => [keyOf(r), r]));

    for (const row of open) {
      if (!stateByKey.has(keyOf(row))) {
        closeResource(txDb, row.id, now);
        result.closed++;
      }
    }

    for (const res of stateByKey.values()) {
      const priceKey = res.priceKey;
      const existing = openByKey.get(keyOf(res));
      if (!existing) {
        const closed = findClosedRow(txDb, owner.provider, res.resourceType, res.remoteId);
        if (closed) {
          reopenResource(txDb, closed.id, now, priceKey, res.quantity);
          result.created++;
          continue;
        }
        const startsAt = res.createdAt ?? now;
        insertResource(
          txDb,
          {
            project: owner.project,
            environment: owner.environment,
            provider: owner.provider,
            account: owner.account,
            resourceType: res.resourceType,
            remoteId: res.remoteId,
            terraformAddress: res.terraformAddress,
            name: res.name,
            region: res.region,
            createdAt: startsAt,
            destroyedAt: null,
            source: 'observed',
          },
          { startsAt, priceKey, quantity: res.quantity }
        );
        result.created++;
        continue;
      }
      const seg = getOpenSegment(txDb, existing.id);
      if (!seg || seg.priceKey !== priceKey || seg.quantity !== res.quantity) {
        changeSegment(txDb, existing.id, now, priceKey, res.quantity);
        result.resized++;
      }
    }
    return result;
  });
}
