/**
 * Instance types boundary generates for compute.vcpus / compute.ram_gb, and reading the type a
 * deployment's Terraform state holds. Vultr's mapping is in vultr-plans.ts.
 */
import fs from 'fs-extra';
import path from 'path';
import { vultrPlanFor } from './vultr-plans';

export function digitalOceanSize(vcpus: number, ramGb: number): string {
  // Map DigitalOcean droplet sizes based on vCPUs and RAM
  // DigitalOcean sizes: s-1vcpu-1gb, s-1vcpu-2gb, s-2vcpu-2gb, s-2vcpu-4gb, etc.
  if (vcpus <= 1 && ramGb <= 1) return "s-1vcpu-1gb";
  if (vcpus <= 1 && ramGb <= 2) return "s-1vcpu-2gb";
  if (vcpus <= 2 && ramGb <= 2) return "s-2vcpu-2gb";
  if (vcpus <= 2 && ramGb <= 4) return "s-2vcpu-4gb";
  if (vcpus <= 2 && ramGb <= 8) return "s-2vcpu-8gb";
  if (vcpus <= 4 && ramGb <= 4) return "s-4vcpu-4gb";
  if (vcpus <= 4 && ramGb <= 8) return "s-4vcpu-8gb";
  if (vcpus <= 6 && ramGb <= 8) return "s-6vcpu-8gb";
  if (vcpus <= 8 && ramGb <= 16) return "s-8vcpu-16gb";
  if (vcpus <= 10 && ramGb <= 32) return "s-10vcpu-32gb";
  if (vcpus <= 12 && ramGb <= 64) return "s-12vcpu-64gb";
  if (vcpus <= 16 && ramGb <= 128) return "s-16vcpu-128gb";
  
  // Default to a reasonable size if specifications exceed available sizes
  return "s-8vcpu-16gb";
}

export function hetznerServerType(vcpus: number, ramGb: number): string {
  // Map to Hetzner Cloud server types (current cx shared vCPU series; legacy cx11-cx71 deprecated 2024)
  // cx23: 2 vCPU, 4 GB | cx33: 4 vCPU, 8 GB | cx43: 8 vCPU, 16 GB | cx53: 16 vCPU, 32 GB
  if (vcpus <= 2 && ramGb <= 4) return 'cx23';
  if (vcpus <= 4 && ramGb <= 8) return 'cx33';
  if (vcpus <= 8 && ramGb <= 16) return 'cx43';
  if (vcpus <= 16 && ramGb <= 32) return 'cx53';
  return 'cx53';
}

/**
 * Scaleway types, smallest first. Only PLAY2 and PRO2: both use block storage for the root
 * volume, so a resize never runs into a local-SSD size limit. vCPU/RAM pairs read from the public
 * product catalog (fr-par-1) on 2026-11-24.
 */
const SCALEWAY_TYPES: ReadonlyArray<{ type: string; vcpus: number; ramGb: number }> = [
  { type: 'PLAY2-PICO', vcpus: 1, ramGb: 2 },
  { type: 'PLAY2-NANO', vcpus: 2, ramGb: 4 },
  { type: 'PLAY2-MICRO', vcpus: 4, ramGb: 8 },
  { type: 'PRO2-XS', vcpus: 4, ramGb: 16 },
  { type: 'PRO2-S', vcpus: 8, ramGb: 32 },
  { type: 'PRO2-M', vcpus: 16, ramGb: 64 },
  { type: 'PRO2-L', vcpus: 32, ramGb: 128 },
];

/** The smallest PLAY2/PRO2 type covering both numbers; PRO2-L past the end of the table. */
export function scalewayServerType(vcpus: number, ramGb: number): string {
  const fit = SCALEWAY_TYPES.find((t) => vcpus <= t.vcpus && ramGb <= t.ramGb);
  return (fit ?? SCALEWAY_TYPES[SCALEWAY_TYPES.length - 1]!).type;
}

/** The Terraform resource and attribute that hold each provider's instance type. */
const INSTANCE_TYPE_ATTRIBUTE: Record<string, { type: string; attribute: string }> = {
  vultr: { type: 'vultr_instance', attribute: 'plan' },
  hetzner: { type: 'hcloud_server', attribute: 'server_type' },
  digitalocean: { type: 'digitalocean_droplet', attribute: 'size' },
  scaleway: { type: 'scaleway_instance_server', attribute: 'type' },
};

/** The instance type deploy would generate for this config, or null when it can't tell. */
export function wantedInstanceType(provider: string, config: unknown): string | null {
  const compute = (config as any)?.infrastructure?.compute;
  const vcpus = Number(compute?.vcpus);
  const ramGb = Number(compute?.ram_gb);
  if (!Number.isFinite(vcpus) || !Number.isFinite(ramGb)) return null;
  try {
    if (provider === 'vultr') return vultrPlanFor(vcpus, ramGb).id;
    if (provider === 'hetzner') return hetznerServerType(vcpus, ramGb);
    if (provider === 'digitalocean') return digitalOceanSize(vcpus, ramGb);
    if (provider === 'scaleway') return scalewayServerType(vcpus, ramGb);
  } catch {
    return null;
  }
  return null;
}

/** The instance type recorded in `<workingDir>/terraform.tfstate`, or null without one. */
export async function stateInstanceType(provider: string, workingDir: string): Promise<string | null> {
  const want = INSTANCE_TYPE_ATTRIBUTE[provider];
  if (!want) return null;
  const file = path.join(workingDir, 'terraform.tfstate');
  let state: any;
  try {
    state = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
  for (const r of state?.resources ?? []) {
    if (r?.mode !== 'managed' || r?.type !== want.type || r?.name !== 'instance') continue;
    const value = r?.instances?.[0]?.attributes?.[want.attribute];
    return typeof value === 'string' && value ? value : null;
  }
  return null;
}

/**
 * A resize infra.json asks for that the server doesn't have yet. Reads only local files: no
 * Terraform run and no provider API call.
 */
export async function pendingResize(
  provider: string,
  config: unknown,
  workingDir: string
): Promise<{ current: string; wanted: string } | null> {
  const wanted = wantedInstanceType(provider, config);
  if (!wanted) return null;
  const current = await stateInstanceType(provider, workingDir);
  if (!current || current === wanted) return null;
  return { current, wanted };
}
