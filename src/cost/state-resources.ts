import { collectManagedResources } from '../utils/terraform-show-parser';
import type { CostProvider, LedgerResourceType } from './types';

export interface StateResource {
  terraformAddress: string;
  remoteId: string;
  resourceType: LedgerResourceType;
  name: string | null;
  region: string | null;
  priceKey: string | null;
  quantity: number;
  createdAt: Date | null;
}

export function priceKey(provider: CostProvider, kind: string, plan: string, region: string): string {
  return `${provider}:${kind}:${plan}:${region}`;
}

interface Mapping {
  resourceType: LedgerResourceType;
  kind: string;
  /** Attribute name holding the plan, or a literal when `planLiteral` is true. */
  plan: string;
  planLiteral?: boolean;
  region: string;
  /** Attribute name holding the quantity; absent means 1. */
  quantity?: string;
  /** Ids are `{zone}/{uuid}` in state (Scaleway); keep the uuid. */
  stripZone?: boolean;
}

const MAPPINGS: Record<string, Mapping> = {
  hcloud_server: { resourceType: 'instance', kind: 'server', plan: 'server_type', region: 'location' },
  hcloud_volume: { resourceType: 'volume', kind: 'volume', plan: 'gb', planLiteral: true, region: 'location', quantity: 'size' },
  vultr_instance: { resourceType: 'instance', kind: 'instance', plan: 'plan', region: 'region' },
  vultr_block_storage: { resourceType: 'volume', kind: 'block', plan: 'block_type', region: 'region', quantity: 'size_gb' },
  digitalocean_droplet: { resourceType: 'instance', kind: 'droplet', plan: 'size', region: 'region' },
  digitalocean_volume: { resourceType: 'volume', kind: 'volume', plan: 'gb', planLiteral: true, region: 'region', quantity: 'size' },
  scaleway_instance_server: { resourceType: 'instance', kind: 'server', plan: 'type', region: 'zone', stripZone: true },
  scaleway_block_volume: { resourceType: 'volume', kind: 'volume', plan: 'iops', region: 'zone', quantity: 'size_in_gb', stripZone: true },
  scaleway_instance_ip: { resourceType: 'reserved_ip', kind: 'reserved_ip', plan: 'ip', planLiteral: true, region: 'zone', stripZone: true },
};

/** Scaleway ids carry the zone: `fr-par-1/<uuid>`. */
function stripZone(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1);
}

/** The SBS root volume is billed apart from the server; Terraform keeps it inside the server. */
function scalewayRootVolume(address: string, values: Record<string, unknown>, region: string | null): StateResource | null {
  const root = Array.isArray(values['root_volume']) ? (values['root_volume'][0] as Record<string, unknown> | undefined) : undefined;
  const volumeId = str(root?.['volume_id']);
  if (!root || !volumeId) return null;
  const size = root['size_in_gb'];
  const qty = typeof size === 'number' && size > 0 ? size : 0;
  return {
    terraformAddress: `${address}.root_volume`,
    remoteId: stripZone(volumeId),
    resourceType: 'volume',
    name: null,
    region,
    // Root volumes are created at the default 5000 IOPS.
    priceKey: region && qty > 0 ? priceKey('scaleway', 'volume', 'sbs_5000', region) : null,
    quantity: qty,
    createdAt: null,
  };
}

const SSH_KEY_TYPES = new Set(['hcloud_ssh_key', 'vultr_ssh_key', 'digitalocean_ssh_key', 'scaleway_iam_ssh_key']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function date(values: Record<string, unknown>): Date | null {
  for (const k of ['created', 'date_created', 'created_at']) {
    const s = str(values[k]);
    if (!s) continue;
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

export function extractPricedResources(provider: CostProvider, showJson: unknown): StateResource[] {
  const out: StateResource[] = [];
  for (const res of collectManagedResources(showJson)) {
    if (!res.address || !res.type) continue;
    const values = res.values ?? {};
    const rawId = values['id'];
    if (typeof rawId !== 'string' && typeof rawId !== 'number') continue;
    const remoteId = String(rawId);
    const base = {
      terraformAddress: res.address,
      remoteId,
      name: str(values['name']) ?? str(values['label']),
      createdAt: date(values),
    };

    if (SSH_KEY_TYPES.has(res.type)) {
      out.push({ ...base, resourceType: 'ssh_key', region: null, priceKey: null, quantity: 1 });
      continue;
    }
    const m = MAPPINGS[res.type];
    if (!m) continue;

    const region = str(values[m.region]);
    const rawPlan = m.planLiteral ? m.plan : values[m.plan];
    // Scaleway block volumes are priced by IOPS tier.
    const plan = res.type === 'scaleway_block_volume' ? (typeof rawPlan === 'number' ? `sbs_${rawPlan}` : null) : str(rawPlan);
    const rawQty = m.quantity ? values[m.quantity] : 1;
    const qty = typeof rawQty === 'number' ? rawQty : Number.NaN;
    const validQty = Number.isFinite(qty) && qty > 0;
    if (m.stripZone) base.remoteId = stripZone(remoteId);
    out.push({
      ...base,
      resourceType: m.resourceType,
      region,
      priceKey: plan && region && validQty ? priceKey(provider, m.kind, plan, region) : null,
      quantity: validQty ? qty : 0,
    });
    if (res.type === 'scaleway_instance_server') {
      const root = scalewayRootVolume(res.address, values, region);
      if (root) out.push(root);
    }
  }
  return out;
}
