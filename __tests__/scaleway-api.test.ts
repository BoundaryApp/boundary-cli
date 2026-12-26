import { describe, it, expect, vi } from 'vitest';
import {
  SCALEWAY_ZONES,
  resolveScalewayZone,
  scalewayZoneForTfvars,
  checkScalewayAccess,
  scalewayImageLabelAvailable,
} from '../src/utils/scaleway-api';

const SECRET = 'scw-secret-0000-1111';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('resolveScalewayZone', () => {
  it('defaults to the first zone of the region', () => {
    expect(resolveScalewayZone('fr-par', undefined)).toEqual({ zone: 'fr-par-1' });
    expect(resolveScalewayZone('nl-ams', '')).toEqual({ zone: 'nl-ams-1' });
  });

  it('uses scaleway_zone when it is in the region', () => {
    expect(resolveScalewayZone('fr-par', 'fr-par-2')).toEqual({ zone: 'fr-par-2' });
  });

  it('names both variables when scaleway_region holds a zone', () => {
    expect(resolveScalewayZone('fr-par-1', undefined)).toEqual({
      error: expect.stringMatching(/scaleway_region.*zone.*scaleway_zone/),
    });
  });

  it('refuses a zone outside the region', () => {
    expect(resolveScalewayZone('fr-par', 'nl-ams-1')).toEqual({ error: expect.stringMatching(/not in region fr-par/) });
  });

  it('refuses an unknown region or zone and a missing region', () => {
    expect(resolveScalewayZone('us-east', undefined)).toHaveProperty('error');
    expect(resolveScalewayZone('fr-par', 'fr-par-9')).toHaveProperty('error');
    expect(resolveScalewayZone(undefined, undefined)).toHaveProperty('error');
  });

  it('lists the nine instance zones', () => {
    expect(SCALEWAY_ZONES).toEqual([
      'fr-par-1', 'fr-par-2', 'fr-par-3', 'nl-ams-1', 'nl-ams-2', 'nl-ams-3', 'pl-waw-1', 'pl-waw-2', 'pl-waw-3',
    ]);
  });
});

describe('scalewayZoneForTfvars', () => {
  it('defaults to <region>-1 when scaleway_zone is unset, as deploy and destroy both need a value', () => {
    expect(scalewayZoneForTfvars('fr-par', undefined)).toBe('fr-par-1');
    expect(scalewayZoneForTfvars('nl-ams', 'nl-ams-2')).toBe('nl-ams-2');
  });

  it('throws the zone error instead of writing fr-par-1-1', () => {
    expect(() => scalewayZoneForTfvars('fr-par-1', undefined)).toThrow(/scaleway_region.*scaleway_zone/);
  });
});

describe('checkScalewayAccess', () => {
  const opts = { secretKey: SECRET, projectId: 'proj-1', zone: 'fr-par-1' };

  it('reports a rejected secret key without echoing it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`{"message":"denied ${SECRET}"}`, { status: 401 }));
    const result = await checkScalewayAccess(opts, fetchImpl);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/secret key/i);
    expect(result.message).toMatch(/rejected/i);
    expect(result.message).not.toContain(SECRET);
  });

  it('counts the enabled SSH keys in the project', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ servers: [] }))
      .mockResolvedValueOnce(
        json({
          ssh_keys: [
            { id: 'a', public_key: 'ssh-ed25519 A', disabled: false },
            { id: 'b', public_key: 'ssh-ed25519 B', disabled: false },
            { id: 'c', public_key: 'ssh-ed25519 C', disabled: false },
            { id: 'd', public_key: 'ssh-ed25519 D', disabled: true },
          ],
        })
      );
    expect(await checkScalewayAccess(opts, fetchImpl)).toEqual({ ok: true, sshKeyCount: 3 });
    const [serversUrl, init] = fetchImpl.mock.calls[0]!;
    expect(serversUrl).toBe('https://api.scaleway.com/instance/v1/zones/fr-par-1/servers?project=proj-1&per_page=1');
    expect(init.headers).toEqual({ 'X-Auth-Token': SECRET });
    expect(fetchImpl.mock.calls[1]![0]).toContain('/iam/v1alpha1/ssh-keys?project_id=proj-1');
  });

  it('names the SSH key permission set when IAM refuses to list keys', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ servers: [] }))
      .mockResolvedValueOnce(new Response(`{"message":"denied ${SECRET}"}`, { status: 403 }));
    const result = await checkScalewayAccess(opts, fetchImpl);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/SSHKeysFullAccess/);
    expect(result.message).toContain('proj-1');
    expect(result.message).not.toMatch(/Couldn't reach/);
    expect(result.message).not.toContain(SECRET);
  });

  it('reports a network failure', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    const result = await checkScalewayAccess(opts, fetchImpl);
    expect(result).toEqual({ ok: false, message: expect.stringContaining('ENOTFOUND') });
  });
});

describe('scalewayImageLabelAvailable', () => {
  it('is true when the zone has an SBS image for the label', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ local_images: [{ id: 'img', zone: 'fr-par-1' }], total_count: 1 }));
    expect(await scalewayImageLabelAvailable('ubuntu_noble', 'fr-par-1', fetchImpl)).toBe(true);
    expect(fetchImpl.mock.calls[0]![0]).toBe(
      'https://api.scaleway.com/marketplace/v2/local-images?image_label=ubuntu_noble&zone=fr-par-1&type=instance_sbs'
    );
  });

  it('is false when the list is empty', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ local_images: [], total_count: 0 }));
    expect(await scalewayImageLabelAvailable('ubuntu_noble', 'pl-waw-3', fetchImpl)).toBe(false);
  });

  it('is false when the Marketplace does not know the label', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ message: 'resource is not found', type: 'not_found' }, 404));
    expect(await scalewayImageLabelAvailable('ubuntu_nosuch', 'fr-par-1', fetchImpl)).toBe(false);
  });

  it('throws on other API errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({}, 503));
    await expect(scalewayImageLabelAvailable('ubuntu_noble', 'fr-par-1', fetchImpl)).rejects.toThrow('HTTP 503');
  });
});
