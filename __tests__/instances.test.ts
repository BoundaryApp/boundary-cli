import { describe, it, expect } from 'vitest';
import { matchInstance, type InstanceClient, type InstanceDetails } from '../src/providers/instances';

const details = (over: Partial<InstanceDetails> = {}): InstanceDetails => ({
  provider: 'vultr',
  id: '0c0c0c0c-0000-4000-8000-000000000001',
  label: 'api.tidepool.example',
  region: 'ewr',
  plan: 'vhp-2c-2gb-amd',
  createdAt: '2023-05-01T00:00:00Z',
  addresses: ['203.0.113.48'],
  volumes: [],
  reservedIps: [],
  backups: true,
  ...over,
});

const client = (found: InstanceDetails[]): InstanceClient => ({
  findByAddress: async () => found,
  deleteInstance: async () => undefined,
  deleteVolume: async () => undefined,
  listInstances: async () => [],
  powerOn: async () => undefined,
  powerOff: async () => undefined,
});

describe('matchInstance', () => {
  const address = '203.0.113.48';

  it('matches a Scaleway instance whose zone-qualified ID carries the metadata ID', async () => {
    const r = await matchInstance({
      address,
      metadata: { provider: 'scaleway', id: '11111111-2222-3333-4444-555555555555' },
      clients: { scaleway: client([details({ provider: 'scaleway', id: 'fr-par-1/11111111-2222-3333-4444-555555555555' })]) },
    });
    expect(r.destroyRefusal).toBeNull();
  });

  it('matches one instance whose metadata ID agrees', async () => {
    const r = await matchInstance({
      address,
      metadata: { provider: 'vultr', id: '0c0c0c0c-0000-4000-8000-000000000001' },
      clients: { vultr: client([details()]) },
    });
    expect(r.instance?.label).toBe('api.tidepool.example');
    expect(r.destroyRefusal).toBeNull();
  });

  it('refuses destroy when the metadata ID differs', async () => {
    const r = await matchInstance({
      address,
      metadata: { provider: 'vultr', id: 'ffffffff-0000-0000-0000-000000000000' },
      clients: { vultr: client([details()]) },
    });
    expect(r.destroyRefusal).toContain('ffffffff-0000-0000-0000-000000000000');
    expect(r.destroyRefusal).toContain('0c0c0c0c-0000-4000-8000-000000000001');
  });

  it('refuses destroy when the server has no metadata ID', async () => {
    const r = await matchInstance({ address, metadata: null, clients: { vultr: client([details()]) } });
    expect(r.instance).not.toBeNull();
    expect(r.destroyRefusal).toMatch(/metadata/);
  });

  it('refuses destroy when the address matches instances at two providers', async () => {
    const r = await matchInstance({
      address,
      metadata: { provider: 'vultr', id: '0c0c0c0c-0000-4000-8000-000000000001' },
      clients: {
        vultr: client([details()]),
        hetzner: client([details({ provider: 'hetzner', id: '4711', label: 'other' })]),
      },
    });
    expect(r.instance).toBeNull();
    expect(r.destroyRefusal).toContain('vultr');
    expect(r.destroyRefusal).toContain('hetzner');
  });

  it('refuses destroy when only names a provider without credentials', async () => {
    const r = await matchInstance({ address, metadata: null, only: 'hetzner', clients: { vultr: client([details()]) } });
    expect(r.instance).toBeNull();
    expect(r.destroyRefusal).toMatch(/Hetzner credentials/);
  });

  it('says no provider credentials were found when there are no clients', async () => {
    const r = await matchInstance({ address, metadata: null, clients: {} });
    expect(r.instance).toBeNull();
    expect(r.destroyRefusal).toMatch(/no provider credentials/i);
  });

  it('refuses destroy when no instance has the address', async () => {
    const r = await matchInstance({ address, metadata: null, clients: { vultr: client([]) } });
    expect(r.instance).toBeNull();
    expect(r.destroyRefusal).toContain(address);
  });

  it('says the search failed, not that nothing matched, when every lookup failed', async () => {
    const failing: InstanceClient = { ...client([]), findByAddress: async () => { throw new Error('HTTP 401'); } };
    const r = await matchInstance({ address, metadata: null, clients: { vultr: failing } });
    expect(r.destroyRefusal).toMatch(/couldn't be searched/);
    expect(r.destroyRefusal).not.toMatch(/No instance/);
  });

  it('warns and goes on when a provider lookup fails', async () => {
    const failing: InstanceClient = { ...client([]), findByAddress: async () => { throw new Error('HTTP 500'); } };
    const r = await matchInstance({
      address,
      metadata: { provider: 'vultr', id: '0c0c0c0c-0000-4000-8000-000000000001' },
      clients: { vultr: client([details()]), hetzner: failing },
    });
    expect(r.warnings.join('\n')).toContain('HTTP 500');
    // A provider that couldn't be searched might hold a second match.
    expect(r.destroyRefusal).toMatch(/hetzner/i);
  });
});

import { vultrInstanceClient, hetznerInstanceClient, digitalOceanInstanceClient, scalewayInstanceClient } from '../src/providers/instances';

type Handler = (u: URL, method: string) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;
function fake(handlers: Handler[]) {
  const calls: string[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.pathname}${u.search}`);
    for (const h of handlers) {
      const r = h(u, method);
      if (r) return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
    }
    return new Response('{"error":"not found"}', { status: 404 });
  };
  return { fn, calls };
}
const get = (path: string, body: unknown, headers?: Record<string, string>): Handler => (u, m) =>
  m === 'GET' && u.pathname === path ? { status: 200, body, ...(headers ? { headers } : {}) } : undefined;

describe('vultr instance client', () => {
  const list = get('/v2/instances', {
    instances: [{ id: 'v1', label: 'api.tidepool.example', region: 'ewr', plan: 'vhp-2c-2gb-amd', date_created: '2023-05-01', main_ip: '203.0.113.48', v6_main_ip: '' }],
    meta: { links: { next: '' } },
  });
  it('finds by main_ip with volumes, reserved IPs and backups', async () => {
    const { fn, calls } = fake([
      list,
      get('/v2/blocks', { blocks: [{ id: 'b1', label: 'pgdata', size_gb: 10, attached_to_instance: 'v1' }], meta: { links: {} } }),
      get('/v2/reserved-ips', { reserved_ips: [{ subnet: '203.0.113.7', instance_id: 'v1' }, { subnet: '203.0.113.8', instance_id: 'x' }], meta: { links: {} } }),
      get('/v2/backups', { backups: [{ id: 'bk1' }], meta: { links: {} } }),
    ]);
    const [i] = await vultrInstanceClient('k', fn).findByAddress('203.0.113.48');
    expect(calls[0]).toContain('main_ip=203.0.113.48');
    expect(i).toMatchObject({ provider: 'vultr', id: 'v1', label: 'api.tidepool.example', region: 'ewr', plan: 'vhp-2c-2gb-amd', backups: true, reservedIps: ['203.0.113.7'] });
    expect(i!.volumes).toEqual([{ id: 'b1', name: 'pgdata', bytes: 10 * 1024 ** 3 }]);
  });
  it('treats a deleted instance as gone', async () => {
    const { fn } = fake([]);
    await expect(vultrInstanceClient('k', fn).deleteInstance('v1')).resolves.toBeUndefined();
  });
});

describe('hetzner instance client', () => {
  it('lists servers and filters by IPv4 or IPv6', async () => {
    const { fn } = fake([
      get('/v1/servers', {
        servers: [
          { id: 42, name: 'web', location: { name: 'fsn1' }, server_type: { name: 'cx22' }, created: '2024-01-01', backup_window: '22-02', volumes: [7], public_net: { ipv4: { ip: '1.2.3.4' }, ipv6: { ip: '2001:db8::/64' }, floating_ips: [9] } },
          { id: 43, name: 'other', location: { name: 'fsn1' }, server_type: { name: 'cx22' }, public_net: { ipv4: { ip: '5.6.7.8' }, ipv6: null, floating_ips: [] } },
        ],
        meta: { pagination: { next_page: null } },
      }),
      get('/v1/volumes', { volumes: [{ id: 7, name: 'data', size: 10, assignee: { id: 42, type: 'server' } }], meta: { pagination: { next_page: null } } }),
      get('/v1/floating_ips', { floating_ips: [{ id: 9, ip: '9.9.9.9', server: 42 }], meta: { pagination: { next_page: null } } }),
    ]);
    const found = await hetznerInstanceClient('t', fn).findByAddress('1.2.3.4');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: '42', label: 'web', region: 'fsn1', plan: 'cx22', backups: true, reservedIps: ['9.9.9.9'] });
    expect(found[0]!.volumes).toEqual([{ id: '7', name: 'data', bytes: 10 * 1024 ** 3 }]);
    expect(await hetznerInstanceClient('t', fn).findByAddress('2001:db8::1')).toHaveLength(1);
  });
  it('treats a deleted server as gone', async () => {
    await expect(hetznerInstanceClient('t', fake([]).fn).deleteInstance('42')).resolves.toBeUndefined();
  });
});

describe('digitalocean instance client', () => {
  it('lists droplets and filters by public address', async () => {
    const { fn } = fake([
      get('/v2/droplets', {
        droplets: [{ id: 5, name: 'd', region: { slug: 'nyc3' }, size_slug: 's-1vcpu-1gb', created_at: '2024', features: ['backups'], volume_ids: ['vol-a'], networks: { v4: [{ ip_address: '10.0.0.2', type: 'private' }, { ip_address: '1.2.3.4', type: 'public' }], v6: [] } }],
        links: {},
      }),
      get('/v2/volumes', { volumes: [{ id: 'vol-a', name: 'data', size_gigabytes: 5, droplet_ids: [5] }], links: {} }),
      get('/v2/reserved_ips', { reserved_ips: [{ ip: '8.8.8.8', droplet: { id: 5 } }], links: {} }),
    ]);
    const [i] = await digitalOceanInstanceClient('t', fn).findByAddress('1.2.3.4');
    expect(i).toMatchObject({ provider: 'digitalocean', id: '5', region: 'nyc3', plan: 's-1vcpu-1gb', backups: true, reservedIps: ['8.8.8.8'] });
    expect(await digitalOceanInstanceClient('t', fn).findByAddress('10.0.0.2')).toEqual([]);
  });
});

describe('scaleway instance client', () => {
  const server = { id: 's1', name: 'sc', zone: 'fr-par-1', commercial_type: 'DEV1-S', creation_date: '2024', state: 'running', public_ips: [{ address: '1.2.3.4', dynamic: false }],
    volumes: { '0': { id: 'l1', name: 'root', size: 20e9, volume_type: 'l_ssd', boot: true }, '1': { id: 'sb1', name: 'data', size: 10e9, volume_type: 'sbs_volume' } } };
  it('searches each zone and lists SBS volumes and flexible IPs', async () => {
    const { fn, calls } = fake([
      (u, m) => (m === 'GET' && u.pathname === '/instance/v1/zones/fr-par-1/servers' ? { status: 200, body: { servers: [server] }, headers: { 'x-total-count': '1' } } : undefined),
      (u, m) => (m === 'GET' && /\/instance\/v1\/zones\/[^/]+\/servers$/.test(u.pathname) ? { status: 200, body: { servers: [] }, headers: { 'x-total-count': '0' } } : undefined),
    ]);
    const found = await scalewayInstanceClient('sk', ['fr-par-1', 'nl-ams-1'], fn).findByAddress('1.2.3.4');
    expect(calls.some((c) => c.includes('nl-ams-1'))).toBe(true);
    expect(found[0]).toMatchObject({ id: 'fr-par-1/s1', region: 'fr-par-1', plan: 'DEV1-S', backups: false, reservedIps: ['1.2.3.4'] });
    expect(found[0]!.volumes).toEqual([{ id: 'fr-par-1/sb1', name: 'data', bytes: 10e9 }]);
  });
  it('powers off, waits, deletes the server, then its local volumes', async () => {
    let state = 'running';
    const { fn, calls } = fake([
      (u, m) => (m === 'GET' && u.pathname === '/instance/v1/zones/fr-par-1/servers/s1' ? { status: 200, body: { server: { ...server, state } } } : undefined),
      (u, m) => {
        if (m === 'POST' && u.pathname.endsWith('/servers/s1/action')) { state = 'stopped'; return { status: 202, body: { task: {} } }; }
        return undefined;
      },
      (u, m) => (m === 'DELETE' && u.pathname === '/instance/v1/zones/fr-par-1/servers/s1' ? { status: 204 } : undefined),
      (u, m) => (m === 'DELETE' && u.pathname === '/instance/v1/zones/fr-par-1/volumes/l1' ? { status: 204 } : undefined),
    ]);
    await scalewayInstanceClient('sk', ['fr-par-1'], fn, { pollMs: 0 }).deleteInstance('fr-par-1/s1');
    const writes = calls.filter((c) => !c.startsWith('GET'));
    expect(writes).toEqual([
      'POST /instance/v1/zones/fr-par-1/servers/s1/action',
      'DELETE /instance/v1/zones/fr-par-1/servers/s1',
      'DELETE /instance/v1/zones/fr-par-1/volumes/l1',
    ]);
  });
  it('treats a server that is already gone as deleted', async () => {
    await expect(scalewayInstanceClient('sk', ['fr-par-1'], fake([]).fn, { pollMs: 0 }).deleteInstance('fr-par-1/s1')).resolves.toBeUndefined();
  });
});

describe('listing and powering instances', () => {
  const post = (path: string, bodies: unknown[]): Handler => (u, m) => (m === 'POST' && u.pathname === path ? { status: 204 } : undefined);
  /** A GET that answers each state in turn, then repeats the last. */
  const states = (path: string, wrap: (s: string) => unknown, seq: string[]): Handler => {
    let n = 0;
    return (u, m) => (m === 'GET' && u.pathname === path ? { status: 200, body: wrap(seq[Math.min(n++, seq.length - 1)]!) } : undefined);
  };
  const fast = { pollMs: 1, timeoutMs: 2_000, gracefulMs: 20 };

  it('lists Vultr instances with their power state', async () => {
    const { fn } = fake([
      get('/v2/instances', {
        instances: [
          { id: 'v1', label: 'api', region: 'ewr', plan: 'p', date_created: '2023-05-01', main_ip: '192.0.2.1', v6_main_ip: '', power_status: 'running' },
          { id: 'v2', label: 'tidepool-os-a1b2c3d4e5', region: 'ewr', plan: 'p', date_created: '2024-01-01', main_ip: '192.0.2.10', v6_main_ip: '', power_status: 'stopped' },
        ],
        meta: { links: { next: '' } },
      }),
    ]);
    const list = await vultrInstanceClient('k', fn).listInstances();
    expect(list.map((i) => [i.id, i.state])).toEqual([['v1', 'running'], ['v2', 'stopped']]);
    expect(list[1]).toMatchObject({ provider: 'vultr', label: 'tidepool-os-a1b2c3d4e5', providerState: 'stopped', addresses: ['192.0.2.10'] });
  });

  it('powers a Vultr instance on and waits until running', async () => {
    const { fn, calls } = fake([states('/v2/instances/v2', (s) => ({ instance: { id: 'v2', power_status: s } }), ['stopped', 'stopped', 'running']), post('/v2/instances/v2/start', [])]);
    await vultrInstanceClient('k', fn, fast).powerOn('v2');
    expect(calls).toContain('POST /v2/instances/v2/start');
  });

  it('does not start a Vultr instance that is already running, which would restart it', async () => {
    const { fn, calls } = fake([states('/v2/instances/v1', (s) => ({ instance: { id: 'v1', power_status: s } }), ['running'])]);
    await vultrInstanceClient('k', fn, fast).powerOn('v1');
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('halts a Vultr instance and waits until stopped', async () => {
    const { fn, calls } = fake([states('/v2/instances/v1', (s) => ({ instance: { id: 'v1', power_status: s } }), ['running', 'stopped']), post('/v2/instances/v1/halt', [])]);
    await vultrInstanceClient('k', fn, fast).powerOff('v1');
    expect(calls).toContain('POST /v2/instances/v1/halt');
  });

  it('times out powering on with the provider state in the message', async () => {
    const { fn } = fake([states('/v2/instances/v2', (s) => ({ instance: { id: 'v2', power_status: s } }), ['stopped']), post('/v2/instances/v2/start', [])]);
    await expect(vultrInstanceClient('k', fn, { pollMs: 1, timeoutMs: 5 }).powerOn('v2')).rejects.toThrow(/didn't start.*stopped/);
  });

  it('treats powering off a deleted instance as done', async () => {
    await expect(vultrInstanceClient('k', fake([]).fn, fast).powerOff('gone')).resolves.toBeUndefined();
    await expect(hetznerInstanceClient('t', fake([]).fn, fast).powerOff('9')).resolves.toBeUndefined();
    await expect(digitalOceanInstanceClient('t', fake([]).fn, fast).powerOff('9')).resolves.toBeUndefined();
  });

  it('lists Hetzner servers, mapping off to stopped and other states to other', async () => {
    const { fn } = fake([
      get('/v1/servers', {
        servers: [
          { id: 1, name: 'a', status: 'off', created: '2024', location: { name: 'fsn1' }, server_type: { name: 'cx22' }, public_net: { ipv4: { ip: '1.2.3.4' }, ipv6: { ip: '2001:db8::/64' } } },
          { id: 2, name: 'b', status: 'migrating', public_net: { ipv4: null, ipv6: null } },
        ],
        meta: { pagination: { next_page: null } },
      }),
    ]);
    const list = await hetznerInstanceClient('t', fn).listInstances();
    expect(list.map((i) => [i.id, i.state, i.providerState])).toEqual([['1', 'stopped', 'off'], ['2', 'other', 'migrating']]);
    expect(list[0]!.addresses).toEqual(['1.2.3.4', '2001:db8::']);
    expect(list[1]!.addresses).toEqual([]);
  });

  it('shuts a Hetzner server down gracefully, then powers it off after the graceful wait', async () => {
    const { fn, calls } = fake([
      states('/v1/servers/1', (s) => ({ server: { id: 1, status: s } }), ['running']),
      post('/v1/servers/1/actions/shutdown', []),
      post('/v1/servers/1/actions/poweroff', []),
    ]);
    // Stays running, so the poll times out; the order of calls is what matters.
    await expect(hetznerInstanceClient('t', fn, { pollMs: 1, timeoutMs: 60, gracefulMs: 20 }).powerOff('1')).rejects.toThrow(/didn't stop/);
    const posts = calls.filter((c) => c.startsWith('POST'));
    expect(posts).toEqual(['POST /v1/servers/1/actions/shutdown', 'POST /v1/servers/1/actions/poweroff']);
  });

  it('stops after the graceful shutdown when it works', async () => {
    const { fn, calls } = fake([states('/v1/servers/1', (s) => ({ server: { id: 1, status: s } }), ['running', 'off']), post('/v1/servers/1/actions/shutdown', [])]);
    await hetznerInstanceClient('t', fn, fast).powerOff('1');
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual(['POST /v1/servers/1/actions/shutdown']);
  });

  it('powers a Hetzner server on', async () => {
    const { fn, calls } = fake([states('/v1/servers/1', (s) => ({ server: { id: 1, status: s } }), ['off', 'starting', 'running']), post('/v1/servers/1/actions/poweron', [])]);
    await hetznerInstanceClient('t', fn, fast).powerOn('1');
    expect(calls).toContain('POST /v1/servers/1/actions/poweron');
  });

  it('maps DigitalOcean status off to stopped and archive to other', async () => {
    const { fn } = fake([
      get('/v2/droplets', {
        droplets: [
          { id: 5, name: 'filter-rss-s-1vcpu-1gb-sfo1-01', status: 'off', region: { slug: 'sfo1' }, size_slug: 's-1vcpu-1gb', created_at: '2024', networks: { v4: [{ ip_address: '1.2.3.4', type: 'public' }], v6: [] } },
          { id: 6, name: 'x', status: 'archive', networks: { v4: [], v6: [] } },
          { id: 7, name: 'y', status: 'active', networks: { v4: [], v6: [] } },
        ],
        links: {},
      }),
    ]);
    const list = await digitalOceanInstanceClient('t', fn).listInstances();
    expect(list.map((i) => [i.id, i.state])).toEqual([['5', 'stopped'], ['6', 'other'], ['7', 'running']]);
    expect(list[0]).toMatchObject({ label: 'filter-rss-s-1vcpu-1gb-sfo1-01', region: 'sfo1', plan: 's-1vcpu-1gb', addresses: ['1.2.3.4'] });
  });

  it('powers a droplet on and off through droplet actions', async () => {
    const bodies: unknown[] = [];
    const actions: Handler = (u, m) => (m === 'POST' && u.pathname === '/v2/droplets/5/actions' ? { status: 201, body: { action: { id: 1 } } } : undefined);
    const on = fake([states('/v2/droplets/5', (s) => ({ droplet: { id: 5, status: s } }), ['off', 'active']), actions]);
    const spy = async (url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return on.fn(url, init);
    };
    await digitalOceanInstanceClient('t', spy, fast).powerOn('5');
    const off = fake([states('/v2/droplets/5', (s) => ({ droplet: { id: 5, status: s } }), ['active', 'off']), actions]);
    const spyOff = async (url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return off.fn(url, init);
    };
    await digitalOceanInstanceClient('t', spyOff, fast).powerOff('5');
    expect(bodies).toEqual([{ type: 'power_on' }, { type: 'shutdown' }]);
  });

  it('lists Scaleway servers in every zone with zone-qualified IDs, "stopped in place" as stopped', async () => {
    const { fn } = fake([
      (u, m) => {
        if (m !== 'GET') return undefined;
        if (u.pathname === '/instance/v1/zones/fr-par-1/servers')
          return { status: 200, body: { servers: [{ id: 's1', name: 'a', state: 'stopped in place', zone: 'fr-par-1', public_ips: [{ address: '1.2.3.4' }] }] }, headers: { 'x-total-count': '1' } };
        if (u.pathname === '/instance/v1/zones/nl-ams-1/servers')
          return { status: 200, body: { servers: [{ id: 's2', name: 'b', state: 'stopped', zone: 'nl-ams-1', public_ips: [] }] }, headers: { 'x-total-count': '1' } };
        return undefined;
      },
    ]);
    const list = await scalewayInstanceClient('k', ['fr-par-1', 'nl-ams-1'], fn).listInstances();
    expect(list.map((i) => [i.id, i.state, i.providerState])).toEqual([
      ['fr-par-1/s1', 'stopped', 'stopped in place'],
      ['nl-ams-1/s2', 'stopped', 'stopped'],
    ]);
  });

  it('powers a Scaleway server on through the action endpoint', async () => {
    const bodies: unknown[] = [];
    const base = fake([
      states('/instance/v1/zones/fr-par-1/servers/s1', (s) => ({ server: { id: 's1', state: s } }), ['stopped', 'starting', 'running']),
      (u, m) => (m === 'POST' && u.pathname === '/instance/v1/zones/fr-par-1/servers/s1/action' ? { status: 202, body: { task: {} } } : undefined),
    ]);
    const spy = async (url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return base.fn(url, init);
    };
    await scalewayInstanceClient('k', ['fr-par-1'], spy, fast).powerOn('fr-par-1/s1');
    expect(bodies).toEqual([{ action: 'poweron' }]);
  });
});

describe('instanceDetails', () => {
  it('vultr instanceDetails reads the instance, its blocks, reserved IPs and backups', async () => {
    const { fn, calls } = fake([
      get('/v2/instances/v1', { instance: { id: 'v1', label: 'api.tidepool.example', region: 'ewr', plan: 'vhp-2c-2gb-amd', date_created: '2023-05-01', main_ip: '203.0.113.48', v6_main_ip: '' } }),
      get('/v2/blocks', { blocks: [{ id: 'b1', label: 'pgdata', size_gb: 10, attached_to_instance: 'v1' }], meta: { links: {} } }),
      get('/v2/reserved-ips', { reserved_ips: [{ subnet: '203.0.113.7', instance_id: 'v1' }, { subnet: '203.0.113.8', instance_id: 'x' }], meta: { links: {} } }),
      get('/v2/backups', { backups: [{ id: 'bk1' }], meta: { links: {} } }),
    ]);
    const i = await vultrInstanceClient('k', fn).instanceDetails('v1');
    expect(calls.some((c) => c.startsWith('GET /v2/blocks') && c.includes('instance-id=v1'))).toBe(true);
    expect(i).toMatchObject({ provider: 'vultr', id: 'v1', label: 'api.tidepool.example', region: 'ewr', addresses: ['203.0.113.48'], backups: true, reservedIps: ['203.0.113.7'] });
    expect(i!.volumes).toEqual([{ id: 'b1', name: 'pgdata', bytes: 10 * 1024 ** 3 }]);
  });

  it('hetzner instanceDetails reads the server, volumes and floating IPs', async () => {
    const { fn } = fake([
      get('/v1/servers/42', { server: { id: 42, name: 'web', location: { name: 'fsn1' }, server_type: { name: 'cx22' }, created: '2024-01-01', backup_window: null, public_net: { ipv4: { ip: '1.2.3.4' }, ipv6: { ip: '2001:db8::/64' } } } }),
      get('/v1/volumes', { volumes: [{ id: 7, name: 'data', size: 10, assignee: { id: 42, type: 'server' } }, { id: 8, name: 'x', size: 1, server: 99 }], meta: { pagination: { next_page: null } } }),
      get('/v1/floating_ips', { floating_ips: [{ id: 9, ip: '9.9.9.9', server: 42 }], meta: { pagination: { next_page: null } } }),
    ]);
    const i = await hetznerInstanceClient('t', fn).instanceDetails('42');
    expect(i).toMatchObject({ id: '42', label: 'web', region: 'fsn1', plan: 'cx22', backups: false, reservedIps: ['9.9.9.9'], addresses: ['1.2.3.4', '2001:db8::'] });
    expect(i!.volumes).toEqual([{ id: '7', name: 'data', bytes: 10 * 1024 ** 3 }]);
  });

  it('digitalocean instanceDetails reads the droplet, volumes and reserved IPs', async () => {
    const { fn } = fake([
      get('/v2/droplets/5', { droplet: { id: 5, name: 'd', region: { slug: 'nyc3' }, size_slug: 's-1vcpu-1gb', created_at: '2024', features: ['backups'], networks: { v4: [{ ip_address: '1.2.3.4', type: 'public' }], v6: [] } } }),
      get('/v2/volumes', { volumes: [{ id: 'vol-a', name: 'data', size_gigabytes: 5, droplet_ids: [5] }], links: {} }),
      get('/v2/reserved_ips', { reserved_ips: [{ ip: '8.8.8.8', droplet: { id: 5 } }], links: {} }),
    ]);
    const i = await digitalOceanInstanceClient('t', fn).instanceDetails('5');
    expect(i).toMatchObject({ provider: 'digitalocean', id: '5', region: 'nyc3', backups: true, reservedIps: ['8.8.8.8'], addresses: ['1.2.3.4'] });
    expect(i!.volumes).toEqual([{ id: 'vol-a', name: 'data', bytes: 5 * 1024 ** 3 }]);
  });

  it('scaleway instanceDetails reads the server in its zone and leaves out local volumes', async () => {
    const server = { id: 's1', name: 'sc', zone: 'fr-par-1', commercial_type: 'DEV1-S', creation_date: '2024', state: 'running',
      public_ips: [{ address: '1.2.3.4', dynamic: false }, { address: '2001:db8::1', dynamic: true }],
      volumes: { '0': { id: 'l1', name: 'root', size: 20e9, volume_type: 'l_ssd', boot: true }, '1': { id: 'sb1', name: 'data', size: 10e9, volume_type: 'sbs_volume' } } };
    const { fn } = fake([get('/instance/v1/zones/fr-par-1/servers/s1', { server })]);
    const i = await scalewayInstanceClient('sk', ['fr-par-1'], fn).instanceDetails('fr-par-1/s1');
    expect(i).toMatchObject({ id: 'fr-par-1/s1', region: 'fr-par-1', plan: 'DEV1-S', backups: false, reservedIps: ['1.2.3.4'] });
    expect(i!.volumes).toEqual([{ id: 'fr-par-1/sb1', name: 'data', bytes: 10e9 }]);
  });

  it('instanceDetails returns null for a 404', async () => {
    expect(await vultrInstanceClient('k', fake([]).fn).instanceDetails('gone')).toBeNull();
    expect(await hetznerInstanceClient('t', fake([]).fn).instanceDetails('1')).toBeNull();
    expect(await digitalOceanInstanceClient('t', fake([]).fn).instanceDetails('1')).toBeNull();
    expect(await scalewayInstanceClient('sk', ['fr-par-1'], fake([]).fn).instanceDetails('fr-par-1/x')).toBeNull();
  });
});
