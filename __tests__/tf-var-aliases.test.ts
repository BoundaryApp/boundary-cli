import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  applyTfVarAliases,
  normalizeProcessEnvTfVars,
  TF_VAR_ALIASES,
} from '../src/utils/tf-var-aliases';

describe('applyTfVarAliases', () => {
  it('maps clean cloudflare names to TF_VAR_*', () => {
    const out = applyTfVarAliases({
      cloudflare_api_token: 'token-abc',
      cloudflare_zone_id: 'zone-123',
    });
    expect(out['TF_VAR_cloudflare_api_token']).toBe('token-abc');
    expect(out['TF_VAR_cloudflare_zone_id']).toBe('zone-123');
    expect(out['cloudflare_api_token']).toBe('token-abc');
  });

  it('maps provider-native uppercase names', () => {
    const out = applyTfVarAliases({
      CLOUDFLARE_API_TOKEN: 'cf-token',
      VULTR_API_KEY: 'vultr-key',
      DIGITALOCEAN_TOKEN: 'do-token',
      HCLOUD_TOKEN: 'hz-token',
      SCW_ACCESS_KEY: 'scw-ak',
    });
    expect(out['TF_VAR_cloudflare_api_token']).toBe('cf-token');
    expect(out['TF_VAR_vultr_api_key']).toBe('vultr-key');
    expect(out['TF_VAR_digitalocean_token']).toBe('do-token');
    expect(out['TF_VAR_hcloud_token']).toBe('hz-token');
    expect(out['TF_VAR_scaleway_access_key']).toBe('scw-ak');
  });

  it('does not overwrite existing TF_VAR_* values', () => {
    const out = applyTfVarAliases({
      TF_VAR_cloudflare_api_token: 'from-tf-var',
      cloudflare_api_token: 'from-clean',
      CLOUDFLARE_API_TOKEN: 'from-upper',
    });
    expect(out['TF_VAR_cloudflare_api_token']).toBe('from-tf-var');
  });

  it('maps TF_VAR_hetzner_token onto TF_VAR_hcloud_token', () => {
    const out = applyTfVarAliases({
      TF_VAR_hetzner_token: 'alias-token',
    });
    expect(out['TF_VAR_hcloud_token']).toBe('alias-token');
  });

  it('reads aliases from fallback when missing in env map', () => {
    const out = applyTfVarAliases(
      { vultr_region: 'ewr' },
      { VULTR_API_KEY: 'from-process' }
    );
    expect(out['TF_VAR_vultr_region']).toBe('ewr');
    expect(out['TF_VAR_vultr_api_key']).toBe('from-process');
  });

  it('covers every documented alias target', () => {
    expect(Object.keys(TF_VAR_ALIASES).length).toBeGreaterThan(20);
    expect(TF_VAR_ALIASES['TF_VAR_cloudflare_api_token']).toContain('cloudflare_api_token');
    expect(TF_VAR_ALIASES['TF_VAR_ssh_public_key']).toContain('ssh_public_key');
  });
});

describe('normalizeProcessEnvTfVars', () => {
  const keys = [
    'cloudflare_api_token',
    'TF_VAR_cloudflare_api_token',
    'CLOUDFLARE_API_TOKEN',
  ];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('fills TF_VAR from clean name already on process.env', () => {
    process.env['cloudflare_api_token'] = 'clean-token';
    normalizeProcessEnvTfVars();
    expect(process.env['TF_VAR_cloudflare_api_token']).toBe('clean-token');
  });
});
