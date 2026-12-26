import { describe, it, expect, vi, beforeEach } from 'vitest';

const listAllowlist = vi.fn();
const addAllowlistEntry = vi.fn();
const deleteAllowlistEntry = vi.fn();

vi.mock('../src/utils/config-loader', () => ({
  findInfrastructureConfig: vi.fn(),
}));

vi.mock('../src/utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/paths')>();
  return {
    ...actual,
    getInfrastructureWorkspaceRoot: vi.fn(() => '/tmp/workspace'),
    getDeploymentWorkingDir: vi.fn(() => '/tmp/workspace/.boundary/dev/vultr'),
  };
});

vi.mock('../src/utils/ssh-target', () => ({
  resolvePublicIp: vi.fn(),
}));

vi.mock('../src/utils/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/env')>();
  return {
    ...actual,
    loadMailgunEnv: vi.fn(() => ({})),
    getMailgunApiKey: vi.fn(() => 'key-test'),
  };
});

vi.mock('../src/providers/mailgun', () => ({
  MailgunClient: vi.fn().mockImplementation(() => ({
    listAllowlist,
    addAllowlistEntry,
    deleteAllowlistEntry,
  })),
  mailgunApiBaseUrl: (region: string) =>
    region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net',
}));

import { findInfrastructureConfig } from '../src/utils/config-loader';
import { resolvePublicIp } from '../src/utils/ssh-target';
import {
  syncMailgunIpAllowlist,
  removeMailgunIpAllowlist,
} from '../src/services/email-allowlist-manager';
import { MailgunClient } from '../src/providers/mailgun';

describe('email-allowlist-manager', () => {
  beforeEach(() => {
    listAllowlist.mockReset();
    addAllowlistEntry.mockReset();
    deleteAllowlistEntry.mockReset();
    vi.mocked(MailgunClient).mockClear();
    vi.mocked(findInfrastructureConfig).mockResolvedValue({
      filePath: '/tmp/workspace/infra.json',
      config: {
        infrastructure: {
          email: {
            provider: 'mailgun',
            options: { manage_ip_allowlist: true, remove_on_destroy: true },
          },
        },
      },
    });
    vi.mocked(resolvePublicIp).mockResolvedValue('2.2.2.2');
  });

  it('skips when manage_ip_allowlist is disabled', async () => {
    vi.mocked(findInfrastructureConfig).mockResolvedValue({
      filePath: '/tmp/workspace/infra.json',
      config: { infrastructure: {} },
    });

    const result = await syncMailgunIpAllowlist({
      project: 'app',
      environment: 'dev',
      cloudProvider: 'vultr',
      workingDir: '/tmp/wd',
    });

    expect(result.skipped).toBe(true);
    expect(MailgunClient).not.toHaveBeenCalled();
  });

  it('adds new IP and prunes old tagged entries', async () => {
    listAllowlist.mockResolvedValue([
      { ip_address: '1.1.1.1', description: 'boundary:app:dev' },
      { ip_address: '8.8.8.8', description: 'office' },
    ]);
    addAllowlistEntry.mockResolvedValue([]);
    deleteAllowlistEntry.mockResolvedValue([]);

    const result = await syncMailgunIpAllowlist({
      project: 'app',
      environment: 'dev',
      cloudProvider: 'vultr',
      workingDir: '/tmp/wd',
    });

    expect(result.skipped).toBe(false);
    expect(result.currentIp).toBe('2.2.2.2');
    expect(addAllowlistEntry).toHaveBeenCalledWith('2.2.2.2', 'boundary:app:dev');
    expect(deleteAllowlistEntry).toHaveBeenCalledWith('1.1.1.1');
    expect(deleteAllowlistEntry).not.toHaveBeenCalledWith('8.8.8.8');
  });

  it('does not add when IP already present', async () => {
    listAllowlist.mockResolvedValue([
      { ip_address: '2.2.2.2', description: 'boundary:app:dev' },
    ]);

    const result = await syncMailgunIpAllowlist({
      project: 'app',
      environment: 'dev',
      cloudProvider: 'vultr',
      workingDir: '/tmp/wd',
    });

    expect(result.added).toBeUndefined();
    expect(addAllowlistEntry).not.toHaveBeenCalled();
    expect(deleteAllowlistEntry).not.toHaveBeenCalled();
  });

  it('skips destroy remove when remove_on_destroy is false', async () => {
    vi.mocked(findInfrastructureConfig).mockResolvedValue({
      filePath: '/tmp/workspace/infra.json',
      config: {
        infrastructure: {
          email: {
            provider: 'mailgun',
            options: { manage_ip_allowlist: true, remove_on_destroy: false },
          },
        },
      },
    });

    const result = await removeMailgunIpAllowlist({
      project: 'app',
      environment: 'dev',
      cloudProvider: 'vultr',
      workingDir: '/tmp/wd',
      ipAddress: '2.2.2.2',
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toMatch(/remove_on_destroy/);
  });

  it('removes tagged IP on destroy', async () => {
    listAllowlist.mockResolvedValue([
      { ip_address: '2.2.2.2', description: 'boundary:app:dev' },
      { ip_address: '9.9.9.9', description: 'other' },
    ]);
    deleteAllowlistEntry.mockResolvedValue([]);

    const result = await removeMailgunIpAllowlist({
      project: 'app',
      environment: 'dev',
      cloudProvider: 'vultr',
      ipAddress: '2.2.2.2',
    });

    expect(result.skipped).toBe(false);
    expect(result.removed).toEqual(['2.2.2.2']);
    expect(deleteAllowlistEntry).toHaveBeenCalledWith('2.2.2.2');
    expect(deleteAllowlistEntry).not.toHaveBeenCalledWith('9.9.9.9');
  });
});
