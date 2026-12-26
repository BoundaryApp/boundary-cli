import { describe, it, expect } from 'vitest';
import {
  buildImportTargets,
  sanitizeHetznerHostname,
  discoverImportAddressesFromMainTf
} from '../src/utils/terraform-import-addresses';

describe('terraform-import-addresses', () => {
  it('sanitizes Hetzner hostnames like the generator', () => {
    expect(sanitizeHetznerHostname('arweave_gateway-dev')).toBe('arweave-gateway-dev');
  });

  it('builds Hetzner addresses with volume, object storage, and DNS', () => {
    const infra = {
      networking: {
        domains: ['app.example.com', '*.wild.example.com']
      },
      storage: {
        external_volume: { enabled: true, size_gb: 500 },
        object_storage: { enabled: true, bucket: 'my-bucket' }
      }
    };
    const targets = buildImportTargets('hetzner', 'arweave_gateway', 'dev', infra);
    const addrs = targets.map((t) => t.address);
    expect(addrs).toContain('hcloud_server.instance');
    expect(addrs).toContain('hcloud_volume.volume[0]');
    expect(addrs).toContain('hcloud_volume_attachment.volume_attachment[0]');
    expect(addrs).toContain('aws_s3_bucket.object_storage');
    expect(addrs).toContain('aws_s3_bucket_public_access_block.object_storage');
    expect(addrs).toContain('cloudflare_dns_record.dns_records["app.example.com"]');
    expect(addrs).toContain('cloudflare_dns_record.dns_records["*.wild.example.com"]');
    expect(addrs.some((a) => a.includes('object_storage'))).toBe(true);
  });

  it('builds Scaleway addresses for the 2.93 template', () => {
    const infra = {
      networking: { domains: ['app.example.com'] },
      storage: { external_volume: { enabled: true, size_gb: 100 } },
    };
    const targets = buildImportTargets('scaleway', 'smoke', 'dev', infra);
    expect(targets.map((t) => t.address)).toEqual([
      'scaleway_iam_ssh_key.main[0]',
      'scaleway_instance_ip.ip',
      'scaleway_instance_server.instance',
      'scaleway_block_volume.volume[0]',
      'cloudflare_dns_record.dns_records["app.example.com"]',
    ]);
    const byAddress = Object.fromEntries(targets.map((t) => [t.address, t]));
    expect(byAddress['scaleway_iam_ssh_key.main[0]']!.optional).toBe(true);
    expect(byAddress['scaleway_iam_ssh_key.main[0]']!.hint).toMatch(/count = 0/);
    expect(byAddress['scaleway_instance_ip.ip']!.hint).toContain('{zone}/{ip_id}');
    expect(byAddress['scaleway_instance_server.instance']!.hint).toContain('{zone}/{server_id}');
    expect(byAddress['scaleway_block_volume.volume[0]']!.hint).toContain('{zone}/{volume_id}');
  });

  // The DigitalOcean provider has no importer for digitalocean_volume_attachment, so listing it
  // made `import-state` fail after importing the droplet and volume.
  it('leaves the DigitalOcean volume attachment out, since it cannot be imported', () => {
    const infra = {
      networking: { domains: ['app.example.com'] },
      storage: { external_volume: { enabled: true, size_gb: 50 } },
    };
    expect(buildImportTargets('digitalocean', 'karakeep', 'production', infra).map((t) => t.address)).toEqual([
      'digitalocean_ssh_key.main[0]',
      'digitalocean_droplet.instance',
      'digitalocean_volume.volume[0]',
      'cloudflare_dns_record.dns_records["app.example.com"]',
    ]);
  });

  it('discovers generic resource blocks and Cloudflare keys from main.tf', () => {
    const mainTf = `
resource "aws_instance" "web" {
}
resource "cloudflare_dns_record" "dns_records" {
  for_each = toset([])
}
`;
    const t = discoverImportAddressesFromMainTf(mainTf, ['a.com']);
    expect(t.some((x) => x.address === 'aws_instance.web')).toBe(true);
    expect(t.some((x) => x.address === 'cloudflare_dns_record.dns_records["a.com"]')).toBe(true);
  });
});
