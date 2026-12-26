import type { Provider } from '../types';
import chalk from 'chalk';

/**
 * Provider alias mapping
 * Maps short aliases to full provider names
 */
export const PROVIDER_ALIASES: Record<string, Provider> = {
  'do': 'digitalocean',
  'scw': 'scaleway',
  'aws': 'aws',
  'gcp': 'gcp',
  'azure': 'azure',
  'oci': 'oci',
  'vultr': 'vultr',
  'digitalocean': 'digitalocean',
  'scaleway': 'scaleway',
  'hcloud': 'hetzner',
  'hetzner': 'hetzner'
};

/**
 * Reverse mapping from full provider names to their primary alias
 */
export const PROVIDER_PRIMARY_ALIASES: Record<Provider, string> = {
  'aws': 'aws',
  'gcp': 'gcp',
  'azure': 'azure',
  'oci': 'oci',
  'scaleway': 'scw',
  'vultr': 'vultr',
  'digitalocean': 'do',
  'hetzner': 'hcloud'
};

/** Fully supported in Boundary CLI v0.0.1 */
export const SUPPORTED_PROVIDERS: readonly Provider[] = [
  'hetzner',
  'vultr',
  'digitalocean',
  'scaleway'
] as const;

/** Generators exist; use at your own risk; not covered by v0.0.1 docs promise */
export const EXPERIMENTAL_PROVIDERS: readonly Provider[] = [
  'oci'
] as const;

/** Stub templates only — rejected by the CLI */
export const UNSUPPORTED_PROVIDERS: readonly Provider[] = [
  'aws',
  'gcp',
  'azure'
] as const;

export type ProviderTier = 'supported' | 'experimental' | 'unsupported';

export function getProviderTier(provider: Provider): ProviderTier {
  if ((SUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
    return 'supported';
  }
  if ((EXPERIMENTAL_PROVIDERS as readonly string[]).includes(provider)) {
    return 'experimental';
  }
  return 'unsupported';
}

/**
 * Resolve a provider name or alias to the canonical provider name (no tier checks).
 */
export function resolveProvider(providerOrAlias: string): Provider {
  const normalized = providerOrAlias.toLowerCase();
  const resolved = PROVIDER_ALIASES[normalized];

  if (!resolved) {
    throw new Error(
      `Unknown provider or alias: ${providerOrAlias}. ${formatProviderHelpList()}`
    );
  }

  return resolved;
}

/**
 * Resolve a provider and enforce v0.0.1 tiers:
 * - unsupported (aws/gcp/azure) → throw
 * - experimental (oci) → warn, then allow
 * - supported → allow
 */
export function resolveRunnableProvider(providerOrAlias: string): Provider {
  const resolved = resolveProvider(providerOrAlias);
  assertProviderRunnable(resolved);
  return resolved;
}

export function assertProviderRunnable(provider: Provider): void {
  const tier = getProviderTier(provider);
  if (tier === 'unsupported') {
    throw new Error(
      `Provider "${provider}" is not supported in Boundary CLI v0.0.1 ` +
        `(templates are stubs). ${formatProviderHelpList()}`
    );
  }
  if (tier === 'experimental') {
    console.warn(
      chalk.yellow(
        `⚠️  Provider "${provider}" is experimental in v0.0.1. ` +
          `Supported providers: ${SUPPORTED_PROVIDERS.join(', ')}. Proceeding anyway…`
      )
    );
  }
}

/** Help string for Commander `.argument` / `.option` descriptions */
export function formatProviderHelpList(): string {
  const supported = SUPPORTED_PROVIDERS.map((p) => {
    const aliases = getProviderAliases(p).filter((a) => a !== p);
    return aliases.length > 0 ? `${p} (aliases: ${aliases.join(', ')})` : p;
  }).join(', ');

  const experimental = EXPERIMENTAL_PROVIDERS.join(', ');
  return `Supported: ${supported}. Experimental: ${experimental}. Unsupported: ${UNSUPPORTED_PROVIDERS.join(', ')}`;
}

/**
 * Get the primary alias for a provider
 */
export function getProviderAlias(provider: Provider): string {
  return PROVIDER_PRIMARY_ALIASES[provider];
}

/**
 * Get all aliases for a provider
 */
export function getProviderAliases(provider: Provider): string[] {
  const aliases: string[] = [];

  for (const [alias, resolvedProvider] of Object.entries(PROVIDER_ALIASES)) {
    if (resolvedProvider === provider) {
      aliases.push(alias);
    }
  }

  return aliases;
}

/**
 * Get all providers and their aliases (all tiers; for introspection).
 * Prefer {@link formatProviderHelpList} for CLI help.
 */
export function getAllProvidersWithAliases(): Record<Provider, string[]> {
  const result: Record<Provider, string[]> = {} as Record<Provider, string[]>;

  for (const provider of Object.values(PROVIDER_ALIASES)) {
    if (!result[provider]) {
      result[provider] = getProviderAliases(provider);
    }
  }

  return result;
}

/**
 * Providers shown as first-class in help (supported + experimental).
 */
export function getPublicProvidersWithAliases(): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const provider of [...SUPPORTED_PROVIDERS, ...EXPERIMENTAL_PROVIDERS]) {
    result[provider] = getProviderAliases(provider);
  }
  return result;
}

/**
 * Check if a string is a valid provider or alias (any tier, including unsupported).
 */
export function isValidProvider(providerOrAlias: string): boolean {
  try {
    resolveProvider(providerOrAlias);
    return true;
  } catch {
    return false;
  }
}
