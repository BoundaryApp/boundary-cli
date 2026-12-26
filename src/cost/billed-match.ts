import type { LedgerRow, SegmentRow } from '../db/resource-ledger';
import type { Amount, Currency, Gap } from './types';

export interface BillingLine {
  provider: string;
  invoiceId: string;
  /** YYYY-MM */
  month: string;
  start: Date;
  end: Date;
  amount: number;
  currency: Currency;
  remoteId: string | null;
  description: string;
  product: string | null;
}

export interface AccountBilling {
  /** The account's total for `month`, from the provider's balance or pending charges. */
  monthTotal: (Amount & { month: string }) | null;
  lines: BillingLine[];
  /** Months (YYYY-MM) whose invoice lines were all obtained. A month missing here has unknown lines, not no lines. */
  linesComplete: string[];
  gaps: Gap[];
}

type StoredLine = Omit<BillingLine, 'start' | 'end'> & { start: string; end: string };

/** Lines go into billing.db as JSON, so dates are stored as ISO strings. */
export function serializeLines(lines: BillingLine[]): StoredLine[] {
  return lines.map((l) => ({ ...l, start: l.start.toISOString(), end: l.end.toISOString() }));
}

export function reviveLines(stored: StoredLine[]): BillingLine[] {
  return stored.map((l) => ({ ...l, start: new Date(l.start), end: new Date(l.end) }));
}

/** Product words each provider's invoices use for a ledger resource type, matched case-insensitively. */
export const PRODUCT_WORDS: Record<string, Record<string, string[]>> = {
  vultr: {
    instance: ['cloud compute', 'compute'],
    volume: ['block storage'],
    snapshot: ['snapshot'],
    reserved_ip: ['reserved ip'],
  },
  digitalocean: {
    instance: ['droplet'],
    volume: ['volume'],
    snapshot: ['snapshot'],
    reserved_ip: ['reserved ip', 'floating ip'],
  },
};

function productFits(provider: string, resourceType: string, line: BillingLine): boolean {
  const words = PRODUCT_WORDS[provider]?.[resourceType];
  if (!words) return false;
  const text = `${line.product ?? ''} ${line.description}`.toLowerCase();
  return words.some((w) => text.includes(w));
}

function overlaps(line: BillingLine, segments: SegmentRow[]): boolean {
  return segments.some(
    (s) => s.startsAt.getTime() <= line.end.getTime() && (s.endsAt === null || s.endsAt.getTime() >= line.start.getTime())
  );
}

const NAME_CHAR = /[A-Za-z0-9_.-]/;

/** True when `name` appears in `text` not touching a letter, digit, '-', '_' or '.', so "web-1" misses "web-10". */
function hasNameToken(text: string, name: string): boolean {
  const t = text.toLowerCase();
  const n = name.toLowerCase();
  for (let i = t.indexOf(n); i !== -1; i = t.indexOf(n, i + 1)) {
    const before = i === 0 ? '' : t[i - 1]!;
    const after = t[i + n.length] ?? '';
    if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) return true;
  }
  return false;
}

function containsStart(line: BillingLine, segments: SegmentRow[]): boolean {
  const t = line.start.getTime();
  return segments.some((s) => s.startsAt.getTime() <= t && (s.endsAt === null || s.endsAt.getTime() > t));
}

/**
 * Callers pass the ledger rows for the account's provider; rows of another provider are
 * ignored regardless. Match by remote id first. Otherwise a row qualifies when its name is a
 * whole token in the description, the product fits its type and a segment overlaps the line.
 * Among several, prefer a segment containing the line's start, then the longest name, then
 * the most recently created row.
 */
export function matchLines(
  lines: BillingLine[],
  ledger: (LedgerRow & { segments: SegmentRow[] })[]
): { matched: Map<string, BillingLine[]>; unattributed: BillingLine[] } {
  const matched = new Map<string, BillingLine[]>();
  const unattributed: BillingLine[] = [];
  for (const line of lines) {
    const rows = ledger.filter((r) => r.provider === line.provider);
    let hit = line.remoteId ? rows.find((r) => r.remoteId === line.remoteId) : undefined;
    if (!hit) {
      const candidates = rows.filter(
        (r) =>
          !!r.name &&
          hasNameToken(line.description, r.name) &&
          productFits(r.provider, r.resourceType, line) &&
          overlaps(line, r.segments)
      );
      candidates.sort(
        (a, b) =>
          Number(containsStart(line, b.segments)) - Number(containsStart(line, a.segments)) ||
          b.name!.length - a.name!.length ||
          b.createdAt.getTime() - a.createdAt.getTime()
      );
      hit = candidates[0];
    }
    if (!hit) {
      unattributed.push(line);
      continue;
    }
    const list = matched.get(hit.id);
    if (list) list.push(line);
    else matched.set(hit.id, [line]);
  }
  return { matched, unattributed };
}

/**
 * One gap per non-zero unattributed line. Gap has no level field; callers show these only in
 * debug output and count them in the table view.
 */
export function unmatchedGaps(unattributed: BillingLine[], provider: string, account: string): Gap[] {
  return unattributed
    .filter((l) => l.amount !== 0)
    .map((l) => ({
      kind: 'unmatched_invoice_line' as const,
      provider,
      account,
      message: `Invoice ${l.invoiceId} line "${l.description}" (${l.amount.toFixed(2)} ${l.currency}) matches no tracked resource.`,
    }));
}
