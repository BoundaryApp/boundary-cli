import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
import fs from 'fs-extra';
import {
  collectSiblingDomainClaims,
  collectStateDnsRecords,
  findDomainOverlaps,
  findForeignRecords,
  readStateDnsRecords,
} from '../src/utils/domain-ownership';

const cloudflareRecords = vi.hoisted(() => ({
  byDomain: {} as Record<string, Array<{ id: string; domain: string; value: string }>>,
  error: null as Error | null,
}));

vi.mock('../src/providers/cloudflare', () => ({
  CloudflareDNSProvider: class {
    async getRecords(domain: string) {
      if (cloudflareRecords.error) throw cloudflareRecords.error;
      return cloudflareRecords.byDomain[domain] ?? [];
    }
  },
}));

function stateWith(records: Array<{ id: string; name: string; content: string }>, extraResources = 1) {
  return {
    version: 4,
    resources: [
      ...Array.from({ length: extraResources }, (_, i) => ({
        mode: 'managed',
        type: 'hcloud_server',
        name: `server${i}`,
        instances: [{ attributes: { id: `srv-${i}` } }],
      })),
      { mode: 'data', type: 'cloudflare_zone', name: 'zone', instances: [{ attributes: { id: 'z' } }] },
      ...(records.length > 0
        ? [
            {
              mode: 'managed',
              type: 'cloudflare_dns_record',
              name: 'dns_records',
              instances: records.map((attributes) => ({ attributes })),
            },
          ]
        : []),
    ],
  };
}

async function writeState(root: string, env: string, provider: string, state: unknown) {
  const dir = join(root, '.boundary', env, provider);
  await fs.ensureDir(dir);
  await fs.writeJson(join(dir, 'terraform.tfstate'), state);
}

