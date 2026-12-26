import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CredentialValidator, checkVultrApiKey } from '../src/utils/credentials';

const respond = (status: number) => vi.fn().mockResolvedValue(new Response('{}', { status }));

describe('checkVultrApiKey', () => {
  it('sends the key as a bearer header', async () => {
    const fetchImpl = respond(200);
    expect(await checkVultrApiKey('KEY', fetchImpl)).toBe('valid');
    expect(fetchImpl.mock.calls[0]![1].headers).toEqual({ Authorization: 'Bearer KEY' });
  });

  it('rejects on 401 and 403', async () => {
    expect(await checkVultrApiKey('KEY', respond(401))).toBe('rejected');
    expect(await checkVultrApiKey('KEY', respond(403))).toBe('rejected');
  });

  it('reports other failures as unreachable, not as a bad key', async () => {
    expect(await checkVultrApiKey('KEY', respond(503))).toEqual({ unreachable: 'HTTP 503' });
    const offline = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    expect(await checkVultrApiKey('KEY', offline)).toEqual({ unreachable: 'getaddrinfo ENOTFOUND' });
  });
});

describe('validateVultrCredentialsInteractive', () => {
  let validator: CredentialValidator;
  let save: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    validator = new CredentialValidator();
    save = vi.spyOn(validator as any, 'saveVultrApiKey').mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not re-save a key read from env files', async () => {
    vi.stubGlobal('fetch', respond(200));
    const result = await validator.validateVultrCredentialsInteractive({ TF_VAR_vultr_api_key: 'KEY' }, 'production');
    expect(result).toMatchObject({ isValid: true, message: 'Vultr API key is valid' });
    expect(save).not.toHaveBeenCalled();
  });

  it('saves a key entered at the prompt', async () => {
    vi.stubGlobal('fetch', respond(200));
    vi.spyOn(validator as any, 'promptForCredential').mockResolvedValue('TYPED');
    const result = await validator.validateVultrCredentialsInteractive({}, 'production');
    expect(result.isValid).toBe(true);
    expect(save).toHaveBeenCalledWith('TYPED', 'production');
  });

  it('fails on a rejected key and saves nothing', async () => {
    vi.stubGlobal('fetch', respond(401));
    vi.spyOn(validator as any, 'promptForCredential').mockResolvedValue('WRONG');
    const result = await validator.validateVultrCredentialsInteractive({}, 'production');
    expect(result).toMatchObject({ isValid: false, message: 'Invalid Vultr API key' });
    expect(save).not.toHaveBeenCalled();
  });

  it('continues when Vultr is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await validator.validateVultrCredentialsInteractive({ TF_VAR_vultr_api_key: 'KEY' }, 'production');
    expect(result).toMatchObject({ isValid: true, message: 'Vultr API key could not be verified' });
  });
});
