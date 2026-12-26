import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  resolveProvider,
  resolveRunnableProvider,
  assertProviderRunnable,
  getProviderTier,
  formatProviderHelpList,
  SUPPORTED_PROVIDERS,
  EXPERIMENTAL_PROVIDERS,
  UNSUPPORTED_PROVIDERS,
} from '../src/utils/provider-aliases';

describe('provider tiers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies supported, experimental, and unsupported', () => {
    expect(getProviderTier('hetzner')).toBe('supported');
    expect(getProviderTier('vultr')).toBe('supported');
    expect(getProviderTier('digitalocean')).toBe('supported');
    expect(getProviderTier('scaleway')).toBe('supported');
    expect(getProviderTier('oci')).toBe('experimental');
    expect(getProviderTier('aws')).toBe('unsupported');
    expect(getProviderTier('gcp')).toBe('unsupported');
    expect(getProviderTier('azure')).toBe('unsupported');
  });

  it('resolveProvider still resolves aliases without tier checks', () => {
    expect(resolveProvider('do')).toBe('digitalocean');
    expect(resolveProvider('hcloud')).toBe('hetzner');
    expect(resolveProvider('aws')).toBe('aws');
  });

  it('resolveRunnableProvider rejects unsupported providers', () => {
    for (const p of UNSUPPORTED_PROVIDERS) {
      expect(() => resolveRunnableProvider(p)).toThrow(/not supported in Boundary CLI v0\.0\.1/);
    }
  });

  it('resolveRunnableProvider allows supported providers', () => {
    for (const p of SUPPORTED_PROVIDERS) {
      expect(resolveRunnableProvider(p)).toBe(p);
    }
  });

  it('resolveRunnableProvider warns for experimental providers', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const p of EXPERIMENTAL_PROVIDERS) {
      expect(resolveRunnableProvider(p)).toBe(p);
    }
    expect(warn).toHaveBeenCalled();
    expect(assertProviderRunnable).toBeTypeOf('function');
  });

  it('formatProviderHelpList lists supported first', () => {
    const help = formatProviderHelpList();
    expect(help).toMatch(/^Supported:/);
    expect(help).toContain('hetzner');
    expect(help).toContain('Experimental:');
    expect(help).toContain('Unsupported:');
    expect(help).toContain('aws');
  });
});