describe('domain ownership helpers', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `boundary-own-${Date.now()}-${Math.random().toString(16).slice(2)}`, 'storefront');
    await fs.ensureDir(root);
    await fs.writeJson(join(root, 'infra.json'), {
      vars: { domain: 'storefront.example' },
      infrastructure: { networking: { domains: ['api.{{vars.domain}}'] } },
    });
  });

  afterEach(async () => {
    await fs.remove(join(root, '..'));
  });

  it('reads managed DNS records and counts managed resources', async () => {
    await writeState(root, 'production', 'hetzner', stateWith([{ id: 'rec-1', name: 'api.storefront.example', content: '1.1.1.1' }]));
    const result = await readStateDnsRecords(join(root, '.boundary/production/hetzner/terraform.tfstate'));
    expect(result).toEqual({
      managedResources: 2,
      records: [{ id: 'rec-1', name: 'api.storefront.example', content: '1.1.1.1' }],
    });
    expect(await readStateDnsRecords(join(root, 'missing.tfstate'))).toEqual({ managedResources: 0, records: [] });
  });

  it('claims domains for deployed siblings from state and from their resolved config', async () => {
    await writeState(root, 'production', 'hetzner', stateWith([{ id: 'rec-1', name: 'API.storefront.example.', content: '1.1.1.1' }]));
    const stateRecords = await collectStateDnsRecords(join(root, '.boundary'));

    const claims = await collectSiblingDomainClaims({
      workspaceRoot: root,
      environment: 'staging',
      stateRecords,
      deployedEnvironments: [],
    });

    expect(claims).toEqual([
      { environment: 'production', domain: 'api.storefront.example', source: '.boundary/production/hetzner/terraform.tfstate' },
      { environment: 'production', domain: 'api.storefront.example', source: 'infra.json (no production override)' },
    ]);
  });

  it('ignores the current environment and destroyed (empty) states', async () => {
    await writeState(root, 'staging', 'hetzner', stateWith([{ id: 'rec-s', name: 'api.storefront.example', content: '2.2.2.2' }]));
    await writeState(root, 'old', 'hetzner', { version: 4, resources: [] });
    const stateRecords = await collectStateDnsRecords(join(root, '.boundary'));

    const claims = await collectSiblingDomainClaims({
      workspaceRoot: root,
      environment: 'staging',
      stateRecords,
      deployedEnvironments: [],
    });
    expect(claims).toEqual([]);
  });

  it('includes environments known only from deployment records', async () => {
    await fs.writeJson(join(root, 'infra.production.json'), { vars: { domain: 'prod.storefront.example' } });
    const claims = await collectSiblingDomainClaims({
      workspaceRoot: root,
      environment: 'staging',
      stateRecords: [],
      deployedEnvironments: [{ environment: 'production', domains: ['www.storefront.example'] }],
    });
    expect(claims).toEqual([
      { environment: 'production', domain: 'www.storefront.example', source: 'deployment record' },
      { environment: 'production', domain: 'api.prod.storefront.example', source: 'infra.json + infra.production.json' },
    ]);
  });

  it('reports a sibling config that fails to resolve instead of throwing', async () => {
    await fs.writeJson(join(root, 'infra.production.json'), { bad: '{{vars.nope}}' });
    const onConfigError = vi.fn();
    const claims = await collectSiblingDomainClaims({
      workspaceRoot: root,
      environment: 'staging',
      stateRecords: [],
      deployedEnvironments: [{ environment: 'production' }],
      onConfigError,
    });
    expect(claims).toEqual([]);
    expect(onConfigError).toHaveBeenCalledWith('production', expect.any(Error));
  });

  it('finds overlaps case- and trailing-dot-insensitively, without duplicates', () => {
    const claims = [
      { environment: 'production', domain: 'api.storefront.example', source: 'a' },
      { environment: 'production', domain: 'api.storefront.example', source: 'a' },
      { environment: 'production', domain: 'www.storefront.example', source: 'a' },
    ];
    expect(findDomainOverlaps(['API.storefront.example.'], claims)).toEqual([claims[0]]);
    expect(findDomainOverlaps(['api.staging.storefront.example'], claims)).toEqual([]);
  });

  it('treats live records outside this environment state as foreign', () => {
    const stateRecords = [
      { environment: 'staging', provider: 'hetzner', managedResources: 2, records: [{ id: 'own', name: 'x' }] },
      { environment: 'production', provider: 'hetzner', managedResources: 2, records: [{ id: 'prod', name: 'x' }] },
    ];
    const live = [
      { id: 'own', domain: 'x', value: '2.2.2.2' },
      { id: 'prod', domain: 'x', value: '1.1.1.1' },
      { id: 'stray', domain: 'x', value: '3.3.3.3' },
    ];
    expect(findForeignRecords(live, 'staging', stateRecords)).toEqual([
      { id: 'prod', domain: 'x', value: '1.1.1.1', ownerEnvironment: 'production' },
      { id: 'stray', domain: 'x', value: '3.3.3.3', ownerEnvironment: undefined },
    ]);
  });
});

