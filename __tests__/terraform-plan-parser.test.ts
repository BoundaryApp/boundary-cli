import { describe, it, expect } from 'vitest';
import { findDestructiveChanges, classifyMigration, resizeBlocker, createsInstance } from '../src/utils/terraform-plan-parser';

describe('terraform-plan-parser', () => {
  it('flags a compute instance replaced because of user_data', () => {
    const plan = {
      resource_changes: [
        {
          address: 'vultr_instance.instance',
          mode: 'managed',
          type: 'vultr_instance',
          change: { actions: ['delete', 'create'], replace_paths: [['user_data']] }
        },
        {
          address: 'cloudflare_dns_record.dns_records["api.test.com"]',
          mode: 'managed',
          type: 'cloudflare_dns_record',
          change: { actions: ['update'] }
        }
      ]
    };
    expect(findDestructiveChanges(plan)).toEqual([
      {
        address: 'vultr_instance.instance',
        type: 'vultr_instance',
        kind: 'replace',
        replaceAttributes: ['user_data']
      }
    ]);
  });

  it('flags create-before-destroy replacements and plain deletes of volumes', () => {
    const plan = {
      resource_changes: [
        {
          address: 'hcloud_server.instance',
          mode: 'managed',
          type: 'hcloud_server',
          change: { actions: ['create', 'delete'], replace_paths: [['ssh_keys', 0]] }
        },
        {
          address: 'digitalocean_volume.volume[0]',
          mode: 'managed',
          type: 'digitalocean_volume',
          change: { actions: ['delete'] }
        }
      ]
    };
    const result = findDestructiveChanges(plan);
    expect(result.map((c) => [c.address, c.kind, c.replaceAttributes])).toEqual([
      ['hcloud_server.instance', 'replace', ['ssh_keys[0]']],
      ['digitalocean_volume.volume[0]', 'delete', []]
    ]);
  });

  it('ignores in-place updates, creates, no-ops, unprotected types and data sources', () => {
    const plan = {
      resource_changes: [
        { address: 'vultr_instance.instance', mode: 'managed', type: 'vultr_instance', change: { actions: ['update'] } },
        { address: 'hcloud_volume.volume[0]', mode: 'managed', type: 'hcloud_volume', change: { actions: ['create'] } },
        { address: 'digitalocean_droplet.instance', mode: 'managed', type: 'digitalocean_droplet', change: { actions: ['no-op'] } },
        { address: 'vultr_ssh_key.main[0]', mode: 'managed', type: 'vultr_ssh_key', change: { actions: ['delete', 'create'] } },
        { address: 'data.vultr_os.ubuntu', mode: 'data', type: 'vultr_instance', change: { actions: ['delete'] } }
      ]
    };
    expect(findDestructiveChanges(plan)).toEqual([]);
  });

  it('flags the Scaleway flexible IP being destroyed', () => {
    const plan = {
      resource_changes: [
        { address: 'scaleway_instance_ip.ip', mode: 'managed', type: 'scaleway_instance_ip', change: { actions: ['delete'] } },
      ],
    };
    expect(findDestructiveChanges(plan)).toEqual([
      { address: 'scaleway_instance_ip.ip', type: 'scaleway_instance_ip', kind: 'delete', replaceAttributes: [] },
    ]);
  });

  it('handles plans with no resource_changes', () => {
    expect(findDestructiveChanges({})).toEqual([]);
    expect(findDestructiveChanges(null)).toEqual([]);
  });
});

