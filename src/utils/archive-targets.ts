import { collectManagedResources } from './terraform-show-parser';

/**
 * Resource types that belong to the server and come back with `restore`: the server, its
 * volumes and attachments, firewalls, reserved IPs, SSH keys and DNS records. Anything else in
 * state (object storage, a managed database, a resource added by hand) is kept, since archive
 * can't put its contents back.
 */
const SERVER_TYPES: ReadonlySet<string> = new Set([
  'vultr_instance',
  'vultr_block_storage',
  'vultr_ssh_key',
  'vultr_reserved_ip',
  'vultr_firewall_group',
  'vultr_firewall_rule',
  'hcloud_server',
  'hcloud_volume',
  'hcloud_volume_attachment',
  'hcloud_ssh_key',
  'hcloud_primary_ip',
  'hcloud_firewall',
  'hcloud_firewall_attachment',
  'digitalocean_droplet',
  'digitalocean_volume',
  'digitalocean_volume_attachment',
  'digitalocean_ssh_key',
  'digitalocean_reserved_ip',
  'digitalocean_reserved_ip_assignment',
  'digitalocean_firewall',
  'scaleway_instance_server',
  'scaleway_instance_ip',
  'scaleway_block_volume',
  'scaleway_iam_ssh_key',
  'scaleway_instance_security_group',
  'cloudflare_record',
  'cloudflare_dns_record',
]);

/** Split the managed resources in `terraform show -json` state into what `archive` destroys and what it keeps. */
export function destroyTargets(stateJson: unknown): { destroy: string[]; keep: string[] } {
  const destroy: string[] = [];
  const keep: string[] = [];
  for (const r of collectManagedResources(stateJson)) {
    if (!r.address || !r.type) continue;
    (SERVER_TYPES.has(r.type) ? destroy : keep).push(r.address);
  }
  return { destroy, keep };
}

/** Servers, and for providers whose config attaches volumes through a separate resource, that resource's type. */
const SERVER_TYPES_WITH_ATTACHMENTS: ReadonlySet<string> = new Set(['digitalocean_droplet', 'hcloud_server']);
const VOLUME_ATTACHMENT_TYPES: Readonly<Record<string, string>> = {
  digitalocean_volume: 'digitalocean_volume_attachment',
  hcloud_volume: 'hcloud_volume_attachment',
};

/**
 * Group the destroy targets into applies run one after another. Usually that's one apply.
 *
 * DigitalOcean and Hetzner tie a volume to its server only through an attachment resource. When
 * that resource isn't in state (DigitalOcean's can't be imported, so an adopted droplet has none
 * until a deploy creates it), Terraform has no order between the server and the volume, deletes
 * both at once, and DigitalOcean refuses to delete a volume that's still attached. Deleting the
 * droplet detaches its volumes, so the server goes in an apply of its own first. Vultr and Scaleway reference the volume from the server's own config, so their order
 * holds without anything extra in state.
 */
export function destroyStages(stateJson: unknown, targets: string[]): string[][] {
  if (targets.length === 0) return [];
  const targeted = new Set(targets);
  const resources = collectManagedResources(stateJson);
  const attachedVolumeIds = new Set(
    resources
      .filter((r) => r.type && Object.values(VOLUME_ATTACHMENT_TYPES).includes(r.type))
      .map((r) => String(r.values?.['volume_id'] ?? ''))
  );
  const unattached = resources.some(
    (r) =>
      r.address &&
      r.type &&
      targeted.has(r.address) &&
      VOLUME_ATTACHMENT_TYPES[r.type] &&
      !attachedVolumeIds.has(String(r.values?.['id'] ?? ''))
  );
  if (!unattached) return [targets];
  const servers = new Set(
    resources
      .filter((r) => r.address && r.type && targeted.has(r.address) && SERVER_TYPES_WITH_ATTACHMENTS.has(r.type))
      .map((r) => r.address!)
  );
  if (servers.size === 0) return [targets];
  return [targets.filter((a) => servers.has(a)), targets.filter((a) => !servers.has(a))];
}
