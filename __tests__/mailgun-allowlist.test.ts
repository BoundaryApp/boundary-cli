import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MailgunClient } from '../src/providers/mailgun';
import {
  extractEmailConfigFromConfig,
  isMailgunAllowlistEnabled,
  resolveAllowlistDescription,
  shouldRemoveAllowlistOnDestroy,
  parseEmailConfig,
  EmailConfigError,
} from '../src/utils/email-config';

describe('email-config', () => {
  it('parses mailgun email block with defaults', () => {
    const cfg = parseEmailConfig({
      provider: 'mailgun',
      options: { manage_ip_allowlist: true },
    });
    expect(cfg.provider).toBe('mailgun');
    expect(cfg.options?.manage_ip_allowlist).toBe(true);
    expect(cfg.options?.remove_on_destroy).toBe(true);
    expect(cfg.options?.region).toBe('us');
  });

  it('extracts email from wrapped infra config', () => {
    const cfg = extractEmailConfigFromConfig({
      infrastructure: {
        email: {
          provider: 'mailgun',
          options: { manage_ip_allowlist: true, region: 'eu' },
        },
      },
    });
    expect(cfg?.options?.region).toBe('eu');
    expect(isMailgunAllowlistEnabled(cfg)).toBe(true);
  });

  it('returns null when email block is absent', () => {
    expect(extractEmailConfigFromConfig({ infrastructure: {} })).toBeNull();
  });

  it('treats manage_ip_allowlist false as disabled', () => {
    const cfg = parseEmailConfig({
      provider: 'mailgun',
      options: { manage_ip_allowlist: false },
    });
    expect(isMailgunAllowlistEnabled(cfg)).toBe(false);
    expect(shouldRemoveAllowlistOnDestroy(cfg)).toBe(false);
  });

  it('honors remove_on_destroy false', () => {
    const cfg = parseEmailConfig({
      provider: 'mailgun',
      options: { manage_ip_allowlist: true, remove_on_destroy: false },
    });
    expect(shouldRemoveAllowlistOnDestroy(cfg)).toBe(false);
  });

  it('resolves description templates', () => {
    expect(resolveAllowlistDescription(undefined, 'app', 'prod')).toBe('boundary:app:prod');
    expect(
      resolveAllowlistDescription(
        { manage_ip_allowlist: true, remove_on_destroy: true, region: 'us', description: 'mg-{{project}}-{{environment}}' },
        'app',
        'prod'
      )
    ).toBe('mg-app-prod');
  });

  it('throws EmailConfigError on invalid provider', () => {
    expect(() =>
      extractEmailConfigFromConfig({
        infrastructure: { email: { provider: 'ses' } },
      })
    ).toThrow(EmailConfigError);
  });
});

describe('MailgunClient', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('lists allowlist entries with basic auth', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          addresses: [
            { ip_address: '1.2.3.4', description: 'boundary:app:dev' },
            { ip_address: '5.6.7.8', description: 'office' },
          ],
        }),
    });

    const client = new MailgunClient({
      apiKey: 'key-test',
      region: 'us',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const entries = await client.listAllowlist();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.ip_address).toBe('1.2.3.4');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.mailgun.net/v2/ip_whitelist',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: `Basic ${Buffer.from('api:key-test').toString('base64')}`,
        }),
      })
    );
  });

  it('uses EU endpoint when region is eu', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ addresses: [] }),
    });
    const client = new MailgunClient({
      apiKey: 'key-test',
      region: 'eu',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await client.listAllowlist();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.eu.mailgun.net/v2/ip_whitelist');
  });

  it('POSTs address and description when adding', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          addresses: [{ ip_address: '9.9.9.9', description: 'boundary:app:dev' }],
        }),
    });
    const client = new MailgunClient({
      apiKey: 'key-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await client.addAllowlistEntry('9.9.9.9', 'boundary:app:dev');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(String(init.body)).toContain('address=9.9.9.9');
    expect(String(init.body)).toContain('description=boundary%3Aapp%3Adev');
  });

  it('DELETEs with address query param', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ addresses: [] }),
    });
    const client = new MailgunClient({
      apiKey: 'key-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await client.deleteAllowlistEntry('1.2.3.4');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.mailgun.net/v2/ip_whitelist?address=1.2.3.4'
    );
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('DELETE');
  });

  it('throws when API key is missing', () => {
    const prev = process.env['MAILGUN_API_KEY'];
    const prev2 = process.env['mailgun_api_key'];
    delete process.env['MAILGUN_API_KEY'];
    delete process.env['mailgun_api_key'];
    expect(() => new MailgunClient({})).toThrow(/Mailgun API key required/);
    if (prev !== undefined) process.env['MAILGUN_API_KEY'] = prev;
    if (prev2 !== undefined) process.env['mailgun_api_key'] = prev2;
  });

  it('surfaces API error messages', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ message: 'Unauthorized' }),
    });
    const client = new MailgunClient({
      apiKey: 'bad',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(client.listAllowlist()).rejects.toThrow(/Unauthorized/);
  });
});

describe('Mailgun allowlist sync logic (unit via client sequencing)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('add-before-delete: adds new IP then deletes old tagged entries', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'GET') {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              addresses: [
                { ip_address: '1.1.1.1', description: 'boundary:app:dev' },
                { ip_address: '8.8.8.8', description: 'office' },
              ],
            }),
        };
      }
      if (method === 'POST') {
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              addresses: [
                { ip_address: '1.1.1.1', description: 'boundary:app:dev' },
                { ip_address: '2.2.2.2', description: 'boundary:app:dev' },
                { ip_address: '8.8.8.8', description: 'office' },
              ],
            }),
        };
      }
      return { ok: true, text: async () => JSON.stringify({ addresses: [] }) };
    });

    const client = new MailgunClient({
      apiKey: 'key-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const existing = await client.listAllowlist();
    const currentIp = '2.2.2.2';
    const description = 'boundary:app:dev';
    if (!existing.some((e) => e.ip_address === currentIp)) {
      await client.addAllowlistEntry(currentIp, description);
    }
    for (const entry of existing.filter(
      (e) => e.description === description && e.ip_address !== currentIp
    )) {
      await client.deleteAllowlistEntry(entry.ip_address);
    }

    expect(calls[0]).toContain('GET');
    expect(calls[1]).toContain('POST');
    expect(calls[2]).toContain('DELETE');
    expect(calls[2]).toContain('address=1.1.1.1');
    // Never delete the untagged office IP
    expect(calls.some((c) => c.includes('8.8.8.8'))).toBe(false);
  });
});
