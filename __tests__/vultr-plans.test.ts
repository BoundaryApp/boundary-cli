import { describe, it, expect } from 'vitest';
import { VULTR_PLANS, vultrPlanFor } from '../src/utils/vultr-plans';
import { parseVultrPlan } from '../src/utils/terraform-plan-parser';

describe('vultrPlanFor', () => {
  it('returns the exact plan when one matches', () => {
    expect(vultrPlanFor(1, 2).id).toBe('vc2-1c-2gb');
    expect(vultrPlanFor(2, 4).id).toBe('vc2-2c-4gb');
    expect(vultrPlanFor(24, 96).id).toBe('vc2-24c-96gb');
  });

  it('picks the smallest plan with at least the requested vCPUs and RAM', () => {
    expect(vultrPlanFor(2, 8).id).toBe('vc2-4c-8gb');
    expect(vultrPlanFor(4, 4).id).toBe('vc2-4c-8gb');
    expect(vultrPlanFor(3, 6).id).toBe('vc2-4c-8gb');
    expect(vultrPlanFor(6, 8).id).toBe('vc2-6c-16gb');
    expect(vultrPlanFor(8, 16).id).toBe('vc2-8c-32gb');
    expect(vultrPlanFor(1, 1.5).id).toBe('vc2-1c-2gb');
    expect(vultrPlanFor(12, 48).id).toBe('vc2-16c-64gb');
  });

  it('refuses sizes larger than every plan, naming the valid sizes', () => {
    expect(() => vultrPlanFor(16, 128)).toThrow(/No Vultr plan has 16 vCPUs and 128 GB RAM.*24 vCPU \/ 96 GB/);
    expect(() => vultrPlanFor(32, 8)).toThrow(/1 vCPU \/ 1 GB, 1 vCPU \/ 2 GB/);
  });

  it('refuses missing or non-positive sizes', () => {
    expect(() => vultrPlanFor(undefined as unknown as number, 2)).toThrow(/must be positive numbers/);
    expect(() => vultrPlanFor(2, 0)).toThrow(/must be positive numbers/);
  });

  it('lists plans the plan parser reads back to the same size', () => {
    for (const p of VULTR_PLANS) {
      expect(parseVultrPlan(p.id)).toEqual({ vcpus: p.vcpus, ramGb: p.ramGb });
    }
  });
});