describe('DeployManager domain ownership guard', () => {
  let workspace: string;
  let DeployManager: typeof import('../src/commands/deploy').DeployManager;

  const options = (overrides: Record<string, unknown> = {}) => ({
    project: 'storefront',
    provider: 'hetzner' as const,
    environment: 'staging',
    ...overrides,
  });

  beforeEach(async () => {
    workspace = join(tmpdir(), `boundary-guard-${Date.now()}-${Math.random().toString(16).slice(2)}`, 'storefront');
    await fs.ensureDir(workspace);
    await fs.writeJson(join(workspace, 'infra.json'), {
      vars: { domain: 'storefront.example' },
      infrastructure: { networking: { domains: ['api.{{vars.domain}}'] } },
    });
    const paths = await import('../src/utils/paths');
    paths.setWorkspaceRoot(workspace);
    ({ DeployManager } = await import('../src/commands/deploy'));
    cloudflareRecords.byDomain = {};
    cloudflareRecords.error = null;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(join(workspace, '..'));
  });

  const guard = (manager: InstanceType<typeof DeployManager>, opts: Record<string, unknown>) =>
    (manager as any).enforceDomainOwnership(opts);

  it('refuses a staging deploy that inherits production domains', async () => {
    await writeState(workspace, 'production', 'hetzner', stateWith([{ id: 'prod', name: 'api.storefront.example', content: '1.1.1.1' }]));
    cloudflareRecords.byDomain['api.storefront.example'] = [{ id: 'prod', domain: 'api.storefront.example', value: '1.1.1.1' }];

    await expect(guard(new DeployManager(), options())).rejects.toThrow(/Refusing to deploy 'staging'/);
    await expect(guard(new DeployManager(), options({ force: true, skipDnsChecks: true }))).rejects.toThrow(
      /--allow-shared-domains/
    );
  });

  it('allows staging once its override gives it its own domains', async () => {
    await writeState(workspace, 'production', 'hetzner', stateWith([{ id: 'prod', name: 'api.storefront.example', content: '1.1.1.1' }]));
    await fs.writeJson(join(workspace, 'infra.staging.json'), { vars: { domain: 'staging.storefront.example' } });

    const manager = new DeployManager();
    await expect(guard(manager, options())).resolves.toBeUndefined();
    expect((manager as any).deployDomains).toEqual(['api.staging.storefront.example']);
  });

  it('refuses when a live record is not managed by any local state', async () => {
    cloudflareRecords.byDomain['api.storefront.example'] = [{ id: 'remote', domain: 'api.storefront.example', value: '9.9.9.9' }];
    await expect(guard(new DeployManager(), options())).rejects.toThrow(/overlap another deployment/);
  });

  it('allows its own records on redeploy', async () => {
    await writeState(workspace, 'staging', 'hetzner', stateWith([{ id: 'own', name: 'api.storefront.example', content: '2.2.2.2' }]));
    cloudflareRecords.byDomain['api.storefront.example'] = [{ id: 'own', domain: 'api.storefront.example', value: '2.2.2.2' }];
    await expect(guard(new DeployManager(), options())).resolves.toBeUndefined();
  });

  it('continues with --allow-shared-domains and protects the foreign records', async () => {
    cloudflareRecords.byDomain['api.storefront.example'] = [{ id: 'remote', domain: 'api.storefront.example', value: '9.9.9.9' }];
    const manager = new DeployManager();
    await expect(guard(manager, options({ allowSharedDomains: true }))).resolves.toBeUndefined();
    expect((manager as any).sharedDnsRecords).toEqual([
      { id: 'remote', domain: 'api.storefront.example', value: '9.9.9.9', ownerEnvironment: undefined },
    ]);
  });

  it('fails closed when live ownership cannot be checked, except on dry runs', async () => {
    cloudflareRecords.error = new Error('Cloudflare API token required');
    await expect(guard(new DeployManager(), options())).rejects.toThrow(/Could not verify/);
    await expect(guard(new DeployManager(), options({ dryRun: true }))).resolves.toBeUndefined();
  });

  it('skips the live lookup for --generate-only but still checks local state', async () => {
    cloudflareRecords.error = new Error('offline');
    await expect(guard(new DeployManager(), options({ generateOnly: true }))).resolves.toBeUndefined();
    await writeState(workspace, 'production', 'hetzner', stateWith([{ id: 'prod', name: 'api.storefront.example', content: '1.1.1.1' }]));
    await expect(guard(new DeployManager(), options({ generateOnly: true }))).rejects.toThrow(/Refusing/);
  });

  it('does nothing when no domains are configured', async () => {
    await fs.writeJson(join(workspace, 'infra.staging.json'), { infrastructure: { networking: { domains: [] } } });
    cloudflareRecords.error = new Error('should not be called');
    await expect(guard(new DeployManager(), options())).resolves.toBeUndefined();
  });
});
