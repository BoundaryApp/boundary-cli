import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadProjectEnv } from '../utils/env';
import { getUserConfigDir } from '../utils/paths';
import type { FetchLike } from '../providers/snapshots';
import type { CostProvider, Gap } from './types';

export interface ResolvedKey {
  provider: CostProvider;
  token: string;
  /** True when the token came from a *_BILLING_* variable. */
  billing: boolean;
}

export interface Account {
  provider: CostProvider;
  id: string;
  key: ResolvedKey;
}

/** `deployAliases` are read after `deploy`, for keys deploy accepts under other names. */
const VARS: Record<CostProvider, { billing: string; deploy: string; deployAliases?: string[] }> = {
  hetzner: { billing: 'HCLOUD_BILLING_TOKEN', deploy: 'HCLOUD_TOKEN' },
  vultr: { billing: 'VULTR_BILLING_API_KEY', deploy: 'VULTR_API_KEY' },
  digitalocean: { billing: 'DIGITALOCEAN_BILLING_TOKEN', deploy: 'DIGITALOCEAN_TOKEN' },
  scaleway: { billing: 'SCW_BILLING_SECRET_KEY', deploy: 'SCW_SECRET_KEY', deployAliases: ['TF_VAR_scaleway_secret_key', 'scaleway_secret_key'] },
};

/** Variable name for a provider's billing key, for use in gap messages. */
export function billingVariable(provider: CostProvider): string {
  return VARS[provider].billing;
}

/** Names the variable and both file locations. Never includes a token. */
export function keyFix(provider: CostProvider, scope?: string): string {
  const v = VARS[provider].billing;
  const user = join(getUserConfigDir(), `.env.${provider}`);
  return `Set ${v}${scope ? ` with ${scope}` : ''} in ${user} or the workspace's .env.${provider}.`;
}

export function resolveKey(
  workspaceRoot: string,
  environment: string,
  provider: CostProvider,
  opts: { prefer?: 'billing' | 'deploy' } = {}
): ResolvedKey | null {
  const env = loadProjectEnv(workspaceRoot, environment, provider);
  const v = VARS[provider];
  const billing = env[v.billing]?.trim();
  const deploy = [v.deploy, ...(v.deployAliases ?? [])].map((n) => env[n]?.trim()).find((x) => x);
  // Price catalogs are read with a deploy key; a billing-only token may lack that scope.
  if (opts.prefer === 'deploy' && deploy) return { provider, token: deploy, billing: false };
  if (billing) return { provider, token: billing, billing: true };
  if (deploy) return { provider, token: deploy, billing: false };
  return null;
}

function fingerprint(provider: CostProvider, token: string): string {
  return `${provider}:${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

function gap(key: ResolvedKey, kind: Gap['kind'], message: string): { gap: Gap } {
  return { gap: { kind, provider: key.provider, message, fix: keyFix(key.provider) } };
}

const ENDPOINTS: Partial<Record<CostProvider, string>> = {
  digitalocean: 'https://api.digitalocean.com/v2/account',
  vultr: 'https://api.vultr.com/v2/account',
};

export async function identifyAccount(
  key: ResolvedKey,
  fetchFn: FetchLike
): Promise<{ account: Account } | { gap: Gap }> {
  // Hetzner has no account endpoint, and Scaleway's secret key is scoped to an organization the
  // catalog doesn't need; fingerprint the token instead.
  if (key.provider === 'hetzner' || key.provider === 'scaleway') {
    return { account: { provider: key.provider, id: fingerprint(key.provider, key.token), key } };
  }

  const url = ENDPOINTS[key.provider]!;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { Authorization: `Bearer ${key.token}` }, signal: AbortSignal.timeout(10000) });
  } catch {
    // Error text is dropped: it could echo request details.
    return gap(key, 'provider_unreachable', `Could not reach ${key.provider} to identify the account.`);
  }
  if (res.status === 401 || res.status === 403) {
    return gap(key, 'rejected_key', `${key.provider} rejected the billing key (HTTP ${res.status}).`);
  }
  if (res.status === 429) {
    return gap(key, 'rate_limited', `${key.provider} rate-limited the account lookup.`);
  }
  if (!res.ok) {
    return gap(key, 'provider_unreachable', `${key.provider} account lookup failed (HTTP ${res.status}).`);
  }

  let body: any;
  try {
    body = await res.json();
  } catch {
    return gap(key, 'provider_unreachable', `${key.provider} returned an unreadable account response.`);
  }

  if (key.provider === 'digitalocean') {
    const uuid = body?.account?.uuid;
    if (typeof uuid === 'string' && uuid) {
      return { account: { provider: key.provider, id: `digitalocean:${uuid}`, key } };
    }
    return gap(key, 'provider_unreachable', 'digitalocean account response had no account.uuid.');
  }

  // Vultr: GET /v2/account returns { account: { name, email, balance, ... } } with no
  // documented account id. Vultr's API reference could not be fetched on 2026-11-20 (HTTP 403),
  // and email/name are mutable, so use the token fingerprint as for Hetzner.
  return { account: { provider: key.provider, id: fingerprint('vultr', key.token), key } };
}
