import { describe, it, expect, vi } from 'vitest';
import {
  vultrSnapshotClient,
  hetznerSnapshotClient,
  digitalOceanSnapshotClient,
  scalewaySnapshotClient,
  waitForSnapshot,
  SnapshotError,
  SnapshotTimeoutError,
  DEFAULT_SNAPSHOT_TIMEOUT_MINUTES,
  parseSnapshotTimeout,
  type FetchLike
} from '../src/providers/snapshots';

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];
  const fn: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers['Authorization'] ?? (headers['X-Auth-Token'] ? `X-Auth-Token ${headers['X-Auth-Token']}` : undefined),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {})
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    const status = next.status ?? 200;
    return new Response(next.body === null ? null : JSON.stringify(next.body), { status });
  });
  return { fn, calls };
}

describe('vultrSnapshotClient', () => {
  it('creates, polls and deletes a snapshot', async () => {
    const { fn, calls } = fakeFetch([
      { status: 201, body: { snapshot: { id: 'snap-1', status: 'pending' } } },
      { body: { snapshot: { id: 'snap-1', status: 'pending' } } },
      { body: { snapshot: { id: 'snap-1', status: 'complete' } } },
      { status: 204, body: null }
    ]);
    const client = vultrSnapshotClient('tok', fn);
    expect(await client.create('inst-9', 'before resize')).toBe('snap-1');
    expect(await client.isAvailable('snap-1')).toBe(false);
    expect(await client.isAvailable('snap-1')).toBe(true);
    await client.delete('snap-1');

    expect(calls[0]).toEqual({
      url: 'https://api.vultr.com/v2/snapshots',
      method: 'POST',
      auth: 'Bearer tok',
      body: { instance_id: 'inst-9', description: 'before resize' }
    });
    expect(calls[3]?.method).toBe('DELETE');
    expect(calls[3]?.url).toBe('https://api.vultr.com/v2/snapshots/snap-1');
  });

  it('treats deleting a snapshot that is already gone as done', async () => {
    const { fn } = fakeFetch([{ status: 404, body: { error: 'Invalid snapshot ID' } }]);
    await expect(vultrSnapshotClient('t', fn).delete('snap-1')).resolves.toBeUndefined();
  });

  it('reports API errors with the status code', async () => {
    const { fn } = fakeFetch([{ status: 401, body: { error: 'Invalid API token.' } }]);
    await expect(vultrSnapshotClient('bad', fn).create('i', 'd')).rejects.toThrow(/HTTP 401/);
  });
});

