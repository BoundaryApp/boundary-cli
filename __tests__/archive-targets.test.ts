import { describe, it, expect } from 'vitest';
import { destroyTargets, destroyStages } from '../src/utils/archive-targets';

const res = (type: string, name: string) => ({ address: `${type}.${name}`, mode: 'managed', type, name, values: { id: name } });

const state = {
  values: {
    root_module: {
      resources: [
        res('digitalocean_droplet', 'instance'),
        res('digitalocean_volume', 'data'),
        res('digitalocean_volume_attachment', 'data'),
        res('digitalocean_firewall', 'web'),
        res('cloudflare_record', 'root'),
        res('cloudflare_record', 'www'),
        res('digitalocean_spaces_bucket', 'assets'),
        res('digitalocean_database_cluster', 'pg'),
        res('digitalocean_reserved_ip', 'ip'),
        { address: 'data.digitalocean_ssh_keys.all', mode: 'data', type: 'digitalocean_ssh_keys', name: 'all', values: {} },
      ],
      child_modules: [{ resources: [res('aws_s3_bucket', 'backups'), res('hcloud_server', 'other')] }],
    },
  },
};

describe('destroyTargets', () => {
  it('destroys the server, volumes, firewall, reserved IP and DNS records and keeps everything else', () => {
    const { destroy, keep } = destroyTargets(state);
    expect(keep.sort()).toEqual(['aws_s3_bucket.backups', 'digitalocean_database_cluster.pg', 'digitalocean_spaces_bucket.assets']);
    expect(destroy.sort()).toEqual(
      [
        'cloudflare_record.root',
        'cloudflare_record.www',
        'digitalocean_droplet.instance',
        'digitalocean_firewall.web',
        'digitalocean_reserved_ip.ip',
        'digitalocean_volume.data',
        'digitalocean_volume_attachment.data',
        'hcloud_server.other',
      ].sort()
    );
  });

  it('ignores data sources', () => {
    expect(destroyTargets(state).destroy).not.toContain('data.digitalocean_ssh_keys.all');
  });

  it('returns nothing for an empty state', () => {
    expect(destroyTargets({ values: { root_module: {} } })).toEqual({ destroy: [], keep: [] });
  });
});

describe('destroyStages', () => {
  const r = (type: string, name: string, values: Record<string, unknown>) => ({
    address: `${type}.${name}`,
    mode: 'managed',
    type,
    name,
    values,
  });
  const stateOf = (...resources: unknown[]) => ({ values: { root_module: { resources } } });
  const all = (s: unknown) => destroyTargets(s).destroy;

  it('destroys a DigitalOcean droplet before a volume whose attachment is not in state', () => {
    const s = stateOf(
      r('digitalocean_droplet', 'instance', { id: '101' }),
      r('digitalocean_volume', 'volume[0]', { id: 'vol-1' }),
      r('cloudflare_record', 'root', { id: 'dns-1' })
    );
    expect(destroyStages(s, all(s))).toEqual([
      ['digitalocean_droplet.instance'],
      ['digitalocean_volume.volume[0]', 'cloudflare_record.root'],
    ]);
  });

  it('destroys everything in one apply when the attachment is in state', () => {
    const s = stateOf(
      r('digitalocean_droplet', 'instance', { id: '101' }),
      r('digitalocean_volume', 'volume[0]', { id: 'vol-1' }),
      r('digitalocean_volume_attachment', 'volume_attachment[0]', { id: 'att', droplet_id: 101, volume_id: 'vol-1' })
    );
    expect(destroyStages(s, all(s))).toEqual([all(s)]);
  });

  it('splits when an attachment in state is for a different volume', () => {
    const s = stateOf(
      r('digitalocean_droplet', 'instance', { id: '101' }),
      r('digitalocean_volume', 'a', { id: 'vol-1' }),
      r('digitalocean_volume', 'b', { id: 'vol-2' }),
      r('digitalocean_volume_attachment', 'a', { id: 'att', droplet_id: 101, volume_id: 'vol-1' })
    );
    expect(destroyStages(s, all(s))[0]).toEqual(['digitalocean_droplet.instance']);
  });

  it('applies the same rule to a Hetzner volume without its attachment', () => {
    const s = stateOf(r('hcloud_server', 'instance', { id: 7 }), r('hcloud_volume', 'volume[0]', { id: 9 }));
    expect(destroyStages(s, all(s))).toEqual([['hcloud_server.instance'], ['hcloud_volume.volume[0]']]);
  });

  it('leaves Vultr and Scaleway volumes alone, since their config orders the destroy', () => {
    const s = stateOf(
      r('vultr_instance', 'instance', { id: 'i' }),
      r('vultr_block_storage', 'volume[0]', { id: 'b', attached_to_instance: 'i' }),
      r('scaleway_instance_server', 'instance', { id: 's' }),
      r('scaleway_block_volume', 'volume[0]', { id: 'v' })
    );
    expect(destroyStages(s, all(s))).toEqual([all(s)]);
  });

  it('does not split when the volume is not being destroyed', () => {
    const s = stateOf(r('digitalocean_droplet', 'instance', { id: '101' }), r('digitalocean_volume', 'v', { id: 'vol-1' }));
    expect(destroyStages(s, ['digitalocean_droplet.instance'])).toEqual([['digitalocean_droplet.instance']]);
  });

  it('returns no stages for no targets', () => {
    expect(destroyStages(stateOf(), [])).toEqual([]);
  });
});
