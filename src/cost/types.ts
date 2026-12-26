export type CostProvider = 'hetzner' | 'vultr' | 'digitalocean' | 'scaleway';
export type Currency = 'EUR' | 'USD';
export type CostSource = 'billed' | 'estimated' | 'backfilled';
export interface Amount {
  currency: Currency;
  amount: number;
  source: CostSource;
}
export interface AmountSet {
  partial: boolean;
  amounts: Amount[];
}
export type GapKind =
  | 'missing_key'
  | 'missing_scope'
  | 'rejected_key'
  | 'provider_unreachable'
  | 'rate_limited'
  | 'unsupported'
  | 'no_price'
  | 'unmatched_invoice_line'
  | 'workspace_missing'
  | 'invalid_config'
  | 'unknown_project';
export interface Gap {
  kind: GapKind;
  provider?: string;
  account?: string;
  workspace?: string;
  project?: string;
  environment?: string;
  remoteId?: string;
  message: string;
  fix?: string;
}
export type LedgerResourceType = 'instance' | 'volume' | 'snapshot' | 'reserved_ip' | 'ssh_key';