describe('scalewaySnapshotClient', () => {
  const SERVER = '11111111-2222-3333-4444-555555555555';
  const ROOT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  // GET /instance/v1/zones/{zone}/servers/{id}: server.volumes is a map keyed "0", "1", …; the
  // boot volume is "0" (scaleway-sdk-go instance/v1 VolumeServer {id, volume_type, boot}).
  const serverBody = {
    server: {
      id: SERVER,
      project: 'proj-1',
      volumes: {
        '0': { id: ROOT, volume_type: 'sbs_volume', boot: true },
        '1': { id: 'data-vol', volume_type: 'sbs_volume', boot: false }
      }
    }
  };

  it('snapshots the root volume through the Block API, polls it and deletes it', async () => {
    const { fn, calls } = fakeFetch([
      { body: serverBody },
      { body: { id: 'snap-1', status: 'creating' } },
      { body: { id: 'snap-1', status: 'creating' } },
      { body: { id: 'snap-1', status: 'available' } },
      { status: 204, body: null }
    ]);
    const client = scalewaySnapshotClient('secret', 'fr-par-1', fn);
    expect(await client.create(`fr-par-1/${SERVER}`, 'before resize')).toBe('snap-1');
    expect(await client.isAvailable('snap-1')).toBe(false);
    expect(await client.isAvailable('snap-1')).toBe(true);
    await client.delete('snap-1');

    expect(calls[0]).toEqual({
      url: `https://api.scaleway.com/instance/v1/zones/fr-par-1/servers/${SERVER}`,
      method: 'GET',
      auth: 'X-Auth-Token secret'
    });
    expect(calls[1]).toEqual({
      url: 'https://api.scaleway.com/block/v1/zones/fr-par-1/snapshots',
      method: 'POST',
      auth: 'X-Auth-Token secret',
      body: { volume_id: ROOT, name: 'before resize', project_id: 'proj-1' }
    });
    expect(calls[2]?.url).toBe('https://api.scaleway.com/block/v1/zones/fr-par-1/snapshots/snap-1');
    expect(calls[4]).toMatchObject({
      url: 'https://api.scaleway.com/block/v1/zones/fr-par-1/snapshots/snap-1',
      method: 'DELETE'
    });
  });

  it('accepts a bare server id', async () => {
    const { fn, calls } = fakeFetch([{ body: serverBody }, { body: { id: 'snap-2', status: 'creating' } }]);
    expect(await scalewaySnapshotClient('s', 'nl-ams-1', fn).create(SERVER, 'd')).toBe('snap-2');
    expect(calls[0]?.url).toBe(`https://api.scaleway.com/instance/v1/zones/nl-ams-1/servers/${SERVER}`);
  });

  it('throws on a snapshot in error', async () => {
    const { fn } = fakeFetch([{ body: { id: 'snap-1', status: 'error' } }]);
    await expect(scalewaySnapshotClient('s', 'fr-par-1', fn).isAvailable('snap-1')).rejects.toBeInstanceOf(SnapshotError);
  });

  it('treats deleting a snapshot that is already gone as done', async () => {
    const { fn } = fakeFetch([{ status: 404, body: { type: 'not_found' } }]);
    await expect(scalewaySnapshotClient('s', 'fr-par-1', fn).delete('snap-1')).resolves.toBeUndefined();
  });

  it('keeps the secret key out of API errors', async () => {
    const { fn } = fakeFetch([{ status: 403, body: { message: 'denied for token sekrit-123' } }]);
    const err = await scalewaySnapshotClient('sekrit-123', 'fr-par-1', fn).create(SERVER, 'd').catch((e) => e as Error);
    expect(err.message).toMatch(/HTTP 403/);
    expect(err.message).not.toContain('sekrit-123');
  });
});

describe('hetznerSnapshotClient', () => {
  it('creates a snapshot image and treats unavailable as a failure', async () => {
    const { fn, calls } = fakeFetch([
      { status: 201, body: { image: { id: 77 }, action: { id: 1, status: 'running' } } },
      { body: { image: { id: 77, status: 'creating' } } },
      { body: { image: { id: 77, status: 'unavailable' } } }
    ]);
    const client = hetznerSnapshotClient('tok', fn);
    expect(await client.create('123', 'pre-migrate')).toBe('77');
    expect(calls[0]?.url).toBe('https://api.hetzner.cloud/v1/servers/123/actions/create_image');
    expect(calls[0]?.body).toEqual({ type: 'snapshot', description: 'pre-migrate' });
    expect(await client.isAvailable('77')).toBe(false);
    await expect(client.isAvailable('77')).rejects.toBeInstanceOf(SnapshotError);
  });
});

describe('digitalOceanSnapshotClient', () => {
  it('tracks the action, then resolves the snapshot id by name', async () => {
    const { fn, calls } = fakeFetch([
      { status: 201, body: { action: { id: 555, status: 'in-progress' } } },
      { body: { action: { id: 555, status: 'completed' } } },
      { body: { snapshots: [{ id: '9001', name: 'pre-migrate-x' }] } }
    ]);
    const client = digitalOceanSnapshotClient('tok', fn);
    const pending = await client.create('42', 'pre-migrate-x');
    expect(pending).toBe('action:555:42:pre-migrate-x');
    expect(await client.isAvailable(pending)).toBe(true);
    expect(await client.resolveId(pending)).toBe('9001');
    expect(calls[2]?.url).toBe('https://api.digitalocean.com/v2/droplets/42/snapshots?per_page=200');
    expect(await client.resolveId('9001')).toBe('9001');
  });
});

