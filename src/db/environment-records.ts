import { and, eq } from 'drizzle-orm';
import { db } from './connection';
import { environments } from './schema';
import { generateId } from '../utils/id';

type EnvironmentDb = Pick<typeof db, 'select' | 'insert'>;

/**
 * Id of the project's environment row, inserting it when missing. Any environment name is
 * valid, and on a first deploy `.boundary/<env>/` (which project discovery registers
 * environments from) doesn't exist yet.
 */
export async function findOrCreateEnvironmentId(
  projectId: string,
  name: string,
  database: EnvironmentDb = db
): Promise<string> {
  const where = and(eq(environments.name, name), eq(environments.projectId, projectId));
  const existing = await database.select().from(environments).where(where);
  if (existing[0]?.id) {
    return existing[0].id;
  }
  const id = generateId();
  await database.insert(environments).values({
    id,
    projectId,
    name,
    config: JSON.stringify({}),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
}
