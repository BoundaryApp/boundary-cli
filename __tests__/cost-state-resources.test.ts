import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { extractPricedResources, priceKey } from '../src/cost/state-resources';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(__dirname, 'fixtures', 'cost', name), 'utf8'));
}

describe('extractPricedResources', () => {
  it('reads Scaleway server, root volume, data volume, flexible IP and ssh key without zone prefixes', () => {
    expect(extractPricedResources('scaleway', fixture('show-scaleway.json'))).toEqual([
      {
        terraformAddress: 'scaleway_iam_ssh_key.main[0]', remoteId: '5a5a5a5a-0000-0000-0000-000000000001',
        resourceType: 'ssh_key', name: 'demo-prod-ssh-key', region: null, priceKey: null, quantity: 1, createdAt: null,
      },
      {
        terraformAddress: 'scaleway_instance_ip.ip', remoteId: '1e1e1e1e-0000-0000-0000-000000000002',
        resourceType: 'reserved_ip', name: null, region: 'fr-par-1', priceKey: 'scaleway:reserved_ip:ip:fr-par-1',
        quantity: 1, createdAt: null,
      },
      {
        terraformAddress: 'scaleway_instance_server.instance', remoteId: '5e5e5e5e-0000-0000-0000-000000000003',
        resourceType: 'instance', name: 'demo-prod', region: 'fr-par-1', priceKey: 'scaleway:server:PLAY2-NANO:fr-par-1',
        quantity: 1, createdAt: null,
      },
      {
        terraformAddress: 'scaleway_instance_server.instance.root_volume', remoteId: '7007a007-0000-0000-0000-000000000004',
        resourceType: 'volume', name: null, region: 'fr-par-1', priceKey: 'scaleway:volume:sbs_5000:fr-par-1',
        quantity: 40, createdAt: null,
      },
      {
        terraformAddress: 'scaleway_block_volume.volume[0]', remoteId: 'b0b0b0b0-0000-0000-0000-000000000005',
        resourceType: 'volume', name: 'demo-prod-volume', region: 'fr-par-1', priceKey: 'scaleway:volume:sbs_5000:fr-par-1',
        quantity: 100, createdAt: null,
      },
    ]);
  });

  it('reads Hetzner server, volume and ssh key', () => {
    expect(extractPricedResources('hetzner', fixture('show-hetzner.json'))).toEqual([
      {
        terraformAddress: 'hcloud_server.instance', remoteId: '1001', resourceType: 'instance',
        name: 'demo-prod', region: 'fsn1', priceKey: 'hetzner:server:cx22:fsn1', quantity: 1,
        createdAt: new Date('2026-10-01T08:30:00Z'),
      },
      {
        terraformAddress: 'hcloud_volume.volume[0]', remoteId: '2002', resourceType: 'volume',
        name: 'demo-prod-volume', region: 'fsn1', priceKey: 'hetzner:volume:gb:fsn1', quantity: 50,
        createdAt: null,
      },
      {
        terraformAddress: 'hcloud_ssh_key.key', remoteId: '3003', resourceType: 'ssh_key',
        name: 'demo-key', region: null, priceKey: null, quantity: 1, createdAt: null,
      },
    ]);
  });

  it('reads Vultr instance and block storage from child modules', () => {
    expect(extractPricedResources('vultr', fixture('show-vultr.json'))).toEqual([
      {
        terraformAddress: 'vultr_instance.instance', remoteId: 'aaaa-1111', resourceType: 'instance',
        name: 'demo-prod', region: 'ewr', priceKey: 'vultr:instance:vc2-1c-2gb:ewr', quantity: 1,
        createdAt: new Date('2026-10-02T10:00:00+00:00'),
      },
      {
        terraformAddress: 'module.storage.vultr_block_storage.volume[0]', remoteId: 'bbbb-2222',
        resourceType: 'volume', name: 'demo-prod-volume', region: 'ewr',
        priceKey: 'vultr:block:high_perf:ewr', quantity: 40,
        createdAt: new Date('2026-10-02T10:05:00+00:00'),
      },
      {
        terraformAddress: 'module.storage.vultr_ssh_key.key', remoteId: 'cccc-3333', resourceType: 'ssh_key',
        name: 'demo-key', region: null, priceKey: null, quantity: 1, createdAt: null,
      },
    ]);
  });

  it('reads DigitalOcean droplet and volume', () => {
    const r = extractPricedResources('digitalocean', fixture('show-digitalocean.json'));
    expect(r.map((x) => [x.resourceType, x.priceKey, x.quantity])).toEqual([
      ['instance', 'digitalocean:droplet:s-1vcpu-2gb:nyc3', 1],
      ['volume', 'digitalocean:volume:gb:nyc3', 100],
      ['ssh_key', null, 1],
    ]);
    expect(r[0].createdAt).toEqual(new Date('2026-10-03T12:00:00Z'));
  });

  it('ignores cloudflare_dns_record', () => {
    const json = fixture('show-hetzner.json') as { values: { root_module: { resources: { type: string }[] } } };
    expect(json.values.root_module.resources.some((x) => x.type === 'cloudflare_dns_record')).toBe(true);
    const r = extractPricedResources('hetzner', json);
    expect(r.some((x) => x.terraformAddress.includes('cloudflare'))).toBe(false);
  });

  it('ssh keys have null priceKey', () => {
    for (const p of ['hetzner', 'vultr', 'digitalocean'] as const) {
      const keys = extractPricedResources(p, fixture(`show-${p}.json`)).filter((x) => x.resourceType === 'ssh_key');
      expect(keys).toHaveLength(1);
      expect(keys[0].priceKey).toBeNull();
    }
  });

  const show = (res: object) => ({ values: { root_module: { resources: [{ mode: 'managed', ...res }] } } });

  it('volume without size has null priceKey', () => {
    for (const size of [undefined, null, Number.NaN, 0, -5, '50']) {
      const [r] = extractPricedResources('hetzner', show({
        address: 'hcloud_volume.v', type: 'hcloud_volume', values: { id: '1', location: 'fsn1', size },
      }));
      expect(r.priceKey).toBeNull();
      expect(r.quantity).toBe(0);
    }
  });

  it('server without region has null priceKey', () => {
    const [r] = extractPricedResources('hetzner', show({
      address: 'hcloud_server.s', type: 'hcloud_server', values: { id: '1', server_type: 'cx22' },
    }));
    expect(r.priceKey).toBeNull();
    expect(r.region).toBeNull();
  });

  it('resource without id is skipped', () => {
    expect(extractPricedResources('hetzner', show({
      address: 'hcloud_server.s', type: 'hcloud_server', values: { server_type: 'cx22', location: 'fsn1' },
    }))).toEqual([]);
  });

  it('returns empty for state without values', () => {
    expect(extractPricedResources('hetzner', {})).toEqual([]);
  });
});

describe('priceKey', () => {
  it('joins provider, kind, plan and region', () => {
    expect(priceKey('hetzner', 'server', 'cx22', 'fsn1')).toBe('hetzner:server:cx22:fsn1');
  });
});
