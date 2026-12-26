import type { FetchLike } from '../providers/snapshots';
import { billingVariable, keyFix, type Account } from './accounts';
import { CatalogFetchError, getPages, num } from './catalog-http';
import { reviveLines, serializeLines, type AccountBilling, type BillingLine } from './billed-match';
import type { BillingStore } from './billing-store';
import type { Gap } from './types';

const API = 'https://api.digitalocean.com/v2';
const HOUR_MS = 60 * 60 * 1000;
const OPTS = { what: 'billing data', forbiddenKind: 'missing_scope' } as const;

const nextLink = (body: any): string | null => {
  const next: unknown = body?.links?.pages?.next;
  return typeof next === 'string' && next.startsWith(`${API}/`) ? next : null;
};

/**
 * Line ids: the API reference (https://docs.digitalocean.com/reference/api/reference/billing/,
 * read 2026-11-20) describes resource_id as the numeric id of the billed resource and
 * resource_uuid as its UUID form; both are optional. It does not say resource_id is the
 * Droplet id that Terraform's digitalocean_droplet uses, and that was not checked against a
 * real invoice. We take resource_id first and fall back to resource_uuid, so a ledger row
 * whose remote id is the numeric droplet id matches when resource_id is present.
 */
function toLine(item: any, invoiceId: string, month: string): BillingLine | null {
  const amount = num(item?.amount);
  const start = new Date(item?.start_time);
  const end = new Date(item?.end_time);
  if (amount === null || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const id = item.resource_id ?? item.resource_uuid;
  return {
    provider: 'digitalocean',
    invoiceId,
    month,
    start,
    end,
    amount,
    currency: 'USD',
    remoteId: id === undefined || id === null || id === '' ? null : String(id),
    description: String(item.description ?? ''),
    product: item.product ? String(item.product) : null,
  };
}

async function fetchItems(token: string, fetchFn: FetchLike, path: string, invoiceId: string, month: string): Promise<BillingLine[]> {
  const bodies = await getPages(fetchFn, 'digitalocean', `${API}${path}?per_page=200`, token, nextLink, OPTS);
  return bodies
    .flatMap((b) => (Array.isArray(b?.invoice_items) ? b.invoice_items : []))
    .map((i) => toLine(i, invoiceId, month))
    .filter((l): l is BillingLine => l !== null);
}

export async function fetchDigitalOceanBilling(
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
      let usage = cached<number>('do:balance');
      if (usage === null) {
        const [body] = await getPages(fetchFn, 'digitalocean', `${API}/customers/my/balance`, token, () => null, OPTS);
        usage = num(body?.month_to_date_usage);
        if (usage === null) throw new CatalogFetchError('provider_unreachable', 'digitalocean returned an unexpected balance response.');
        put('do:balance', usage);
      }
      out.monthTotal = { currency: 'USD', amount: usage, source: 'billed', month: current };

      let preview = cached<ReturnType<typeof serializeLines>>('do:preview');
      if (preview === null) {
        const lines = await fetchItems(token, fetchFn, '/customers/my/invoices/preview', 'preview', current);
        preview = serializeLines(lines);
        put('do:preview', preview);
      }
      out.lines.push(...reviveLines(preview));
      out.linesComplete.push(current);
    }

    const closedMonths = months.filter((m) => m !== current);
    if (closedMonths.length > 0) {
      let list = cached<{ uuid: string; period: string }[]>('do:invoices');
      if (list === null) {
        const bodies = await getPages(fetchFn, 'digitalocean', `${API}/customers/my/invoices?per_page=200`, token, nextLink, OPTS);
        list = bodies
          .flatMap((b) => (Array.isArray(b?.invoices) ? b.invoices : []))
          .filter((i: any) => typeof i?.invoice_uuid === 'string' && typeof i?.invoice_period === 'string')
          .map((i: any) => ({ uuid: i.invoice_uuid as string, period: i.invoice_period as string }));
        put('do:invoices', list);
      }
      for (const inv of list.filter((i) => closedMonths.includes(i.period))) {
        // Closed invoices don't change, so they are stored without expiry and ignore `refresh`.
        let stored = store.getClosedInvoice<ReturnType<typeof serializeLines>>(account.id, inv.uuid);
        if (stored === null) {
          const lines = await fetchItems(token, fetchFn, `/customers/my/invoices/${inv.uuid}`, inv.uuid, inv.period);
          stored = serializeLines(lines);
          store.putClosedInvoice(account.id, inv.uuid, stored);
        }
        out.lines.push(...reviveLines(stored));
        if (!out.linesComplete.includes(inv.period)) out.linesComplete.push(inv.period);
      }
    }
  } catch (err) {
    if (!(err instanceof CatalogFetchError)) throw err;
    const gap: Gap = { kind: err.kind, provider: 'digitalocean', account: account.id, message: err.message };
    if (err.kind === 'missing_scope') {
      gap.message = `digitalocean denied access to billing data; ${billingVariable('digitalocean')} needs billing:read.`;
      gap.fix = keyFix('digitalocean', 'billing:read');
      out.monthTotal = null;
      out.lines = [];
      out.linesComplete = [];
    } else if (err.kind === 'rejected_key') {
      gap.fix = keyFix('digitalocean');
    }
    out.gaps.push(gap);
  }
  return out;
}