describe('classifyMigration', () => {
  const instanceUpdate = (type: string, before: object, after: object, afterUnknown: object = {}) => ({
    address: `${type}.instance`,
    mode: 'managed',
    type,
    change: { actions: ['update'], before, after, after_unknown: afterUnknown }
  });

  it('classifies a Vultr plan change as a resize, ignoring computed attributes that go unknown', () => {
    const plan = {
      resource_changes: [
        instanceUpdate(
          'vultr_instance',
          { plan: 'vc2-1c-1gb', ram: 1024, label: 'x' },
          { plan: 'vc2-2c-4gb', label: 'x' },
          { ram: true }
        ),
        {
          address: 'cloudflare_dns_record.dns_records["a.example.com"]',
          mode: 'managed',
          type: 'cloudflare_dns_record',
          change: { actions: ['update'] }
        }
      ]
    };
    const c = classifyMigration(plan);
    expect(c.kind).toBe('resize');
    expect(c.resize).toEqual({
      address: 'vultr_instance.instance',
      type: 'vultr_instance',
      attribute: 'plan',
      from: 'vc2-1c-1gb',
      to: 'vc2-2c-4gb'
    });
    expect(c.otherAddresses).toEqual(['cloudflare_dns_record.dns_records["a.example.com"]']);
    expect(c.unplaced).toEqual([]);
  });

  it('classifies a Scaleway type change as a resize', () => {
    const c = classifyMigration({
      resource_changes: [
        instanceUpdate('scaleway_instance_server', { type: 'PLAY2-NANO', name: 'x' }, { type: 'PLAY2-MICRO', name: 'x' })
      ]
    });
    expect(c.kind).toBe('resize');
    expect(c.resize).toEqual({
      address: 'scaleway_instance_server.instance',
      type: 'scaleway_instance_server',
      attribute: 'type',
      from: 'PLAY2-NANO',
      to: 'PLAY2-MICRO'
    });
    expect(c.unplaced).toEqual([]);
  });

  it('refuses an instance update that changes more than the size', () => {
    const c = classifyMigration({
      resource_changes: [
        instanceUpdate('hcloud_server', { server_type: 'cx22', name: 'a' }, { server_type: 'cx32', name: 'b' })
      ]
    });
    expect(c.unplaced).toEqual(['hcloud_server.instance: update of name']);
  });

  it('treats a keep_disk-only update as harmless', () => {
    const c = classifyMigration({
      resource_changes: [instanceUpdate('hcloud_server', { keep_disk: false }, { keep_disk: true })]
    });
    expect(c.kind).toBe('none');
    expect(c.unplaced).toEqual([]);
    expect(c.otherAddresses).toEqual(['hcloud_server.instance']);
  });

  it('classifies a new Vultr volume (attached inline) as add-volume', () => {
    const c = classifyMigration({
      resource_changes: [
        {
          address: 'vultr_block_storage.volume[0]',
          mode: 'managed',
          type: 'vultr_block_storage',
          change: { actions: ['create'], before: null, after: { size_gb: 40 } }
        }
      ]
    });
    expect(c.kind).toBe('add-volume');
    expect(c.volume).toEqual({ volumeAddress: 'vultr_block_storage.volume[0]', volumeType: 'vultr_block_storage' });
    expect(c.unplaced).toEqual([]);
  });

  it('pairs a Hetzner volume with its attachment and runs alongside a resize', () => {
    const c = classifyMigration({
      resource_changes: [
        instanceUpdate('hcloud_server', { server_type: 'cx22' }, { server_type: 'cx32' }),
        { address: 'hcloud_volume.volume[0]', mode: 'managed', type: 'hcloud_volume', change: { actions: ['create'] } },
        {
          address: 'hcloud_volume_attachment.volume_attachment[0]',
          mode: 'managed',
          type: 'hcloud_volume_attachment',
          change: { actions: ['create'] }
        }
      ]
    });
    expect(c.kind).toBe('add-volume');
    expect(c.resize?.to).toBe('cx32');
    expect(c.volume?.attachmentAddress).toBe('hcloud_volume_attachment.volume_attachment[0]');
    expect(c.unplaced).toEqual([]);
  });

  describe('Scaleway volume attached through additional_volume_ids', () => {
    const scwVolume = {
      address: 'scaleway_block_volume.volume[0]',
      mode: 'managed',
      type: 'scaleway_block_volume',
      change: { actions: ['create'], before: null, after: { size_in_gb: 100, iops: 5000 }, after_unknown: { id: true } }
    };
    const scwServer = (before: object = {}, after: object = {}) =>
      instanceUpdate(
        'scaleway_instance_server',
        { type: 'PLAY2-NANO', additional_volume_ids: [], user_data: { 'cloud-init': 'a' }, ...before },
        { type: 'PLAY2-NANO', additional_volume_ids: [null], user_data: { 'cloud-init': 'a' }, ...after },
        { additional_volume_ids: [true] }
      );

    it('treats the server update as the attachment', () => {
      const c = classifyMigration({ resource_changes: [scwVolume, scwServer()] });
      expect(c.kind).toBe('add-volume');
      expect(c.volume).toEqual({
        volumeAddress: 'scaleway_block_volume.volume[0]',
        volumeType: 'scaleway_block_volume',
        attachmentAddress: 'scaleway_instance_server.instance',
        attachedByServer: true
      });
      expect(c.resize).toBeUndefined();
      expect(c.unplaced).toEqual([]);
      expect(c.otherAddresses).toEqual([]);
    });

    it('counts a whole-list unknown additional_volume_ids as the attachment', () => {
      const server = instanceUpdate(
        'scaleway_instance_server',
        { type: 'PLAY2-NANO', additional_volume_ids: [] },
        { type: 'PLAY2-NANO' },
        { additional_volume_ids: true }
      );
      const c = classifyMigration({ resource_changes: [scwVolume, server] });
      expect(c.volume?.attachmentAddress).toBe('scaleway_instance_server.instance');
      expect(c.unplaced).toEqual([]);
    });

    it('records a type change alongside the attachment', () => {
      const c = classifyMigration({ resource_changes: [scwVolume, scwServer({}, { type: 'PLAY2-MICRO' })] });
      expect(c.kind).toBe('add-volume');
      expect(c.resize).toMatchObject({ address: 'scaleway_instance_server.instance', from: 'PLAY2-NANO', to: 'PLAY2-MICRO' });
      expect(c.volume?.attachedByServer).toBe(true);
      expect(c.unplaced).toEqual([]);
    });

    it('refuses a server update that also changes user_data', () => {
      const c = classifyMigration({
        resource_changes: [scwVolume, scwServer({}, { user_data: { 'cloud-init': 'b' } })]
      });
      expect(c.unplaced).not.toEqual([]);
    });

    it('flags a Scaleway volume that nothing attaches', () => {
      const c = classifyMigration({ resource_changes: [scwVolume] });
      expect(c.unplaced).toEqual([
        'scaleway_block_volume.volume[0]: created without a change to additional_volume_ids on scaleway_instance_server'
      ]);
    });

    it('flags an additional_volume_ids change without a new volume', () => {
      const c = classifyMigration({ resource_changes: [scwServer()] });
      expect(c.unplaced).toEqual(['scaleway_instance_server.instance: additional_volume_ids changes without a new volume']);
    });
  });

  it('flags a Hetzner volume created without an attachment', () => {
    const c = classifyMigration({
      resource_changes: [
        { address: 'hcloud_volume.volume[0]', mode: 'managed', type: 'hcloud_volume', change: { actions: ['create'] } }
      ]
    });
    expect(c.unplaced).toEqual(['hcloud_volume.volume[0]: created without an hcloud_volume_attachment']);
  });

  it('classifies an instance replacement and refuses volume deletes', () => {
    const c = classifyMigration({
      resource_changes: [
        {
          address: 'digitalocean_droplet.instance',
          mode: 'managed',
          type: 'digitalocean_droplet',
          change: { actions: ['delete', 'create'] }
        },
        { address: 'digitalocean_volume.volume[0]', mode: 'managed', type: 'digitalocean_volume', change: { actions: ['delete'] } }
      ]
    });
    expect(c.kind).toBe('replace-instance');
    expect(c.unplaced).toEqual(['digitalocean_volume.volume[0]: delete (only adding a volume is supported)']);
  });

  it('ignores no-op and read changes', () => {
    const c = classifyMigration({
      resource_changes: [
        { address: 'vultr_instance.instance', mode: 'managed', type: 'vultr_instance', change: { actions: ['no-op'] } },
        { address: 'data.vultr_os.ubuntu', mode: 'data', type: 'vultr_os', change: { actions: ['read'] } }
      ]
    });
    expect(c).toEqual({ kind: 'none', otherAddresses: [], unplaced: [] });
  });
});

