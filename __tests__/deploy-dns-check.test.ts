import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DeployManager, type DeployOptions } from '../src/commands/deploy.js';

const base: DeployOptions = { project: 'app', provider: 'vultr', environment: 'staging' };

describe('dry-run Cloudflare token placeholder', () => {
  const saved = process.env['TF_VAR_cloudflare_api_token'];
  let manager: DeployManager;

  beforeEach(() => {
    manager = new DeployManager();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env['TF_VAR_cloudflare_api_token'];
    } else {
      process.env['TF_VAR_cloudflare_api_token'] = saved;
    }
    vi.restoreAllMocks();
  });

  const tokenLine = (dryRun: boolean): string | undefined =>
    (manager['getProviderSpecificVars'](base, dryRun) as string[]).find((v) =>
      v.startsWith('cloudflare_api_token')
    );

  it('passes a set token through, whatever its length', () => {
    const token = 'cfut_' + 'a'.repeat(50);
    process.env['TF_VAR_cloudflare_api_token'] = token;
    expect(tokenLine(true)).toBe(`cloudflare_api_token = "${token}"`);
  });

  it('uses the placeholder only when the token is missing in a dry run', () => {
    delete process.env['TF_VAR_cloudflare_api_token'];
    expect(tokenLine(true)).toBe(`cloudflare_api_token = "${'0'.repeat(40)}"`);
    expect(tokenLine(false)).toBe('cloudflare_api_token = ""');
  });
});

describe('checkDnsRecords', () => {
  let manager: DeployManager;
  let output: string[];

  beforeEach(() => {
    manager = new DeployManager();
    output = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      output.push(args.join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const conflict = {
    conflict_count: 1,
    conflicts: [{ domain: 'api.example.com', recordType: 'A', unique_ips: ['1.1.1.1', '2.2.2.2'], record_count: 2 }],
  };

  it('checks the domains resolved from infra config', async () => {
    manager['deployDomains'] = ['api.example.com', 'example.com'];
    const check = vi.spyOn(manager as any, 'performDnsCheck').mockResolvedValue({ conflict_count: 0, conflicts: [] });

    expect(await manager['checkDnsRecords'](base)).toBe(false);
    expect(check).toHaveBeenCalledWith('cloudflare', ['api.example.com', 'example.com'], 'staging');
    expect(output.join('\n')).toContain('No DNS conflicts found');
  });

  it('skips when no domains are configured', async () => {
    manager['deployDomains'] = [];
    const check = vi.spyOn(manager as any, 'performDnsCheck');
    expect(await manager['checkDnsRecords'](base)).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it('lists conflicts without prompting in a dry run', async () => {
    manager['deployDomains'] = ['api.example.com'];
    vi.spyOn(manager as any, 'performDnsCheck').mockResolvedValue(conflict);
    const prompt = vi.spyOn(manager as any, 'promptDnsConflictResolution');

    expect(await manager['checkDnsRecords']({ ...base, dryRun: true })).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('api.example.com | IPs: 1.1.1.1, 2.2.2.2');
  });

  it('leaves conflicts unchanged without prompting outside a terminal', async () => {
    manager['deployDomains'] = ['api.example.com'];
    vi.spyOn(manager as any, 'performDnsCheck').mockResolvedValue(conflict);
    const prompt = vi.spyOn(manager as any, 'promptDnsConflictResolution');
    const isTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      expect(await manager['checkDnsRecords'](base)).toBe(false);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
    }
    expect(prompt).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('leaving these records unchanged');
  });

  it('reports a failed lookup instead of "no conflicts"', async () => {
    manager['deployDomains'] = ['api.example.com'];
    vi.spyOn(manager as any, 'performDnsCheck').mockRejectedValue(new Error('zone not found'));

    expect(await manager['checkDnsRecords'](base)).toBe(false);
    const text = output.join('\n');
    expect(text).toContain('Failed to check DNS records: Error: zone not found');
    expect(text).not.toContain('No DNS conflicts found');
  });
});
