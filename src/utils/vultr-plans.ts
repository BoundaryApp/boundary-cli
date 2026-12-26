export interface VultrPlan {
  id: string;
  vcpus: number;
  ramGb: number;
}

/**
 * Vultr regular cloud compute plans (`GET https://api.vultr.com/v2/plans?type=vc2`, 2026-11-03),
 * cheapest first. The 0.5 GB plans are left out: one is IPv6-only and the others aren't sold in
 * most regions.
 */
export const VULTR_PLANS: readonly VultrPlan[] = [
  { id: 'vc2-1c-1gb', vcpus: 1, ramGb: 1 },
  { id: 'vc2-1c-2gb', vcpus: 1, ramGb: 2 },
  { id: 'vc2-2c-2gb', vcpus: 2, ramGb: 2 },
  { id: 'vc2-2c-4gb', vcpus: 2, ramGb: 4 },
  { id: 'vc2-4c-8gb', vcpus: 4, ramGb: 8 },
  { id: 'vc2-6c-16gb', vcpus: 6, ramGb: 16 },
  { id: 'vc2-8c-32gb', vcpus: 8, ramGb: 32 },
  { id: 'vc2-16c-64gb', vcpus: 16, ramGb: 64 },
  { id: 'vc2-24c-96gb', vcpus: 24, ramGb: 96 }
];

/**
 * Smallest Vultr plan with at least `vcpus` and `ramGb`. Throws when no plan is that large,
 * so generation stops before Terraform asks Vultr for a plan that doesn't exist.
 */
export function vultrPlanFor(vcpus: number, ramGb: number): VultrPlan {
  if (!(vcpus > 0) || !(ramGb > 0)) {
    throw new Error(`compute.vcpus and compute.ram_gb must be positive numbers to pick a Vultr plan (got ${vcpus} and ${ramGb}).`);
  }
  const plan = VULTR_PLANS.find((p) => p.vcpus >= vcpus && p.ramGb >= ramGb);
  if (!plan) {
    const sizes = VULTR_PLANS.map((p) => `${p.vcpus} vCPU / ${p.ramGb} GB`).join(', ');
    throw new Error(
      `No Vultr plan has ${vcpus} vCPUs and ${ramGb} GB RAM. Set compute.vcpus and compute.ram_gb to fit one of: ${sizes}.`
    );
  }
  return plan;
}
