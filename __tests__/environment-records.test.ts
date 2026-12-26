import { describe, it, expect, vi } from 'vitest';
import { findOrCreateEnvironmentId } from '../src/db/environment-records';

function fakeDb(rows: Array<{ id: string }>) {
  const values = vi.fn(async () => undefined);
  const database = {
    select: () => ({ from: () => ({ where: async () => rows }) }),
    insert: vi.fn(() => ({ values })),
  };
  return { database: database as never, insert: database.insert, values };
}

describe('findOrCreateEnvironmentId', () => {
  it('returns the existing row', async () => {
    const { database, insert } = fakeDb([{ id: 'env-1' }]);
    await expect(findOrCreateEnvironmentId('proj-1', 'staging', database)).resolves.toBe('env-1');
    expect(insert).not.toHaveBeenCalled();
  });

  it('inserts a row for an environment deployed for the first time', async () => {
    const { database, values } = fakeDb([]);
    const id = await findOrCreateEnvironmentId('proj-1', 'e2e', database);
    expect(id).toMatch(/\S/);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ id, projectId: 'proj-1', name: 'e2e', config: '{}' })
    );
  });
});
