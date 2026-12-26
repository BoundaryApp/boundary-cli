import { describe, it, expect, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { findScalewaySshKeyId, stateManagesScalewaySshKey } from '../src/utils/scaleway-ssh-key';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody user@example.com';
const SECRET = 'scw-secret-0000-1111';
const OPTS = { secretKey: SECRET, projectId: 'proj-1' };

const pages = (...bodies: object[]) => {
  const fetchImpl = vi.fn();
  for (const body of bodies) {
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
  }
  return fetchImpl;
};

const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `f${i}`, public_key: `ssh-rsa AAAAfiller${i} x`, disabled: false }));

describe('findScalewaySshKeyId', () => {
  it('returns the id of the project key with the same body, ignoring the comment', async () => {
    const fetchImpl = pages({ ssh_keys: [{ id: 'by-body', public_key: KEY.replace('user@example.com', 'laptop'), disabled: false }] });
    expect(await findScalewaySshKeyId(KEY, OPTS, fetchImpl)).toBe('by-body');
  });

  it('prefers an exact match over a body match', async () => {
    const fetchImpl = pages({
      ssh_keys: [
        { id: 'comment-differs', public_key: KEY.replace(' user@example.com', ''), disabled: false },
        { id: 'exact', public_key: `${KEY}\n`, disabled: false },
      ],
    });
    expect(await findScalewaySshKeyId(KEY, OPTS, fetchImpl)).toBe('exact');
  });

  it('skips disabled keys', async () => {
    const fetchImpl = pages({ ssh_keys: [{ id: 'off', public_key: KEY, disabled: true }] });
    expect(await findScalewaySshKeyId(KEY, OPTS, fetchImpl)).toBeNull();
  });

  it('follows pages until a page has fewer than page_size keys', async () => {
    const fetchImpl = pages({ ssh_keys: filler(100) }, { ssh_keys: [{ id: 'second', public_key: KEY, disabled: false }] });
    expect(await findScalewaySshKeyId(KEY, OPTS, fetchImpl)).toBe('second');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![0]).toContain('page=2');
  });

  it('returns null when no key matches', async () => {
    const fetchImpl = pages({ ssh_keys: filler(3) });
    expect(await findScalewaySshKeyId(KEY, OPTS, fetchImpl)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('throws with the HTTP status, without the secret key, when the API fails', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`{"message":"bad token ${SECRET}"}`, { status: 401 }));
    const err = await findScalewaySshKeyId(KEY, OPTS, fetchImpl).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('HTTP 401');
    expect(err.message).not.toContain(SECRET);
  });

  it('sends X-Auth-Token and filters by project_id', async () => {
    const fetchImpl = pages({ ssh_keys: [] });
    await findScalewaySshKeyId(KEY, OPTS, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.scaleway.com/iam/v1alpha1/ssh-keys?project_id=proj-1&page=1&page_size=100');
    expect(init.headers).toEqual({ 'X-Auth-Token': SECRET });
  });
});

describe('stateManagesScalewaySshKey', () => {
  const withState = async (state: unknown | null) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scw-key-state-'));
    if (state !== null) await fs.writeJson(path.join(dir, 'terraform.tfstate'), state);
    return dir;
  };

  it('is true when this deployment created the key, so a later lookup does not drop it to count 0', async () => {
    const dir = await withState({
      resources: [
        { mode: 'managed', type: 'scaleway_iam_ssh_key', name: 'main', instances: [{ index_key: 0, attributes: { id: 'k-1' } }] },
      ],
    });
    expect(await stateManagesScalewaySshKey(dir)).toBe(true);
  });

  it('is false without state, with an empty key list, or with unreadable state', async () => {
    expect(await stateManagesScalewaySshKey(await withState(null))).toBe(false);
    expect(
      await stateManagesScalewaySshKey(
        await withState({ resources: [{ mode: 'managed', type: 'scaleway_iam_ssh_key', name: 'main', instances: [] }] })
      )
    ).toBe(false);
    const bad = await withState(null);
    await fs.writeFile(path.join(bad, 'terraform.tfstate'), 'not json');
    expect(await stateManagesScalewaySshKey(bad)).toBe(false);
  });
});
