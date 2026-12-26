import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveKey, identifyAccount } from '../src/cost/accounts';

const TOKEN = 'tok-secret-abcdef-123456';

function res(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('cost accounts', () => {
  let ws: string;
  let xdg: string;
  let prevXdg: string | undefined;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'acct-ws-'));
    xdg = mkdtempSync(join(tmpdir(), 'acct-xdg-'));
    prevXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = xdg;
  });
  afterEach(() => {
    if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = prevXdg;
    rmSync(ws, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  });

  it('billing variable wins over deploy variable', () => {
    writeFileSync(join(ws, '.env'), 'HCLOUD_TOKEN=deploy\nHCLOUD_BILLING_TOKEN=billing\n');
    expect(resolveKey(ws, 'prod', 'hetzner')).toEqual({ provider: 'hetzner', token: 'billing', billing: true });
  });

  it('falls back to the deploy key', () => {
    writeFileSync(join(ws, '.env'), 'VULTR_API_KEY=deploy\n');
    expect(resolveKey(ws, 'prod', 'vultr')).toEqual({ provider: 'vultr', token: 'deploy', billing: false });
  });

  it('whitespace billing value falls back to the deploy key', () => {
    writeFileSync(join(ws, '.env'), 'HCLOUD_BILLING_TOKEN=   \nHCLOUD_TOKEN= deploy \n');
    expect(resolveKey(ws, 'prod', 'hetzner')).toEqual({ provider: 'hetzner', token: 'deploy', billing: false });
  });

  it('vultr 200 returns the fingerprint id', async () => {
    const r = await identifyAccount(
      { provider: 'vultr', token: TOKEN, billing: false },
      async () => res(200, { account: { name: 'x', email: 'a@example.com' } })
    );
    if (!('account' in r)) throw new Error('expected account');
    expect(r.account.id).toMatch(/^vultr:[0-9a-f]{12}$/);
  });

  it('timeout gives provider_unreachable', async () => {
    const r = await identifyAccount(
      { provider: 'digitalocean', token: TOKEN, billing: false },
      async () => { throw new DOMException('timed out', 'TimeoutError'); }
    );
    if (!('gap' in r)) throw new Error('expected gap');
    expect(r.gap.kind).toBe('provider_unreachable');
  });

  it('scaleway uses SCW_BILLING_SECRET_KEY, then SCW_SECRET_KEY, then scaleway_secret_key', () => {
    writeFileSync(join(ws, '.env'), 'scaleway_secret_key=clean\n');
    expect(resolveKey(ws, 'prod', 'scaleway')).toEqual({ provider: 'scaleway', token: 'clean', billing: false });
    writeFileSync(join(ws, '.env'), 'SCW_SECRET_KEY=deploy\nSCW_BILLING_SECRET_KEY=billing\n');
    expect(resolveKey(ws, 'prod', 'scaleway')).toEqual({ provider: 'scaleway', token: 'billing', billing: true });
  });

  it('scaleway id is a token fingerprint and needs no API call', async () => {
    const calls: string[] = [];
    const r = await identifyAccount({ provider: 'scaleway', token: TOKEN, billing: false }, async (u) => { calls.push(u); return res(200); });
    expect(calls).toEqual([]);
    if (!('account' in r)) throw new Error('expected account');
    expect(r.account.id).toMatch(/^scaleway:[0-9a-f]{12}$/);
    expect(r.account.id).not.toContain(TOKEN.slice(4));
  });

  it('returns null with no key', () => {
    expect(resolveKey(ws, 'prod', 'digitalocean')).toBeNull();
  });

  it('hetzner id is a 12-char fingerprint and the token never appears in the result JSON', async () => {
    const key = { provider: 'hetzner' as const, token: TOKEN, billing: false };
    const calls: string[] = [];
    const r = await identifyAccount(key, async (u) => { calls.push(u); return res(200); });
    expect(calls).toEqual([]);
    if (!('account' in r)) throw new Error('expected account');
    expect(r.account.id).toMatch(/^hetzner:[0-9a-f]{12}$/);
    const rejected = await identifyAccount(
      { provider: 'digitalocean', token: TOKEN, billing: true },
      async () => res(401)
    );
    const net = await identifyAccount(
      { provider: 'vultr', token: TOKEN, billing: false },
      async () => { throw new Error(`boom ${TOKEN}`); }
    );
    const ok = await identifyAccount(
      { provider: 'digitalocean', token: TOKEN, billing: false },
      async () => res(200, { account: { uuid: 'u-1' } })
    );
    for (const x of [r.account.id, rejected, net]) expect(JSON.stringify(x)).not.toContain(TOKEN);
    expect('account' in ok && ok.account.id).toBe('digitalocean:u-1');
  });

  it('digitalocean 401 gives rejected_key', async () => {
    const r = await identifyAccount({ provider: 'digitalocean', token: TOKEN, billing: true }, async () => res(401));
    if (!('gap' in r)) throw new Error('expected gap');
    expect(r.gap.kind).toBe('rejected_key');
    expect(r.gap.fix).toContain('DIGITALOCEAN_BILLING_TOKEN');
    expect(r.gap.fix).toContain(join(xdg, 'boundary', '.env.digitalocean'));
    expect(r.gap.fix).toContain("workspace's .env.digitalocean");
  });

  it('vultr 429 gives rate_limited', async () => {
    const r = await identifyAccount({ provider: 'vultr', token: TOKEN, billing: false }, async () => res(429));
    if (!('gap' in r)) throw new Error('expected gap');
    expect(r.gap.kind).toBe('rate_limited');
  });

  it('network error gives provider_unreachable', async () => {
    const r = await identifyAccount({ provider: 'vultr', token: TOKEN, billing: false }, async () => { throw new Error('ECONNRESET'); });
    if (!('gap' in r)) throw new Error('expected gap');
    expect(r.gap.kind).toBe('provider_unreachable');
    const r5 = await identifyAccount({ provider: 'vultr', token: TOKEN, billing: false }, async () => res(503));
    if (!('gap' in r5)) throw new Error('expected gap');
    expect(r5.gap.kind).toBe('provider_unreachable');
  });
});
