import { and, eq } from 'drizzle-orm';
import { db } from './connection';
import { terraformRemoteIds } from './schema';
import { generateId } from '../utils/id';

export type RemoteIdSource = 'api' | 'state' | 'manual';

export async function loadRemoteIdMap(
  projectId: string,
  environmentId: string,
  provider: string
): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(terraformRemoteIds)
    .where(
      and(
        eq(terraformRemoteIds.projectId, projectId),
        eq(terraformRemoteIds.environmentId, environmentId),
        eq(terraformRemoteIds.provider, provider)
      )
    );
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.terraformAddress] = r.remoteId;
  }
  return map;
}

/** Replace all stored IDs for a deployment (atomic-ish: delete then insert). */
export async function replaceTerraformRemoteIds(
  projectId: string,
  environmentId: string,
  provider: string,
  entries: { terraformAddress: string; remoteId: string; source: RemoteIdSource }[]
): Promise<void> {
  await db
    .delete(terraformRemoteIds)
    .where(
      and(
        eq(terraformRemoteIds.projectId, projectId),
        eq(terraformRemoteIds.environmentId, environmentId),
        eq(terraformRemoteIds.provider, provider)
      )
    );

  if (entries.length === 0) return;

  const now = new Date();
  await db.insert(terraformRemoteIds).values(
    entries.map((e) => ({
      id: generateId(),
      projectId,
      environmentId,
      provider,
      terraformAddress: e.terraformAddress,
      remoteId: e.remoteId,
      source: e.source,
      updatedAt: now
    }))
  );
}
