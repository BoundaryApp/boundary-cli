import { logger } from '../utils/logger';

export type MailgunRegion = 'us' | 'eu';

export interface MailgunAllowlistEntry {
  ip_address: string;
  description: string;
}

export interface MailgunClientOptions {
  apiKey?: string;
  region?: MailgunRegion;
  /** Override API base URL (tests). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function resolveApiKey(explicit?: string): string {
  return (
    explicit ||
    process.env['MAILGUN_API_KEY'] ||
    process.env['mailgun_api_key'] ||
    ''
  );
}

export function mailgunApiBaseUrl(region: MailgunRegion = 'us'): string {
  return region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net';
}

/**
 * Thin Mailgun IP allowlist client (account-level /v2/ip_whitelist).
 * Auth: HTTP Basic with username `api` and the private API key as password.
 */
export class MailgunClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MailgunClientOptions = {}) {
    this.apiKey = resolveApiKey(options.apiKey);
    if (!this.apiKey) {
      throw new Error(
        'Mailgun API key required (MAILGUN_API_KEY or mailgun_api_key in .env.mailgun)'
      );
    }
    this.baseUrl = options.baseUrl || mailgunApiBaseUrl(options.region ?? 'us');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private authHeader(): string {
    const token = Buffer.from(`api:${this.apiKey}`).toString('base64');
    return `Basic ${token}`;
  }

  private async request(
    method: string,
    path: string,
    body?: URLSearchParams
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
    };
    const init: RequestInit = { method, headers };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = body.toString();
    }

    const response = await this.fetchImpl(url, init);
    const text = await response.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }

    if (!response.ok) {
      const message =
        typeof data === 'object' &&
        data !== null &&
        'message' in data &&
        typeof (data as { message: unknown }).message === 'string'
          ? (data as { message: string }).message
          : `HTTP ${response.status}`;
      throw new Error(`Mailgun API error (${method} ${path}): ${message}`);
    }

    return data;
  }

  async listAllowlist(): Promise<MailgunAllowlistEntry[]> {
    logger.info('Listing Mailgun IP allowlist entries');
    const data = (await this.request('GET', '/v2/ip_whitelist')) as {
      addresses?: Array<{ ip_address?: string; description?: string }>;
    };
    const addresses = data.addresses ?? [];
    return addresses.map((entry) => ({
      ip_address: entry.ip_address ?? '',
      description: entry.description ?? '',
    }));
  }

  async addAllowlistEntry(address: string, description = ''): Promise<MailgunAllowlistEntry[]> {
    logger.info(`Adding Mailgun allowlist entry ${address}`);
    const body = new URLSearchParams();
    body.set('address', address);
    body.set('description', description);
    const data = (await this.request('POST', '/v2/ip_whitelist', body)) as {
      addresses?: Array<{ ip_address?: string; description?: string }>;
    };
    return (data.addresses ?? []).map((entry) => ({
      ip_address: entry.ip_address ?? '',
      description: entry.description ?? '',
    }));
  }

  async deleteAllowlistEntry(address: string): Promise<MailgunAllowlistEntry[]> {
    logger.info(`Deleting Mailgun allowlist entry ${address}`);
    const path = `/v2/ip_whitelist?address=${encodeURIComponent(address)}`;
    const data = (await this.request('DELETE', path)) as {
      addresses?: Array<{ ip_address?: string; description?: string }>;
    };
    return (data.addresses ?? []).map((entry) => ({
      ip_address: entry.ip_address ?? '',
      description: entry.description ?? '',
    }));
  }

  async validateCredentials(): Promise<boolean> {
    await this.listAllowlist();
    return true;
  }
}
