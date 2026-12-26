import type { Price } from './catalog';
import type { CostProvider } from './types';

export interface BillingRules {
  /** Hours billed for a span of `ms` milliseconds within one calendar month. */
  billableHours(ms: number): number;
  /** Most that `quantity` units can cost in one calendar month; null means no cap. */
  monthlyCap(price: Price, quantity: number, kind?: string): number | null;
}

const HOUR_MS = 3_600_000;
const wholeHours = (ms: number) => Math.ceil(ms / HOUR_MS);

export const RULES: Record<CostProvider, BillingRules> = {
  // "We always round up the hourly usage of a server." https://docs.hetzner.com/cloud/billing/faq/ (checked 2026-11-20)
  hetzner: {
    billableHours: wholeHours,
    // "Your server's bill will never exceed its monthly price cap." Same FAQ (checked 2026-11-20)
    monthlyCap: (price, quantity) => price.monthly * quantity,
  },
  // "The minimum billing unit is one hour." https://docs.vultr.com/support/platform/billing/how-am-i-billed-for-my-servers (checked 2026-11-20)
  vultr: {
    billableHours: wholeHours,
    // Billed up to 672 hours a month for non-GPU products, same page (checked 2026-11-20).
    // GPU instances (730 h) are not modelled.
    monthlyCap: (price, quantity) => 672 * price.hourly * quantity,
  },
  // Billed per second, minimum 60 seconds. https://docs.digitalocean.com/products/droplets/details/pricing/ (checked 2026-11-20)
  digitalocean: {
    billableHours: (ms) => Math.max(60, Math.ceil(ms / 1000)) / 3600,
    // Droplets: v5 Droplets "do not have a monthly usage cap" (same page, checked 2026-11-20).
    // Per-GB kinds and reserved IPs: the docs for volumes, snapshots and reserved IPs
    // (docs.digitalocean.com/products/{volumes,snapshots}/details/pricing/ and
    // .../networking/reserved-ips/details/pricing/) state hourly accrual but no cap.
    // UNVERIFIED 2026-11-20: capped at the monthly price anyway so an estimate never exceeds list price.
    monthlyCap: (price, quantity, kind) =>
      kind === 'volume' || kind === 'snapshot' || kind === 'reserved_ip' ? price.monthly * quantity : null,
  },
  // "Instances are billed per hour." Scaleway docs, understanding-instance-pricing (checked 2026-11-24).
  // No monthly cap is documented there or on the block storage and flexible IP pricing pages.
  scaleway: {
    billableHours: wholeHours,
    monthlyCap: () => null,
  },
};

function nextMonthStart(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/**
 * Cost of one ledger segment inside `period`, in the price's currency. Open segments end at
 * `now`; nothing past `now` is billed. Each UTC month is capped separately by the provider's rule.
 */
export function estimateSegment(
  provider: CostProvider,
  seg: { startsAt: Date; endsAt: Date | null; quantity: number; /** price key kind, e.g. 'volume' */ kind?: string },
  price: Price,
  period: { start: Date; end: Date },
  now: Date
): number {
  const start = Math.max(seg.startsAt.getTime(), period.start.getTime());
  const end = Math.min(seg.endsAt ? seg.endsAt.getTime() : Infinity, period.end.getTime(), now.getTime());
  let total = 0;
  for (let t = start; t < end; ) {
    const stop = Math.min(end, nextMonthStart(t));
    const hours = RULES[provider].billableHours(stop - t);
    const cost = hours * price.hourly * seg.quantity;
    const cap = RULES[provider].monthlyCap(price, seg.quantity, seg.kind);
    total += cap === null ? cost : Math.min(cost, cap);
    t = stop;
  }
  return Math.round(total * 1e9) / 1e9;
}
