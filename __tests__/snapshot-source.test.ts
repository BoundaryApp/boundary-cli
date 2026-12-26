import { describe, it, expect, vi } from 'vitest';
import { sshFingerprint, digitalOceanSnapshotSource, hetznerSnapshotSource, vultrSnapshotSource, snapshotSourceClientFor, SNAPSHOT_PROVIDERS, RESOURCE_PREFIX } from '../src/providers/snapshot-source';
import type { FetchLike } from '../src/providers/snapshots';

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  const fn: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    return new Response(next.body === null ? null : JSON.stringify(next.body), { status: next.status ?? 200 });
  });
  return { fn, calls };
}

const snap = (over: object = {}) => ({
  provider: 'digitalocean' as const, id: '55', name: 's', regions: ['nyc3'], bytes: 1, minDiskGb: 25,
  arch: null, available: true, providerState: 'available', createdAt: null, ...over
});

describe('digitalOceanSnapshotSource', () => {
  it('lists droplet snapshots with min disk, size and regions', async () => {
    const { fn, calls } = fakeFetch([
      { body: { snapshots: [{ id: 55, name: 'book-event-alerts-ubuntu-1569880759596', regions: ['nyc3'], min_disk_size: 25, size_gigabytes: 3.2, created_at: '2019-09-30T21:59:19Z' }], links: {} } }
    ]);
    const list = await digitalOceanSnapshotSource('tok', fn).listSnapshots();
    expect(calls[0]?.url).toContain('https://api.digitalocean.com/v2/snapshots?resource_type=droplet');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      provider: 'digitalocean', id: '55', name: 'book-event-alerts-ubuntu-1569880759596', minDiskGb: 25,
      regions: ['nyc3'], bytes: 3.2 * 1024 ** 3, available: true, createdAt: '2019-09-30T21:59:19Z'
    });
  });

  it('follows pages of snapshots', async () => {
    const { fn, calls } = fakeFetch([
      { body: { snapshots: [{ id: 1, name: 'a', regions: [], min_disk_size: 1, size_gigabytes: 1 }], links: { pages: { next: 'x' } } } },
      { body: { snapshots: [{ id: 2, name: 'b', regions: [], min_disk_size: 1, size_gigabytes: 1 }], links: {} } }
    ]);
    const list = await digitalOceanSnapshotSource('tok', fn).listSnapshots();
    expect(list.map((s) => s.id)).toEqual(['1', '2']);
    expect(calls[1]?.url).toContain('page=2');
  });

  const sizes = {
    sizes: [
      { slug: 's-1vcpu-512mb-10gb', disk: 10, price_hourly: 0.00595, price_monthly: 4, regions: ['nyc3'], available: true },
      { slug: 's-1vcpu-1gb', disk: 25, price_hourly: 0.00893, price_monthly: 6, regions: ['nyc3'], available: true },
      { slug: 's-1vcpu-1gb-fra', disk: 25, price_hourly: 0.001, price_monthly: 1, regions: ['fra1'], available: true },
      { slug: 's-1vcpu-1gb-off', disk: 25, price_hourly: 0.002, price_monthly: 2, regions: ['nyc3'], available: false },
      { slug: 's-2vcpu-2gb', disk: 60, price_hourly: 0.01786, price_monthly: 12, regions: ['nyc3'], available: true }
    ],
    links: {}
  };

  it('cheapest plan fits the disk in the region', async () => {
    const { fn } = fakeFetch([{ body: sizes }]);
    const plan = await digitalOceanSnapshotSource('tok', fn).cheapestPlan(snap(), 'nyc3');
    expect(plan).toEqual({ slug: 's-1vcpu-1gb', region: 'nyc3', diskGb: 25, hourly: 0.00893, monthly: 6 });
  });

  it('returns null when no plan is big enough', async () => {
    const { fn } = fakeFetch([{ body: sizes }]);
    expect(await digitalOceanSnapshotSource('tok', fn).cheapestPlan(snap({ minDiskGb: 5000 }), 'nyc3')).toBeNull();
  });

  it('creates the tag, then a firewall that blocks outbound', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { tag: { name: 'boundary-snapshot-abcd1234' } } }, { status: 202, body: { firewall: { id: 'fw-1' } } }]);
    const id = await digitalOceanSnapshotSource('tok', fn).createFirewall('boundary-snapshot-abcd1234');
    expect(id).toBe('fw-1');
    expect(calls[0]).toMatchObject({ url: 'https://api.digitalocean.com/v2/tags', method: 'POST', body: { name: 'boundary-snapshot-abcd1234' } });
    expect(calls[1]?.url).toBe('https://api.digitalocean.com/v2/firewalls');
    expect(calls[1]?.method).toBe('POST');
    expect(calls[1]?.body).toMatchObject({
      name: 'boundary-snapshot-abcd1234',
      inbound_rules: [{ protocol: 'tcp', ports: '22', sources: { addresses: ['0.0.0.0/0', '::/0'] } }],
      outbound_rules: [],
      tags: ['boundary-snapshot-abcd1234']
    });
  });

  it('a tag that already exists is fine, any other tag failure stops the firewall', async () => {
    const ok = fakeFetch([{ status: 422, body: { id: 'unprocessable_entity', message: 'tag already exists' } }, { body: { firewall: { id: 'fw-2' } } }]);
    expect(await digitalOceanSnapshotSource('tok', ok.fn).createFirewall('boundary-snapshot-abcd1234')).toBe('fw-2');
    const bad = fakeFetch([{ status: 401, body: { id: 'unauthorized' } }]);
    await expect(digitalOceanSnapshotSource('tok', bad.fn).createFirewall('boundary-snapshot-abcd1234')).rejects.toThrow(/HTTP 401/);
    expect(bad.calls).toHaveLength(1);
  });

  it('deleting the firewall deletes its tag, from memory or from a lookup, and tolerates 404', async () => {
    const name = 'boundary-snapshot-abcd1234';
    const mine = fakeFetch([{ body: {} }, { body: { firewall: { id: 'fw-1' } } }, { status: 204, body: null }, { status: 404, body: {} }]);
    const c = digitalOceanSnapshotSource('tok', mine.fn);
    await c.createFirewall(name);
    await c.deleteFirewall('fw-1');
    expect(mine.calls.slice(2).map((x) => `${x.method} ${x.url.replace('https://api.digitalocean.com/v2', '')}`)).toEqual([
      'DELETE /firewalls/fw-1', `DELETE /tags/${name}`
    ]);
    const old = fakeFetch([{ body: { firewall: { id: 'fw-9', name: 'boundary-snapshot-ffff0000' } } }, { status: 204, body: null }, { status: 204, body: null }]);
    await digitalOceanSnapshotSource('tok', old.fn).deleteFirewall('fw-9');
    expect(old.calls.map((x) => `${x.method} ${x.url.replace('https://api.digitalocean.com/v2', '')}`)).toEqual([
      'GET /firewalls/fw-9', 'DELETE /firewalls/fw-9', 'DELETE /tags/boundary-snapshot-ffff0000'
    ]);
  });

  it('plan prices are numbers, and null when the size has none', async () => {
    const { fn } = fakeFetch([{ body: { sizes: [{ slug: 'a', disk: 25, price_hourly: '0.01', price_monthly: '', regions: ['nyc3'] }], links: {} } }]);
    expect(await digitalOceanSnapshotSource('tok', fn).cheapestPlan(snap(), 'nyc3')).toEqual({ slug: 'a', region: 'nyc3', diskGb: 25, hourly: 0.01, monthly: null });
  });

  it('registers an ssh key and returns its id', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { ssh_key: { id: 77 } } }]);
    expect(await digitalOceanSnapshotSource('tok', fn).createSshKey('k', 'ssh-ed25519 AAAA')).toBe('77');
    expect(calls[0]?.body).toEqual({ name: 'k', public_key: 'ssh-ed25519 AAAA' });
  });

  it('server boots from the snapshot behind the tag', async () => {
    const { fn, calls } = fakeFetch([{ status: 202, body: { droplet: { id: 900, networks: { v4: [{ type: 'public', ip_address: '1.2.3.4' }] } } } }]);
    const created = await digitalOceanSnapshotSource('tok', fn).createServer({
      name: 'boundary-snapshot-abcd1234', snapshot: snap(),
      plan: { slug: 's-1vcpu-1gb', region: 'nyc3', diskGb: 25, hourly: 0.00893, monthly: 6 },
      sshKeyId: '77', firewallId: 'fw-1', userData: '#cloud-config'
    });
    expect(created).toEqual({ id: '900', addresses: ['1.2.3.4'] });
    expect(calls[0]?.url).toBe('https://api.digitalocean.com/v2/droplets');
    expect(calls[0]?.body).toMatchObject({
      name: 'boundary-snapshot-abcd1234', region: 'nyc3', size: 's-1vcpu-1gb', image: 55,
      ssh_keys: [77], user_data: '#cloud-config'
    });
    expect(calls[0]?.body.tags).toContain('boundary-snapshot-abcd1234');
  });

  it('reads the public address once the droplet has one', async () => {
    const { fn } = fakeFetch([
      { body: { droplet: { id: 900, networks: { v4: [] } } } },
      { body: { droplet: { id: 900, networks: { v4: [{ type: 'private', ip_address: '10.0.0.2' }, { type: 'public', ip_address: '1.2.3.4' }] } } } }
    ]);
    expect(await digitalOceanSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('900')).toBe('1.2.3.4');
  });

  it('deletes tolerate 404', async () => {
    // The firewall delete is preceded by a lookup of its name, for the tag.
    const { fn, calls } = fakeFetch(Array.from({ length: 5 }, () => ({ status: 404, body: { id: 'not_found' } })));
    const c = digitalOceanSnapshotSource('tok', fn);
    await expect(c.deleteServer('1')).resolves.toBeUndefined();
    await expect(c.deleteFirewall('2')).resolves.toBeUndefined();
    await expect(c.deleteSshKey('3')).resolves.toBeUndefined();
    await expect(c.deleteSnapshot('4')).resolves.toBeUndefined();
    expect(calls.map((x) => `${x.method} ${x.url.replace('https://api.digitalocean.com/v2', '')}`)).toEqual([
      'DELETE /droplets/1', 'GET /firewalls/2', 'DELETE /firewalls/2', 'DELETE /account/keys/3', 'DELETE /snapshots/4'
    ]);
  });

  it('leftovers match the prefix', async () => {
    const { fn } = fakeFetch([
      { body: { droplets: [{ id: 1, name: `${RESOURCE_PREFIX}aaaa` }, { id: 2, name: 'web-1' }], links: {} } },
      { body: { firewalls: [{ id: 'f1', name: `${RESOURCE_PREFIX}aaaa` }, { id: 'f2', name: 'web' }], links: {} } },
      { body: { ssh_keys: [{ id: 3, name: `${RESOURCE_PREFIX}aaaa` }, { id: 4, name: 'me' }], links: {} } }
    ]);
    expect(await digitalOceanSnapshotSource('tok', fn).listLeftovers()).toEqual([
      { kind: 'server', id: '1', name: `${RESOURCE_PREFIX}aaaa` },
      { kind: 'firewall', id: 'f1', name: `${RESOURCE_PREFIX}aaaa` },
      { kind: 'sshKey', id: '3', name: `${RESOURCE_PREFIX}aaaa` }
    ]);
  });
});


