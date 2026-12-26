import type { FetchLike } from '../providers/snapshots';
import { keyFix, type Account } from './accounts';
import { CatalogFetchError, getPages, num } from './catalog-http';
import { reviveLines, serializeLines, type AccountBilling, type BillingLine } from './billed-match';
import type { BillingStore } from './billing-store';
import type { Gap } from './types';

const API = 'https://api.vultr.com/v2';
const HOUR_MS = 60 * 60 * 1000;
const OPTS = { what: 'billing data' } as const;

// Vultr pages with a cursor in meta.links.next; the next URL is rebuilt on our own origin.
const nextOf = (firstUrl: string) => (body: any): string | null => {
  const cursor: unknown = body?.meta?.links?.next;
  return typeof cursor === 'string' && cursor ? `${firstUrl}&cursor=${encodeURIComponent(cursor)}` : null;
};

function toLine(item: any, invoiceId: string): BillingLine | null {
  const amount = num(item?.total);
  const start = new Date(item?.start_date);
  const end = new Date(item?.end_date);
  if (amount === null || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return {
    provider: 'vultr',
    invoiceId,
    month: start.toISOString().slice(0, 7),
    start,
    end,
    amount,
    currency: 'USD',
    // Vultr invoice items carry no resource id; matching falls back to label and dates.
    remoteId: null,
    description: String(item.description ?? ''),
    product: item.product ? String(item.product) : null,
  };
}

function nextMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}

export async function fetchVultrBilling(
  account: Account,
  months: string[],
  store: BillingStore,
  fetchFn: FetchLike,
  now: Date,
  refresh: boolean
): Promise<AccountBilling> {
  const token = account.key.token;
  const out: AccountBilling = { monthTotal: null, lines: [], linesComplete: [], gaps: [] };
  const current = now.toISOString().slice(0, 7);
  const cached = <T>(key: string): T | null => (refresh ? null : store.getCached<T>(`${account.id}:${key}`, HOUR_MS, now));
  const put = (key: string, v: unknown) => store.putCached(`${account.id}:${key}`, v, now);

  try {
    if (months.includes(current)) {
      let pending = cached<number>('vultr:pending');
      if (pending === null) {
        const [body] = await getPages(fetchFn, 'vultr', `${API}/account`, token, () => null, OPTS);
        pending = num(body?.account?.pending_charges);
        if (pending === null) throw new CatalogFetchError('provider_unreachable', 'vultr returned an unexpected account response.');
        put('vultr:pending', pending);
      }
      out.monthTotal = { currency: 'USD', amount: pending, source: 'billed', month: current };
    }

    // Vultr has no invoice preview, so the open month has a total but no lines. An invoice
    // for month M may be dated early in M+1, so invoices dated in a requested month or the
    // month after are fetched, and lines are filtered by the month they start in.
    const wanted = new Set(months.filter((m) => m !== current));
    const dated = new Set([...wanted, ...[...wanted].map(nextMonth)]);
    if (wanted.size > 0) {
      let list = cached<{ id: string; month: string }[]>('vultr:invoices');
      if (list === null) {
        const first = `${API}/billing/invoices?per_page=500`;
        const bodies = await getPages(fetchFn, 'vultr', first, token, nextOf(first), OPTS);
        list = bodies
          .flatMap((b) => (Array.isArray(b?.billing_invoices) ? b.billing_invoices : []))
          .filter((i: any) => i?.id !== undefined && typeof i?.date === 'string')
          .map((i: any) => ({ id: String(i.id), month: String(i.date).slice(0, 7) }));
        put('vultr:invoices', list);
      }
      for (const inv of list.filter((i) => dated.has(i.month))) {
        let stored = store.getClosedInvoice<ReturnType<typeof serializeLines>>(account.id, inv.id);
        if (stored === null) {
          const first = `${API}/billing/invoices/${encodeURIComponent(inv.id)}/items?per_page=500`;
          const bodies = await getPages(fetchFn, 'vultr', first, token, nextOf(first), OPTS);
          stored = serializeLines(
            bodies
              .flatMap((b) => (Array.isArray(b?.invoice_items) ? b.invoice_items : []))
              .map((i) => toLine(i, inv.id))
              .filter((l): l is BillingLine => l !== null)
          );
          store.putClosedInvoice(account.id, inv.id, stored);
        }
        const here = reviveLines(stored).filter((l) => wanted.has(l.month));
        out.lines.push(...here);
        for (const l of here) if (!out.linesComplete.includes(l.month)) out.linesComplete.push(l.month);
      }
    }
  } catch (err) {
    if (!(err instanceof CatalogFetchError)) throw err;
    const gap: Gap = { kind: err.kind, provider: 'vultr', account: account.id, message: err.message };
    if (err.kind === 'rejected_key') gap.fix = keyFix('vultr');
    out.gaps.push(gap);
  }
  return out;
}