describe('waitForSnapshot', () => {
  it('polls until available', async () => {
    const isAvailable = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await waitForSnapshot({ create: vi.fn(), delete: vi.fn(), isAvailable }, 's', { intervalMs: 1 });
    expect(isAvailable).toHaveBeenCalledTimes(2);
  });

  it('gives up after the timeout, saying the snapshot is still running and how to wait longer', async () => {
    const isAvailable = vi.fn().mockResolvedValue(false);
    const err = await waitForSnapshot({ create: vi.fn(), delete: vi.fn(), isAvailable }, 's', { intervalMs: 1, timeoutMs: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(SnapshotTimeoutError);
    expect(err).toBeInstanceOf(SnapshotError);
    expect(err.message).toMatch(/still in progress at the provider/);
    expect(err.message).toMatch(/--resume waits for the same snapshot/);
    expect(err.message).toMatch(/--snapshot-timeout <minutes>/);
  });

  it('defaults to 30 minutes', () => {
    expect(DEFAULT_SNAPSHOT_TIMEOUT_MINUTES).toBe(30);
  });
});

describe('parseSnapshotTimeout', () => {
  it('accepts a whole number of minutes', () => {
    expect(parseSnapshotTimeout('120')).toBe(120);
    expect(parseSnapshotTimeout(' 45 ')).toBe(45);
  });

  it.each(['0', '-5', '1.5', 'abc', '', '90m'])('refuses %j', (v) => {
    expect(() => parseSnapshotTimeout(v)).toThrow(/--snapshot-timeout takes a whole number of minutes/);
  });
});

describe('snapshot list', () => {
  it('follows Vultr cursors and converts bytes to GB', async () => {
    const { fn, calls } = fakeFetch([
      { body: { snapshots: [{ id: 's1', description: 'one', date_created: '2026-01-01', size: 2 * 1024 ** 3, status: 'complete' }], meta: { links: { next: 'c2' } } } },
      { body: { snapshots: [{ id: 's2', description: 'two', status: 'pending', size: 0 }], meta: { links: { next: '' } } } },
    ]);
    const list = await vultrSnapshotClient('tok', fn).list();
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.vultr.com/v2/snapshots?per_page=500',
      'https://api.vultr.com/v2/snapshots?per_page=500&cursor=c2',
    ]);
    expect(list).toEqual([
      { id: 's1', name: 'one', createdAt: '2026-01-01', sizeGb: 2, region: null, status: 'complete', source: null },
      { id: 's2', name: 'two', createdAt: null, sizeGb: null, region: null, status: 'pending', source: null },
    ]);
  });

  it('lists Hetzner snapshot images only, page by page', async () => {
    const { fn, calls } = fakeFetch([
      { body: { images: [{ id: 7, description: 'pre', created: '2026-02-01', image_size: 1.234, status: 'available', created_from: { id: 1, name: 'web-1' } }], meta: { pagination: { next_page: 2 } } } },
      { body: { images: [], meta: { pagination: { next_page: null } } } },
    ]);
    const list = await hetznerSnapshotClient('tok', fn).list();
    expect(calls[0]?.url).toBe('https://api.hetzner.cloud/v1/images?type=snapshot&per_page=50&page=1');
    expect(calls[1]?.url).toBe('https://api.hetzner.cloud/v1/images?type=snapshot&per_page=50&page=2');
    expect(list).toEqual([{ id: '7', name: 'pre', createdAt: '2026-02-01', sizeGb: 1.23, region: null, status: 'available', source: 'web-1' }]);
  });

  it('lists DigitalOcean droplet and volume snapshots', async () => {
    const { fn } = fakeFetch([
      {
        body: {
          snapshots: [
            { id: '101', name: 'd', created_at: '2026-03-01', size_gigabytes: 3.5, regions: ['nyc3'], resource_type: 'droplet', resource_id: '9' },
            { id: '102', name: 'v', regions: [], resource_type: 'volume', resource_id: 'vol' },
          ],
          links: {},
        },
      },
    ]);
    expect(await digitalOceanSnapshotClient('tok', fn).list()).toEqual([
      { id: '101', name: 'd', createdAt: '2026-03-01', sizeGb: 3.5, region: 'nyc3', status: null, source: 'droplet 9' },
      { id: '102', name: 'v', createdAt: null, sizeGb: null, region: null, status: null, source: 'volume vol' },
    ]);
  });

  it('lists Scaleway Block snapshots until total_count', async () => {
    const { fn, calls } = fakeFetch([
      { body: { snapshots: [{ id: 'b1', name: 'root', size: 10 * 1024 ** 3, status: 'available', zone: 'fr-par-1', parent_volume: { name: 'vol-root' } }], total_count: 1 } },
    ]);
    const list = await scalewaySnapshotClient('key', 'fr-par-1', fn).list();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.auth).toBe('X-Auth-Token key');
    expect(list).toEqual([{ id: 'b1', name: 'root', createdAt: null, sizeGb: 10, region: 'fr-par-1', status: 'available', source: 'vol-root' }]);
  });
});