describe('resizeBlocker', () => {
  const resize = (from: string, to: string, type = 'vultr_instance') => ({
    address: `${type}.instance`,
    type,
    attribute: 'plan',
    from,
    to
  });

  it('allows Vultr upgrades and refuses downgrades', () => {
    expect(resizeBlocker(resize('vc2-1c-1gb', 'vc2-2c-4gb'))).toBeNull();
    expect(resizeBlocker(resize('vc2-2c-4gb', 'vc2-1c-2gb'))).toMatch(/can only be upgraded/);
    expect(resizeBlocker(resize('vc2-4c-8gb', 'vc2-6c-8gb'))).toBeNull();
  });

  it('leaves other providers and unknown plan shapes alone', () => {
    expect(resizeBlocker(resize('cx32', 'cx22', 'hcloud_server'))).toBeNull();
    expect(resizeBlocker(resize('vhf-1c-1gb-amd', 'custom'))).toBeNull();
  });
});

describe('classifyMigration provider flags', () => {
  it('treats a live-flag update on an existing Vultr volume as harmless', () => {
    const c = classifyMigration({
      resource_changes: [
        {
          address: 'vultr_block_storage.volume[0]',
          mode: 'managed',
          type: 'vultr_block_storage',
          change: { actions: ['update'], before: { live: false }, after: { live: true } }
        }
      ]
    });
    expect(c).toEqual({ kind: 'none', otherAddresses: ['vultr_block_storage.volume[0]'], unplaced: [] });
  });
});

describe('createsInstance', () => {
  const plan = (type: string, actions: string[]) => ({
    resource_changes: [{ address: `${type}.x`, mode: 'managed', type, change: { actions } }],
  });
  it('is true when a compute instance is created or replaced', () => {
    expect(createsInstance(plan('vultr_instance', ['create']))).toBe(true);
    expect(createsInstance(plan('hcloud_server', ['delete', 'create']))).toBe(true);
    expect(createsInstance(plan('scaleway_instance_server', ['create', 'delete']))).toBe(true);
  });
  it('is false for in-place updates, no-ops and other resources', () => {
    expect(createsInstance(plan('vultr_instance', ['update']))).toBe(false);
    expect(createsInstance(plan('digitalocean_droplet', ['no-op']))).toBe(false);
    expect(createsInstance(plan('cloudflare_record', ['create']))).toBe(false);
    expect(createsInstance({})).toBe(false);
  });
});
