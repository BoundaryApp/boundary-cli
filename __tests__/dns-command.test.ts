import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import { join } from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';

const cloudflare = vi.hoisted(() => ({
  records: [] as Array<{ id: string; domain: string; value: string }>,
  calls: [] as string[],
}));

vi.mock('../src/providers/cloudflare', () => ({
  CloudflareDNSProvider: class {
    async getRecords(domain: string) {
      return cloudflare.records
        .filter((r) => r.domain === domain)
        .map((r) => ({
          ...r,
          deploymentId: '',
          recordType: 'A',
          ttl: 300,
          provider: 'cloudflare',
          providerRecordId: r.id,
          status: 'active',
        }));
    }
    async createRecord(domain: string, _type: string, value: string) {
      cloudflare.calls.push(`create ${domain} ${value}`);
    }
    async updateRecord() {
      throw new Error('name-based update should not be used');
    }
    async deleteRecord() {
      throw new Error('name-based delete should not be used');
    }
    async updateRecordById(id: string, _domain: string, _type: string, value: string) {
      cloudflare.calls.push(`update ${id} ${value}`);
    }
    async deleteRecordById(id: string) {
      cloudflare.calls.push(`delete ${id}`);
    }
  },
}));

const inquirerPrompt = vi.hoisted(() => vi.fn());
vi.mock('inquirer', () => ({ default: { prompt: inquirerPrompt } }));

async function writeState(root: string, env: string, records: Array<{ id: string; name: string }>) {
  const dir = join(root, '.boundary', env, 'hetzner');
  await fs.ensureDir(dir);
  await fs.writeJson(join(dir, 'terraform.tfstate'), {
    resources: [
      {
        mode: 'managed',
        type: 'cloudflare_dns_record',
        name: 'dns_records',
        instances: records.map((attributes) => ({ attributes })),
      },
    ],
  });
}

describe('boundary-cli dns', () => {
  let workspace: string;
  let errors: string[];
  const stdinTTY = process.stdin.isTTY;

  async function run(...args: string[]): Promise<void> {
    const { dnsCommand } = await import('../src/commands/dns');
    const program = new Command().exitOverride();
    program.option('-d, --debug').option('--workspace-root <path>');
    dnsCommand(program);
    await program.parseAsync(['node', 'boundary', ...args]);
  }

  beforeEach(async () => {
    workspace = join(tmpdir(), `boundary-dns-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await fs.ensureDir(workspace);
    const paths = await import('../src/utils/paths');
    paths.setWorkspaceRoot(workspace);

    await writeState(workspace, 'production', [{ id: 'prod', name: 'api.example.com' }]);
    await writeState(workspace, 'staging', [{ id: 'stage', name: 'api.example.com' }]);
    cloudflare.records = [
      { id: 'prod', domain: 'api.example.com', value: '1.1.1.1' },
      { id: 'stage', domain: 'api.example.com', value: '2.2.2.2' },
    ];
    cloudflare.calls = [];
    errors = [];
    inquirerPrompt.mockReset();

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(async () => {
    process.stdin.isTTY = stdinTTY;
    vi.restoreAllMocks();
    await fs.remove(workspace);
  });

  it('refuses to delete records managed by another environment', async () => {
    await expect(
      run('dns', 'resolve-conflicts', '-p', 'cloudflare', '--domains', 'api.example.com', '-n', '3.3.3.3', '-s', 'remove_all', '--yes')
    ).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toMatch(/managed by 'production', 'staging'.*boundary-cli deploy production/);
    expect(cloudflare.calls).toEqual([]);
  });

  it('lets an environment change its own records but not the others', async () => {
    await expect(
      run('dns', 'resolve-conflicts', '-p', 'cloudflare', '--domains', 'api.example.com', '-n', '3.3.3.3', '-s', 'keep_first', '-e', 'staging', '--yes')
    ).resolves.toBeUndefined();
    expect(cloudflare.calls).toEqual(['delete stage']);

    await expect(
      run('dns', 'resolve-conflicts', '-p', 'cloudflare', '--domains', 'api.example.com', '-n', '3.3.3.3', '-s', 'remove_all', '-e', 'staging', '--yes')
    ).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toMatch(/managed by 'production'/);
  });

  it('applies by record ID with --allow-shared-domains, options before or after the subcommand', async () => {
    await run('dns', '-p', 'cloudflare', '--domains', 'api.example.com', 'resolve-conflicts', '-n', '3.3.3.3', '-s', 'update_all', '--allow-shared-domains', '--yes');
    expect(cloudflare.calls).toEqual(['update prod 3.3.3.3', 'update stage 3.3.3.3']);
  });

  it('requires --yes when not running in a terminal', async () => {
    process.stdin.isTTY = false as any;
    cloudflare.records = [{ id: 'stray', domain: 'new.example.com', value: '9.9.9.9' }];
    await expect(run('dns', 'update', '-p', 'cloudflare', '--domains', 'new.example.com', '-i', '3.3.3.3')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toMatch(/re-run with --yes/);
    expect(cloudflare.calls).toEqual([]);
  });

  it('applies only after the confirmation prompt is accepted', async () => {
    process.stdin.isTTY = true as any;
    cloudflare.records = [{ id: 'stray', domain: 'new.example.com', value: '9.9.9.9' }];

    inquirerPrompt.mockResolvedValueOnce({ confirm: false });
    await run('dns', 'update', '-p', 'cloudflare', '--domains', 'new.example.com,other.example.com', '-i', '3.3.3.3');
    expect(cloudflare.calls).toEqual([]);

    inquirerPrompt.mockResolvedValueOnce({ confirm: true });
    await run('dns', 'update', '-p', 'cloudflare', '--domains', 'new.example.com,other.example.com', '-i', '3.3.3.3');
    expect(cloudflare.calls).toEqual(['update stray 3.3.3.3', 'create other.example.com 3.3.3.3']);
  });

  it('rejects unknown strategies and missing domains', async () => {
    await expect(
      run('dns', 'resolve-conflicts', '-p', 'cloudflare', '--domains', 'api.example.com', '-n', '3.3.3.3', '-s', 'nuke')
    ).rejects.toThrow('exit 1');
    await expect(run('dns', 'check', '-p', 'cloudflare')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toMatch(/--strategy must be one of[\s\S]*--domains is required/);
  });
});
