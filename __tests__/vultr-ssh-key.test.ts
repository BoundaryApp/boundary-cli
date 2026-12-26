import { describe, it, expect, vi } from 'vitest';
import { findVultrSshKeyId } from '../src/utils/vultr-ssh-key';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody user@example.com';

const pages = (...bodies: object[]) => {
  const fetchImpl = vi.fn();
  for (const body of bodies) {
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
  }
  return fetchImpl;
};

describe('findVultrSshKeyId', () => {
  it('returns null when the account has no matching key', async () => {
    const fetchImpl = pages({ ssh_keys: [{ id: 'other', ssh_key: 'ssh-ed25519 AAAAdifferent x' }], meta: { links: { next: '' } } });
    expect(await findVultrSshKeyId(KEY, 'API', fetchImpl)).toBeNull();
    expect(fetchImpl.mock.calls[0]![1].headers).toEqual({ Authorization: 'Bearer API' });
  });

  it('prefers an exact match over one that differs only in its comment', async () => {
    const fetchImpl = pages({
      ssh_keys: [
        { id: 'comment-differs', ssh_key: KEY.replace('user@example.com', 'laptop') },
        { id: 'exact', ssh_key: `${KEY}\n` }
      ]
    });
    expect(await findVultrSshKeyId(KEY, 'API', fetchImpl)).toBe('exact');
  });

  it('matches a key uploaded with a different comment', async () => {
    const fetchImpl = pages({ ssh_keys: [{ id: 'by-body', ssh_key: KEY.replace(' user@example.com', '') }] });
    expect(await findVultrSshKeyId(KEY, 'API', fetchImpl)).toBe('by-body');
  });

  it('follows pagination cursors', async () => {
    const fetchImpl = pages(
      { ssh_keys: [{ id: 'a', ssh_key: 'ssh-rsa AAAAx a' }], meta: { links: { next: 'c2' } } },
      { ssh_keys: [{ id: 'b', ssh_key: KEY }], meta: { links: { next: '' } } }
    );
    expect(await findVultrSshKeyId(KEY, 'API', fetchImpl)).toBe('b');
    expect(fetchImpl.mock.calls[1]![0]).toContain('cursor=c2');
  });

  it('throws when the API returns an error', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(findVultrSshKeyId(KEY, 'API', fetchImpl)).rejects.toThrow('HTTP 401');
  });
});