describe('digitalOceanSnapshotSource parked fixes', () => {
  it('cheapest plan skips a plan whose price is missing or not a number', async () => {
    const { fn } = fakeFetch([{ body: { sizes: [
      { slug: 'no-price', disk: 25, price_monthly: 1, regions: ['nyc3'], available: true },
      { slug: 'null-price', disk: 25, price_hourly: null, price_monthly: 0, regions: ['nyc3'], available: true },
      { slug: 'nan-price', disk: 25, price_hourly: 'free', price_monthly: 1, regions: ['nyc3'], available: true },
      { slug: 'real', disk: 25, price_hourly: 0.01, price_monthly: 7, regions: ['nyc3'], available: true }
    ], links: {} } }]);
    const plan = await digitalOceanSnapshotSource('tok', fn).cheapestPlan(snap(), 'nyc3');
    expect(plan?.slug).toBe('real');
  });

  it('keeps polling after a 5xx or a network error', async () => {
    const calls: string[] = [];
    let n = 0;
    const fn: FetchLike = vi.fn(async (url: string) => {
      calls.push(url);
      n++;
      if (n === 1) throw new Error('socket hang up');
      if (n === 2) return new Response('bad gateway', { status: 502 });
      return new Response(JSON.stringify({ droplet: { networks: { v4: [{ type: 'public', ip_address: '1.2.3.4' }] } } }), { status: 200 });
    });
    expect(await digitalOceanSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('900')).toBe('1.2.3.4');
    expect(calls).toHaveLength(3);
  });

  it('fails at once on a 404 while reading the address', async () => {
    const { fn, calls } = fakeFetch([{ status: 404, body: { id: 'not_found' } }]);
    await expect(digitalOceanSnapshotSource('tok', fn, { pollMs: 0, maxPolls: 5 }).serverAddress('900')).rejects.toThrow(/HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  it('throws the last error when every attempt fails transiently', async () => {
    const { fn, calls } = fakeFetch(Array.from({ length: 3 }, () => ({ status: 503, body: 'down' })));
    await expect(digitalOceanSnapshotSource('tok', fn, { pollMs: 0, maxPolls: 3 }).serverAddress('900')).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(3);
  });
});

const GBN = 1024 ** 3;
const hSnap = (over: object = {}) => snap({ provider: 'hetzner', id: '42', regions: [], minDiskGb: 40, arch: 'x86', ...over });
const hPlan = { slug: 'cx22', region: 'nbg1', diskGb: 40, hourly: 0.0059, monthly: 3.79 };

describe('hetznerSnapshotSource', () => {
  it('lists snapshot images with disk, size and architecture', async () => {
    const { fn, calls } = fakeFetch([{ body: { images: [
      { id: 42, description: 'old-box', image_size: 2.5, disk_size: 40, architecture: 'x86', status: 'available', created: '2024-01-02T03:04:05Z' },
      { id: 43, description: 'arm-box', image_size: null, disk_size: 80, architecture: 'arm', status: 'creating', created: '2024-02-02T00:00:00Z' }
    ], meta: { pagination: { next_page: null } } } }]);
    const list = await hetznerSnapshotSource('tok', fn).listSnapshots();
    expect(calls[0]?.url).toContain('https://api.hetzner.cloud/v1/images?type=snapshot');
    expect(list[0]).toEqual({
      provider: 'hetzner', id: '42', name: 'old-box', regions: [], bytes: 2.5 * GBN, minDiskGb: 40, arch: 'x86',
      available: true, providerState: 'available', createdAt: '2024-01-02T03:04:05Z'
    });
    expect(list[1]).toMatchObject({ id: '43', arch: 'arm', available: false, providerState: 'creating', bytes: 0 });
  });

  it('follows pages', async () => {
    const { fn, calls } = fakeFetch([
      { body: { images: [{ id: 1, status: 'available' }], meta: { pagination: { next_page: 2 } } } },
      { body: { images: [{ id: 2, status: 'available' }], meta: { pagination: { next_page: null } } } }
    ]);
    expect((await hetznerSnapshotSource('tok', fn).listSnapshots()).map((s) => s.id)).toEqual(['1', '2']);
    expect(calls[1]?.url).toContain('page=2');
  });

  const price = (loc: string, h: string, m = '4.00') => ({ location: loc, price_hourly: { gross: h }, price_monthly: { gross: m } });
  const types = { server_types: [
    { name: 'cx11', disk: 20, architecture: 'x86', deprecated: false, prices: [price('nbg1', '0.0010')] },
    { name: 'cx32', disk: 80, architecture: 'x86', deprecated: false, prices: [price('nbg1', '0.0090', '6.00')] },
    { name: 'cx22', disk: 40, architecture: 'x86', deprecated: false, prices: [price('nbg1', '0.0059', '3.79'), price('hel1', '0.0001')] },
    { name: 'cx21-old', disk: 40, architecture: 'x86', deprecated: true, prices: [price('nbg1', '0.0002')] },
    { name: 'cax11', disk: 40, architecture: 'arm', deprecated: false, prices: [price('nbg1', '0.0003')] },
    { name: 'cx-nan', disk: 40, architecture: 'x86', deprecated: false, prices: [price('nbg1', 'n/a')] },
    { name: 'cx-elsewhere', disk: 40, architecture: 'x86', deprecated: false, prices: [price('fsn1', '0.0004')] }
  ], meta: { pagination: { next_page: null } } };

  it('cheapest plan matches arch, skips deprecated and unpriced types, and reads the price for the location', async () => {
    const { fn, calls } = fakeFetch([{ body: types }]);
    const plan = await hetznerSnapshotSource('tok', fn).cheapestPlan(hSnap(), 'nbg1');
    expect(calls[0]?.url).toContain('https://api.hetzner.cloud/v1/server_types');
    expect(plan).toEqual({ slug: 'cx22', region: 'nbg1', diskGb: 40, hourly: 0.0059, monthly: 3.79 });
  });

  it('cheapest plan for an arm snapshot picks the arm type', async () => {
    const { fn } = fakeFetch([{ body: types }]);
    expect((await hetznerSnapshotSource('tok', fn).cheapestPlan(hSnap({ arch: 'arm' }), 'nbg1'))?.slug).toBe('cax11');
  });

  it('returns null when nothing fits', async () => {
    const { fn } = fakeFetch([{ body: types }]);
    expect(await hetznerSnapshotSource('tok', fn).cheapestPlan(hSnap({ minDiskGb: 5000 }), 'nbg1')).toBeNull();
  });

  it('registers an ssh key', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { ssh_key: { id: 7 } } }]);
    expect(await hetznerSnapshotSource('tok', fn).createSshKey('boundary-snapshot-abcd1234', 'ssh-ed25519 AAAA')).toBe('7');
    expect(calls[0]?.url).toBe('https://api.hetzner.cloud/v1/ssh_keys');
    expect(calls[0]?.body).toMatchObject({ name: 'boundary-snapshot-abcd1234', public_key: 'ssh-ed25519 AAAA', labels: { 'boundary-snapshot': 'abcd1234' } });
  });

  it('firewall allows inbound ssh and has an outbound rule', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { firewall: { id: 9 } } }]);
    expect(await hetznerSnapshotSource('tok', fn).createFirewall('boundary-snapshot-abcd1234')).toBe('9');
    expect(calls[0]?.url).toBe('https://api.hetzner.cloud/v1/firewalls');
    expect(calls[0]?.body.rules).toContainEqual({ direction: 'in', protocol: 'tcp', port: '22', source_ips: ['0.0.0.0/0', '::/0'] });
    expect(calls[0]?.body.rules).toContainEqual({ direction: 'out', protocol: 'icmp', destination_ips: ['192.0.2.1/32'] });
    expect(calls[0]?.body.labels).toEqual({ 'boundary-snapshot': 'abcd1234' });
  });

  it('server is created with the firewall attached in the same call', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { server: { id: 500, public_net: { ipv4: { ip: '5.6.7.8' } } } } }]);
    const created = await hetznerSnapshotSource('tok', fn).createServer({
      name: 'boundary-snapshot-abcd1234', snapshot: hSnap(), plan: hPlan, sshKeyId: '7', firewallId: '9', userData: '#cloud-config'
    });
    expect(created).toEqual({ id: '500', addresses: ['5.6.7.8'] });
    expect(calls[0]?.url).toBe('https://api.hetzner.cloud/v1/servers');
    expect(calls[0]?.body).toMatchObject({
      name: 'boundary-snapshot-abcd1234', server_type: 'cx22', location: 'nbg1', image: 42, ssh_keys: [7],
      firewalls: [{ firewall: 9 }], user_data: '#cloud-config', labels: { 'boundary-snapshot': 'abcd1234' }
    });
  });

  it('reads the address, tolerating a transient failure', async () => {
    const { fn, calls } = fakeFetch([
      { status: 500, body: 'oops' },
      { body: { server: { public_net: { ipv4: null } } } },
      { body: { server: { public_net: { ipv4: { ip: '5.6.7.8' } } } } }
    ]);
    expect(await hetznerSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('500')).toBe('5.6.7.8');
    expect(calls).toHaveLength(3);
  });

  it('cheapest plan skips a type with no price for the location', async () => {
    const { fn } = fakeFetch([{ body: { server_types: [
      { name: 'bad', disk: 40, architecture: 'x86', prices: [{ location: 'nbg1' }] },
      { name: 'ok', disk: 40, architecture: 'x86', prices: [price('nbg1', '0.01')] }
    ], meta: { pagination: { next_page: null } } } }]);
    expect((await hetznerSnapshotSource('tok', fn).cheapestPlan(hSnap(), 'nbg1'))?.slug).toBe('ok');
  });

  it('fails at once on a 404 while reading the address', async () => {
    const { fn, calls } = fakeFetch([{ status: 404, body: {} }]);
    await expect(hetznerSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('500')).rejects.toThrow(/HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  it('deletes tolerate 404', async () => {
    // The server delete is followed by a lookup that also finds nothing.
    const { fn, calls } = fakeFetch(Array.from({ length: 5 }, () => ({ status: 404, body: {} })));
    const c = hetznerSnapshotSource('tok', fn, { pollMs: 0 });
    await expect(c.deleteServer('1')).resolves.toBeUndefined();
    await expect(c.deleteFirewall('2')).resolves.toBeUndefined();
    await expect(c.deleteSshKey('3')).resolves.toBeUndefined();
    await expect(c.deleteSnapshot('4')).resolves.toBeUndefined();
    expect(calls.map((x) => `${x.method} ${x.url.replace('https://api.hetzner.cloud/v1', '')}`)).toEqual([
      'DELETE /servers/1', 'GET /servers/1', 'DELETE /firewalls/2', 'DELETE /ssh_keys/3', 'DELETE /images/4'
    ]);
  });

  it('deleteServer waits until the server lookup is a 404', async () => {
    const { fn, calls } = fakeFetch([
      { body: { action: { id: 1 } } },
      { body: { server: { id: 1, status: 'deleting' } } },
      { status: 500, body: {} },
      { body: { server: { id: 1 } } },
      { status: 404, body: {} }
    ]);
    await hetznerSnapshotSource('tok', fn, { pollMs: 0, maxPolls: 10 }).deleteServer('1');
    expect(calls.map((x) => x.method)).toEqual(['DELETE', 'GET', 'GET', 'GET', 'GET']);
  });

  it('deleteServer treats a 429 in the wait as transient, and still stops on another 4xx', async () => {
    const a = fakeFetch([{ body: {} }, { status: 429, body: { error: { code: 'rate_limit_exceeded' } } }, { status: 404, body: {} }]);
    await hetznerSnapshotSource('tok', a.fn, { pollMs: 0, maxPolls: 5 }).deleteServer('1');
    expect(a.calls.map((x) => x.method)).toEqual(['DELETE', 'GET', 'GET']);
    const b = fakeFetch([{ body: {} }, { status: 403, body: {} }]);
    await expect(hetznerSnapshotSource('tok', b.fn, { pollMs: 0, maxPolls: 5 }).deleteServer('1')).rejects.toThrow(/HTTP 403/);
  });

  it('deleteServer gives up when the server never goes', async () => {
    const { fn } = fakeFetch([{ body: {} }, ...Array.from({ length: 3 }, () => ({ body: { server: { id: 1 } } }))]);
    await expect(hetznerSnapshotSource('tok', fn, { pollMs: 0, maxPolls: 3 }).deleteServer('1')).rejects.toThrow(/still there/);
  });

  it('deleteServer retries a locked server, and deleteFirewall a firewall still in use', async () => {
    const locked = { status: 423, body: { error: { code: 'locked' } } };
    const inUse = { status: 422, body: { error: { code: 'resource_in_use', message: 'firewall is still applied' } } };
    const s = fakeFetch([locked, { body: { action: {} } }, { status: 404, body: {} }]);
    await hetznerSnapshotSource('tok', s.fn, { pollMs: 0, maxPolls: 5 }).deleteServer('1');
    expect(s.calls.map((x) => x.method)).toEqual(['DELETE', 'DELETE', 'GET']);
    const f = fakeFetch([inUse, inUse, { body: {} }]);
    await hetznerSnapshotSource('tok', f.fn, { pollMs: 0, maxPolls: 5 }).deleteFirewall('2');
    expect(f.calls).toHaveLength(3);
  });

  it('deleteFirewall stops retrying after the budget and does not retry other errors', async () => {
    const inUse = { status: 422, body: { error: { code: 'resource_in_use' } } };
    const a = fakeFetch([inUse, inUse, inUse, inUse]);
    await expect(hetznerSnapshotSource('tok', a.fn, { pollMs: 0, maxPolls: 3 }).deleteFirewall('2')).rejects.toThrow(/HTTP 422/);
    expect(a.calls).toHaveLength(3);
    const b = fakeFetch([{ status: 422, body: { error: { code: 'invalid_input' } } }, { body: {} }]);
    await expect(hetznerSnapshotSource('tok', b.fn, { pollMs: 0, maxPolls: 3 }).deleteFirewall('2')).rejects.toThrow(/HTTP 422/);
    expect(b.calls).toHaveLength(1);
  });

  it('leftovers match the prefix', async () => {
    const meta = { pagination: { next_page: null } };
    const { fn } = fakeFetch([
      { body: { servers: [{ id: 1, name: `${RESOURCE_PREFIX}aaaa` }, { id: 2, name: 'web' }], meta } },
      { body: { firewalls: [{ id: 3, name: `${RESOURCE_PREFIX}aaaa` }], meta } },
      { body: { ssh_keys: [{ id: 4, name: `${RESOURCE_PREFIX}aaaa` }, { id: 5, name: 'me' }], meta } }
    ]);
    expect(await hetznerSnapshotSource('tok', fn).listLeftovers()).toEqual([
      { kind: 'server', id: '1', name: `${RESOURCE_PREFIX}aaaa` },
      { kind: 'firewall', id: '3', name: `${RESOURCE_PREFIX}aaaa` },
      { kind: 'sshKey', id: '4', name: `${RESOURCE_PREFIX}aaaa` }
    ]);
  });
});

const vSnap = (over: object = {}) => snap({ provider: 'vultr', id: 'snap-1', regions: [], minDiskGb: 25, ...over });
const vPlan = { slug: 'vc2-1c-1gb', region: 'ewr', diskGb: 25, hourly: 0.007, monthly: 5 };

describe('firstRegion', () => {
  it('reads the first Hetzner location', async () => {
    const { fn, calls } = fakeFetch([{ body: { locations: [{ name: 'fsn1' }, { name: 'nbg1' }] } }]);
    expect(await hetznerSnapshotSource('tok', fn).firstRegion!()).toBe('fsn1');
    expect(calls[0]?.url).toContain('https://api.hetzner.cloud/v1/locations');
  });
  it('reads the first Vultr region', async () => {
    const { fn, calls } = fakeFetch([{ body: { regions: [{ id: 'ewr' }, { id: 'ord' }] } }, { body: { regions: [] } }]);
    const c = vultrSnapshotSource('tok', fn);
    expect(await c.firstRegion!()).toBe('ewr');
    expect(calls[0]?.url).toContain('https://api.vultr.com/v2/regions');
    expect(await c.firstRegion!()).toBeNull();
  });
});

describe('vultrSnapshotSource', () => {
  it('lists snapshots with size rounded up to a whole GB as the min disk', async () => {
    const { fn, calls } = fakeFetch([{ body: { snapshots: [
      { id: 'snap-1', description: 'old-box', size: 10.2 * GBN, compressed_size: 3 * GBN, status: 'complete', date_created: '2024-01-02T03:04:05+00:00' },
      { id: 'snap-2', description: 'pending', size: 5 * GBN, compressed_size: 0, status: 'pending', date_created: '2024-01-03T00:00:00+00:00' }
    ], meta: { links: { next: '' } } } }]);
    const list = await vultrSnapshotSource('tok', fn).listSnapshots();
    expect(calls[0]?.url).toContain('https://api.vultr.com/v2/snapshots');
    expect(list[0]).toEqual({
      provider: 'vultr', id: 'snap-1', name: 'old-box', regions: [], bytes: 3 * GBN, minDiskGb: 11, arch: null,
      available: true, providerState: 'complete', createdAt: '2024-01-02T03:04:05+00:00'
    });
    expect(list[1]).toMatchObject({ id: 'snap-2', available: false, providerState: 'pending', minDiskGb: 5, bytes: 5 * GBN });
  });

  it('follows the cursor', async () => {
    const { fn, calls } = fakeFetch([
      { body: { snapshots: [{ id: 'a', size: 1, status: 'complete' }], meta: { links: { next: 'CUR1' } } } },
      { body: { snapshots: [{ id: 'b', size: 1, status: 'complete' }], meta: { links: { next: '' } } } }
    ]);
    expect((await vultrSnapshotSource('tok', fn).listSnapshots()).map((s) => s.id)).toEqual(['a', 'b']);
    expect(calls[1]?.url).toContain('cursor=CUR1');
  });

  const plans = { plans: [
    { id: 'vc2-tiny', disk: 10, monthly_cost: 2.5, hourly_cost: 0.004, locations: ['ewr'] },
    { id: 'vc2-1c-1gb', disk: 25, monthly_cost: 5, hourly_cost: 0.007, locations: ['ewr', 'ams'] },
    { id: 'vc2-ams', disk: 25, monthly_cost: 1, locations: ['ams'] },
    { id: 'vc2-nan', disk: 25, monthly_cost: 'n/a', locations: ['ewr'] },
    { id: 'vc2-nocost', disk: 25, locations: ['ewr'] },
    { id: 'vc2-2c-4gb', disk: 80, monthly_cost: 20, hourly_cost: 0.03, locations: ['ewr'] }
  ], meta: { links: { next: '' } } };

  it('cheapest plan fits the disk, is offered in the region and has a real price', async () => {
    const { fn } = fakeFetch([{ body: plans }]);
    expect(await vultrSnapshotSource('tok', fn).cheapestPlan(vSnap(), 'ewr')).toEqual(vPlan);
  });

  it('returns null when no plan is big enough', async () => {
    const { fn } = fakeFetch([{ body: plans }]);
    expect(await vultrSnapshotSource('tok', fn).cheapestPlan(vSnap({ minDiskGb: 5000 }), 'ewr')).toBeNull();
  });

  it('has no outbound filtering and no firewall', async () => {
    const { fn, calls } = fakeFetch([]);
    const c = vultrSnapshotSource('tok', fn);
    expect(c.blocksOutbound).toBe(false);
    expect(await c.createFirewall('boundary-snapshot-abcd1234')).toBeNull();
    await expect(c.deleteFirewall('x')).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('registers an ssh key', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { ssh_key: { id: 'key-1' } } }]);
    expect(await vultrSnapshotSource('tok', fn).createSshKey('k', 'ssh-ed25519 AAAA')).toBe('key-1');
    expect(calls[0]?.url).toBe('https://api.vultr.com/v2/ssh-keys');
    expect(calls[0]?.body).toEqual({ name: 'k', ssh_key: 'ssh-ed25519 AAAA' });
  });

  it('instance boots from the snapshot with base64 user data and no firewall', async () => {
    const { fn, calls } = fakeFetch([{ status: 202, body: { instance: { id: 'inst-1', main_ip: '0.0.0.0' } } }]);
    const created = await vultrSnapshotSource('tok', fn).createServer({
      name: 'boundary-snapshot-abcd1234', snapshot: vSnap(), plan: vPlan, sshKeyId: 'key-1', firewallId: null, userData: '#cloud-config'
    });
    expect(created).toEqual({ id: 'inst-1', addresses: [] });
    expect(calls[0]?.url).toBe('https://api.vultr.com/v2/instances');
    expect(calls[0]?.body).toMatchObject({
      region: 'ewr', plan: 'vc2-1c-1gb', snapshot_id: 'snap-1', sshkey_id: ['key-1'],
      user_data: Buffer.from('#cloud-config').toString('base64'), label: 'boundary-snapshot-abcd1234', tags: ['boundary-snapshot']
    });
    expect(calls[0]?.body).not.toHaveProperty('firewall_group_id');
  });

  it('reads the address once it is not 0.0.0.0, tolerating a transient failure', async () => {
    const { fn, calls } = fakeFetch([
      { status: 503, body: 'busy' },
      { body: { instance: { main_ip: '0.0.0.0' } } },
      { body: { instance: { main_ip: '9.9.9.9' } } }
    ]);
    expect(await vultrSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('inst-1')).toBe('9.9.9.9');
    expect(calls).toHaveLength(3);
  });

  it('fails at once on a 404 while reading the address', async () => {
    const { fn, calls } = fakeFetch([{ status: 404, body: {} }]);
    await expect(vultrSnapshotSource('tok', fn, { pollMs: 0 }).serverAddress('inst-1')).rejects.toThrow(/HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  it('deletes tolerate 404', async () => {
    const { fn, calls } = fakeFetch(Array.from({ length: 3 }, () => ({ status: 404, body: {} })));
    const c = vultrSnapshotSource('tok', fn);
    await expect(c.deleteServer('1')).resolves.toBeUndefined();
    await expect(c.deleteSshKey('3')).resolves.toBeUndefined();
    await expect(c.deleteSnapshot('4')).resolves.toBeUndefined();
    expect(calls.map((x) => `${x.method} ${x.url.replace('https://api.vultr.com/v2', '')}`)).toEqual([
      'DELETE /instances/1', 'DELETE /ssh-keys/3', 'DELETE /snapshots/4'
    ]);
  });

  it('leftovers match the prefix on the label and key name', async () => {
    const meta = { links: { next: '' } };
    const { fn } = fakeFetch([
      { body: { instances: [{ id: 'i1', label: `${RESOURCE_PREFIX}aaaa` }, { id: 'i2', label: 'web' }], meta } },
      { body: { ssh_keys: [{ id: 'k1', name: `${RESOURCE_PREFIX}aaaa` }, { id: 'k2', name: 'me' }], meta } }
    ]);
    expect(await vultrSnapshotSource('tok', fn).listLeftovers()).toEqual([
      { kind: 'server', id: 'i1', name: `${RESOURCE_PREFIX}aaaa` },
      { kind: 'sshKey', id: 'k1', name: `${RESOURCE_PREFIX}aaaa` }
    ]);
  });
});

describe('snapshotSourceClientFor', () => {
  it('returns null for unsupported providers and missing credentials', () => {
    expect(SNAPSHOT_PROVIDERS).toEqual(['digitalocean', 'hetzner', 'vultr']);
    expect(snapshotSourceClientFor('aws')).toBeNull();
    const saved = { a: process.env.digitalocean_token, b: process.env.DIGITALOCEAN_TOKEN, c: process.env.TF_VAR_digitalocean_token };
    delete process.env.digitalocean_token; delete process.env.DIGITALOCEAN_TOKEN; delete process.env.TF_VAR_digitalocean_token;
    try {
      expect(snapshotSourceClientFor('digitalocean')).toBeNull();
      process.env.DIGITALOCEAN_TOKEN = 't';
      expect(snapshotSourceClientFor('digitalocean')?.provider).toBe('digitalocean');
    } finally {
      for (const [k, v] of [['digitalocean_token', saved.a], ['DIGITALOCEAN_TOKEN', saved.b], ['TF_VAR_digitalocean_token', saved.c]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('builds Hetzner and Vultr clients from their credentials and refuses scaleway', () => {
    const names = ['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token', 'TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key'];
    const saved = names.map((n) => [n, process.env[n]] as const);
    for (const n of names) delete process.env[n];
    try {
      expect(snapshotSourceClientFor('hetzner')).toBeNull();
      expect(snapshotSourceClientFor('vultr')).toBeNull();
      process.env.HCLOUD_TOKEN = 't';
      process.env.VULTR_API_KEY = 't';
      expect(snapshotSourceClientFor('hetzner')?.provider).toBe('hetzner');
      expect(snapshotSourceClientFor('vultr')?.provider).toBe('vultr');
      expect(snapshotSourceClientFor('scaleway')).toBeNull();
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('an SSH key the account already has', () => {
  const FP = '69:3e:9a:f8:4d:3d:fc:c7:1e:64:0e:00:5b:dc:5e:2e';
  const KEY = 'ssh-ed25519 AAAA me@host';

  it('computes the MD5 fingerprint the providers list', () => {
    expect(sshFingerprint(KEY)).toBe(FP);
    expect(sshFingerprint('garbage')).toBeNull();
  });

  it('DigitalOcean: a 422 duplicate reuses the existing key by fingerprint and never deletes it', async () => {
    const { fn, calls } = fakeFetch([
      { status: 422, body: { id: 'unprocessable_entity', message: 'SSH Key is already in use on your account' } },
      { body: { ssh_key: { id: 321 } } }
    ]);
    const c = digitalOceanSnapshotSource('tok', fn);
    expect(await c.createSshKey('boundary-snapshot-abcd1234', KEY)).toBe('321');
    expect(calls[1]?.url).toBe(`https://api.digitalocean.com/v2/account/keys/${FP}`);
    expect(c.reusedSshKeyIds?.has('321')).toBe(true);
    await c.deleteSshKey('321');
    expect(calls).toHaveLength(2);
  });

  it('DigitalOcean: another 422 is still an error', async () => {
    const { fn } = fakeFetch([{ status: 422, body: { message: 'name is invalid' } }]);
    await expect(digitalOceanSnapshotSource('tok', fn).createSshKey('k', KEY)).rejects.toThrow(/HTTP 422/);
  });

  it('Hetzner: a 409 duplicate reuses the existing key by fingerprint and never deletes it', async () => {
    const { fn, calls } = fakeFetch([
      { status: 409, body: { error: { code: 'uniqueness_error' } } },
      { body: { ssh_keys: [{ id: 654 }] } }
    ]);
    const c = hetznerSnapshotSource('tok', fn);
    expect(await c.createSshKey('boundary-snapshot-abcd1234', KEY)).toBe('654');
    expect(decodeURIComponent(calls[1]!.url)).toBe(`https://api.hetzner.cloud/v1/ssh_keys?fingerprint=${FP}`);
    await c.deleteSshKey('654');
    expect(calls).toHaveLength(2);
  });

  it('Vultr: a refused create reuses the registered key with the same text; no match is an error', async () => {
    const ok = fakeFetch([
      { status: 400, body: { error: 'already exists' } },
      { body: { ssh_keys: [{ id: 'other', ssh_key: 'ssh-rsa BBBB' }, { id: 'mine', ssh_key: 'ssh-ed25519 AAAA other-comment' }], meta: { links: { next: '' } } } }
    ]);
    const c = vultrSnapshotSource('tok', ok.fn);
    expect(await c.createSshKey('k', KEY)).toBe('mine');
    await c.deleteSshKey('mine');
    expect(ok.calls).toHaveLength(2);
    const none = fakeFetch([{ status: 400, body: { error: 'bad' } }, { body: { ssh_keys: [], meta: { links: { next: '' } } } }]);
    await expect(vultrSnapshotSource('tok', none.fn).createSshKey('k', KEY)).rejects.toThrow(/HTTP 400/);
  });
});
