import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialValidator } from '../src/utils/credentials';
import { loadProjectEnv } from '../src/utils/env';

vi.mock('../src/utils/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/env')>()),
  loadProjectEnv: vi.fn()
}));

// The env.<provider>.example files document the names without TF_VAR_ as preferred,
// so preflight has to accept them.
describe('CredentialValidator with the names the example env files document', () => {
  const validator = new CredentialValidator('/nonexistent-workspace');
  beforeEach(() => vi.mocked(loadProjectEnv).mockReset());

  it('accepts digitalocean_token and digitalocean_region', async () => {
    vi.mocked(loadProjectEnv).mockReturnValue({ digitalocean_token: 'tok', digitalocean_region: 'sfo3' });

    const result = await validator.validateCredentials('digitalocean', 'production');

    expect(result).toEqual({ isValid: true, message: 'DigitalOcean credentials found in .env files' });
  });

  it('still reports a missing DigitalOcean token', async () => {
    vi.mocked(loadProjectEnv).mockReturnValue({ digitalocean_region: 'sfo3' });

    const result = await validator.validateCredentials('digitalocean', 'production');

    expect(result.isValid).toBe(false);
    expect(result.message).toBe('DigitalOcean credentials incomplete');
  });

  it('accepts vultr_api_key', async () => {
    vi.mocked(loadProjectEnv).mockReturnValue({ vultr_api_key: 'key' });

    const result = await validator.validateCredentials('vultr', 'production');

    expect(result).toEqual({ isValid: true, message: 'Vultr credentials found in .env files' });
  });
});
