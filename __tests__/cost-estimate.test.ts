import { describe, it, expect } from 'vitest';
import { estimateSegment, RULES } from '../src/cost/estimate';

const price = { currency: 'EUR' as const, hourly: 0.0063, monthly: 3.79 };
const all2026 = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z') };
const now = new Date('2026-12-01T00:00:00Z');
const d = (s: string) => new Date(s);

describe('estimateSegment', () => {
  it('10 hours costs 0.063', () => {
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-03-01T10:00:00Z'), quantity: 1 };
    expect(estimateSegment('hetzner', seg, price, all2026, now)).toBeCloseTo(0.063, 6);
  });

  it('a full 30-day month is capped at 3.79', () => {
    const seg = { startsAt: d('2026-04-01T00:00:00Z'), endsAt: d('2026-05-01T00:00:00Z'), quantity: 1 };
    expect(estimateSegment('hetzner', seg, price, all2026, now)).toBeCloseTo(3.79, 6);
  });

  it('segment across a month boundary is split and each month capped separately', () => {
    const seg = { startsAt: d('2026-10-31T23:30:00Z'), endsAt: d('2026-11-01T00:30:00Z'), quantity: 1 };
    expect(estimateSegment('hetzner', seg, price, all2026, now)).toBeCloseTo(2 * 0.0063, 6);
  });

  it('open segment stops at now', () => {
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: null, quantity: 1 };
    const at = d('2026-03-01T05:00:00Z');
    expect(estimateSegment('hetzner', seg, price, all2026, at)).toBeCloseTo(5 * 0.0063, 6);
  });

  it('quantity multiplies', () => {
    const vol = { currency: 'EUR' as const, hourly: 0.0001, monthly: 0.044 };
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-03-01T10:00:00Z'), quantity: 50 };
    expect(estimateSegment('hetzner', seg, vol, all2026, now)).toBeCloseTo(10 * 0.0001 * 50, 6);
  });

  it('clips the segment to the period', () => {
    const seg = { startsAt: d('2026-02-28T20:00:00Z'), endsAt: d('2026-03-01T04:00:00Z'), quantity: 1 };
    const march = { start: d('2026-03-01T00:00:00Z'), end: d('2026-04-01T00:00:00Z') };
    expect(estimateSegment('hetzner', seg, price, march, now)).toBeCloseTo(4 * 0.0063, 6);
  });

  it('digitalocean bills 30 seconds as 60 seconds', () => {
    const p = { currency: 'USD' as const, hourly: 0.036, monthly: 24 };
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-03-01T00:00:30Z'), quantity: 1 };
    expect(estimateSegment('digitalocean', seg, p, all2026, now)).toBeCloseTo(0.036 / 60, 8);
  });

  it('vultr full month caps at 672 hours', () => {
    const p = { currency: 'USD' as const, hourly: 0.007, monthly: 5 };
    const seg = { startsAt: d('2026-04-01T00:00:00Z'), endsAt: d('2026-05-01T00:00:00Z'), quantity: 1 };
    expect(estimateSegment('vultr', seg, p, all2026, now)).toBeCloseTo(672 * 0.007, 6);
  });

  it('digitalocean droplet has no monthly cap', () => {
    const p = { currency: 'USD' as const, hourly: 0.01, monthly: 6 };
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-04-01T00:00:00Z'), quantity: 1 };
    expect(estimateSegment('digitalocean', seg, p, all2026, now)).toBeCloseTo(744 * 0.01, 6);
  });

  it('digitalocean 100 GB volume for a full month costs at most the monthly price', () => {
    const p = { currency: 'USD' as const, hourly: 0.1 / 672, monthly: 0.1 };
    const seg = { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-04-01T00:00:00Z'), quantity: 100, kind: 'volume' };
    expect(estimateSegment('digitalocean', seg, p, all2026, now)).toBeCloseTo(10, 6);
  });

  it('hetzner segment over two full months caps each month separately', () => {
    const seg = { startsAt: d('2026-03-15T00:00:00Z'), endsAt: d('2026-05-15T00:00:00Z'), quantity: 1 };
    // March 15-31 is 408 h (under the cap), all of April is 720 h (capped), May 1-14 is 336 h (under).
    expect(estimateSegment('hetzner', seg, price, all2026, now)).toBeCloseTo(408 * 0.0063 + 3.79 + 336 * 0.0063, 6);
  });
});

describe('scaleway billing rules', () => {
  it('rounds up to whole hours and has no monthly cap', () => {
    expect(RULES.scaleway.billableHours(61 * 60_000)).toBe(2);
    expect(RULES.scaleway.monthlyCap(price, 1)).toBeNull();
  });
});
