import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCost, reportExitCode } from '../src/cost/run';
import { renderCostTable } from '../src/commands/cost';
import { openBillingStore } from '../src/cost/billing-store';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { insertResource, listRows } from '../src/db/resource-ledger';
import { isCostAll } from '../src/utils/cost-argv';
import type { FetchLike } from '../src/providers/snapshots';
import { vercelKeyFix } from '../src/cost/vercel-links';

const NOW = new Date('2026-11-20T12:00:00Z');
const TOKENS = {
  hcloud: 'hcloud-secret-token-0001',
  vultr: 'vultr-secret-token-0002',
  doDeploy: 'do-deploy-secret-token-0003',
  doBilling: 'do-billing-secret-token-0004',
};
const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures/cost', n), 'utf8'));
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe('boundary-cli cost', () => {
  let dir: string;
  let xdg: string;
  let prevXdg: string | undefined;
  let storePath: string;
  let calls: string[];
  let vercelReply: (url: URL) => Response;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cost-cmd-'));
    xdg = join(dir, 'xdg');
    mkdirSync(join(xdg, 'boundary'), { recursive: true });
    prevXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = xdg;
    storePath = join(dir, 'billing.db');
    calls = [];
    vercelReply = () => json({}, 404);
  });
  afterEach(() => {
    if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  function workspace(
    name: string,
    project: string,
    envs: { env: string; provider: string; row?: { priceKey: string; remoteId: string; type?: string; name?: string; region?: string } }[]
  ): string {
    const root = join(dir, name);
    mkdirSync(join(root, '.boundary', 'logs'), { recursive: true });
    writeFileSync(join(root, 'infra.json'), JSON.stringify({ project }));
    const h = openWorkspaceDatabase(join(root, '.boundary', 'boundary.db'));
    for (const e of envs) {
      mkdirSync(join(root, '.boundary', e.env, e.provider), { recursive: true });
      if (e.row) {
        insertResource(
          h.db,
          {
            project, environment: e.env, provider: e.provider, account: null,
            resourceType: e.row.type ?? 'instance', remoteId: e.row.remoteId, terraformAddress: null,
            name: e.row.name ?? 'web-1', region: e.row.region ?? 'fra1',
            createdAt: new Date('2026-11-02T00:00:00Z'), destroyedAt: null, source: 'observed',
          },
          { startsAt: new Date('2026-11-02T00:00:00Z'), priceKey: e.row.priceKey, quantity: 1 }
        );
      }
    }
    h.close();
    return root;
  }

  const register = (...entries: { path: string; project: string }[]) =>
    writeFileSync(
      join(xdg, 'boundary', 'workspaces.json'),
      JSON.stringify({ workspaces: entries.map((e) => ({ ...e, lastSeen: NOW.toISOString() })) })
    );
  const userEnv = (file: string, text: string) => writeFileSync(join(xdg, 'boundary', file), text);

  /** Routes by URL to the earlier tasks' fixtures. `vultrStatus` forces one status for every vultr call. */
  function stub(vultrStatus = 200): FetchLike {
    return async (url) => {
      calls.push(url);
      if (url.includes('api.vultr.com')) {
        if (vultrStatus !== 200) return json({}, vultrStatus);
        if (url.endsWith('/v2/account')) return json(fx('vultr-account.json'));
        if (url.includes('/plans')) return json(fx('pricing-vultr.json'));
        if (url.includes('/billing/invoices/4011/items')) return json(fx('vultr-items.json'));
        if (url.includes('/billing/invoices')) return json(fx('vultr-invoices.json'));
        return json({}, 404);
      }
      if (url.includes('api.vercel.com')) return vercelReply(new URL(url));
      if (url.includes('api.hetzner.cloud')) {
        const p = fx('pricing-hetzner.json');
        return json(url.includes('/pricing') ? p.pricing : p.server_types);
      }
      if (url.includes('api.digitalocean.com')) {
        if (url.endsWith('/v2/account')) return json({ account: { uuid: 'acct-shared-1' } });
        if (url.endsWith('/customers/my/balance')) return json(fx('do-balance.json'));
        if (url.includes('/invoices/preview')) return json(fx('do-preview.json'));
        if (url.includes('/invoices/33333333')) return json(fx('do-invoice-closed.json'));
        if (url.includes('/customers/my/invoices')) return json(fx('do-invoices.json'));
        if (url.includes('/sizes')) return json(fx('pricing-digitalocean.json'));
        return json({}, 404);
      }
      return json({}, 404);
    };
  }

  const DO_ROW = { priceKey: 'digitalocean:droplet:s-1vcpu-1gb:fra1', remoteId: '2353624' };

  it('--all reports both workspaces and one shared digitalocean account', async () => {
    const a = workspace('a', 'alpha', [{ env: 'production', provider: 'digitalocean', row: DO_ROW }]);
    const b = workspace('b', 'beta', [{ env: 'staging', provider: 'digitalocean', row: { ...DO_ROW, remoteId: '999' } }]);
    register({ path: a, project: 'alpha' }, { path: b, project: 'beta' });
    userEnv('.env.digitalocean', `DIGITALOCEAN_TOKEN=${TOKENS.doDeploy}\n`);

    const report = await runCost({
      all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath,
    });

    expect(report.projects.map((p) => p.project)).toEqual(['alpha', 'beta']);
    const accounts = report.accounts.filter((x) => x.provider === 'digitalocean');
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.account).toBe('digitalocean:acct-shared-1');
    expect(accounts[0]!.month.amounts).toEqual([{ currency: 'USD', amount: 23.44, source: 'billed' }]);
    expect(report.projects[0]!.environments[0]!.account).toBe('digitalocean:acct-shared-1');
    expect(calls.filter((u) => u.endsWith('/v2/account'))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith('/customers/my/balance'))).toHaveLength(1);
    expect(calls.filter((u) => u.includes('/v2/sizes'))).toHaveLength(1);
    expect(reportExitCode(report)).toBe(0);
  });

  it('missing key yields estimates plus a missing_key gap and exit 0', async () => {
    const a = workspace('a', 'alpha', [
      { env: 'production', provider: 'hetzner', row: { priceKey: 'hetzner:server:cx22:fsn1', remoteId: '51', region: 'fsn1' } },
    ]);
    register({ path: a, project: 'alpha' });
    const store = openBillingStore(storePath);
    store.putCatalog('hetzner', new Date('2026-11-20T00:00:00Z'), {
      'hetzner:server:cx22:fsn1': { currency: 'EUR', hourly: 0.0063, monthly: 3.79 },
    });
    store.close();

    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });

    const env = report.projects[0]!.environments[0]!;
    expect(env.month.amounts.map((x) => x.source)).toEqual(['estimated']);
    expect(env.month.amounts[0]!.amount).toBeGreaterThan(0);
    const gap = report.gaps.find((g) => g.kind === 'missing_key');
    expect(gap).toMatchObject({ provider: 'hetzner', project: 'alpha', environment: 'production' });
    expect(gap!.fix).toContain('HCLOUD_BILLING_TOKEN');
    expect(reportExitCode(report)).toBe(0);
    expect(renderCostTable(report)).toContain('~');
  });

  it('429 from vultr yields rate_limited gap and estimates', async () => {
    const a = workspace('a', 'alpha', [
      { env: 'production', provider: 'vultr', row: { priceKey: 'vultr:instance:vc2-1c-1gb:ewr', remoteId: 'v-1', region: 'ewr' } },
    ]);
    register({ path: a, project: 'alpha' });
    userEnv('.env.vultr', `VULTR_API_KEY=${TOKENS.vultr}\n`);
    const store = openBillingStore(storePath);
    store.putCatalog('vultr', new Date('2026-11-20T00:00:00Z'), {
      'vultr:instance:vc2-1c-1gb:ewr': { currency: 'USD', hourly: 0.007, monthly: 5 },
    });
    store.close();

    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(429), billingStorePath: storePath });

    expect(report.gaps.some((g) => g.kind === 'rate_limited' && g.provider === 'vultr')).toBe(true);
    const env = report.projects[0]!.environments[0]!;
    expect(env.month.amounts[0]).toMatchObject({ currency: 'USD', source: 'estimated' });
    expect(reportExitCode(report)).toBe(0);
  });

  it('deleted workspace path yields workspace_missing', async () => {
    const a = workspace('a', 'alpha', [{ env: 'production', provider: 'digitalocean', row: DO_ROW }]);
    const b = workspace('b', 'beta', []);
    const gone = join(dir, 'gone');
    register({ path: a, project: 'alpha' }, { path: gone, project: 'gone' }, { path: b, project: 'renamed' });
    userEnv('.env.digitalocean', `DIGITALOCEAN_TOKEN=${TOKENS.doDeploy}\n`);

    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });

    const missing = report.gaps.filter((g) => g.kind === 'workspace_missing');
    expect(missing.map((g) => g.workspace).sort()).toEqual([b, gone].sort());
    expect(missing[0]!.fix).toContain('workspaces.json');
    expect(report.projects.map((p) => p.project)).toEqual(['alpha']);
  });

  it('a corrupt workspace list becomes a gap', async () => {
    writeFileSync(join(xdg, 'boundary', 'workspaces.json'), '{not json');
    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(report.gaps.some((g) => g.kind === 'workspace_missing' && g.message.includes('workspaces.json'))).toBe(true);
  });

  it('reports a workspace without a database as empty and creates nothing', async () => {
    const root = join(dir, 'nodb');
    mkdirSync(join(root, '.boundary', 'production', 'hetzner'), { recursive: true });
    writeFileSync(join(root, 'infra.json'), JSON.stringify({ project: 'nodb' }));
    register({ path: root, project: 'nodb' });
    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(report.projects.map((p) => p.project)).toEqual(['nodb']);
    expect(readdirSync(join(root, '.boundary'))).not.toContain('boundary.db');
  });

  it('records the resolved account on rows without one, and a later key keeps them under it', async () => {
    const a = workspace('a', 'alpha', [
      { env: 'production', provider: 'hetzner', row: { priceKey: 'hetzner:server:cx22:fsn1', remoteId: '51', region: 'fsn1' } },
    ]);
    // A row that already has an account keeps it.
    const dbPath = join(a, '.boundary', 'boundary.db');
    const h0 = openWorkspaceDatabase(dbPath);
    insertResource(
      h0.db,
      {
        project: 'alpha', environment: 'production', provider: 'hetzner', account: 'hetzner:preset000000',
        resourceType: 'volume', remoteId: '52', terraformAddress: null, name: 'vol', region: 'fsn1',
        createdAt: new Date('2026-11-02T00:00:00Z'), destroyedAt: null, source: 'observed',
      },
      { startsAt: new Date('2026-11-02T00:00:00Z'), priceKey: null, quantity: 1 }
    );
    h0.close();
    register({ path: a, project: 'alpha' });
    const store = openBillingStore(storePath);
    store.putCatalog('hetzner', NOW, { 'hetzner:server:cx22:fsn1': { currency: 'EUR', hourly: 0.0063, monthly: 3.79 } });
    store.close();

    userEnv('.env.hetzner', `HCLOUD_TOKEN=${TOKENS.hcloud}\n`);
    const first = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    const stored = () => {
      const h = openWorkspaceDatabase(dbPath);
      try {
        return Object.fromEntries(listRows(h.db).map((r) => [r.remoteId, r.account]));
      } finally {
        h.close();
      }
    };
    const firstAccount = first.projects[0]!.environments[0]!.account!;
    expect(firstAccount).toMatch(/^hetzner:[0-9a-f]{12}$/);
    expect(stored()).toEqual({ '51': firstAccount, '52': 'hetzner:preset000000' });

    // Rotating the token does not move the stamped row.
    userEnv('.env.hetzner', 'HCLOUD_TOKEN=rotated-secret-token-0009\n');
    const second = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(stored()['51']).toBe(firstAccount);
    expect(second.accounts.map((x) => x.account)).toContain(firstAccount);
    expect(second.accounts.map((x) => x.account)).toContain('hetzner:preset000000');
  });

  it('does not create a database for a workspace that has none, even with a key', async () => {
    const root = join(dir, 'nodb2');
    mkdirSync(join(root, '.boundary', 'production', 'hetzner'), { recursive: true });
    writeFileSync(join(root, 'infra.json'), JSON.stringify({ project: 'nodb2' }));
    register({ path: root, project: 'nodb2' });
    userEnv('.env.hetzner', `HCLOUD_TOKEN=${TOKENS.hcloud}\n`);
    await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(readdirSync(join(root, '.boundary'))).not.toContain('boundary.db');
  });

  it('adds an unsupported gap for a provider that is not costed', async () => {
    const root = workspace('a', 'alpha', [{ env: 'production', provider: 'linode' }]);
    register({ path: root, project: 'alpha' });
    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(report.gaps).toContainEqual(
      expect.objectContaining({ kind: 'unsupported', provider: 'linode', environment: 'production' })
    );
  });

  it('rejects a month that is not YYYY-MM before doing any work', async () => {
    for (const month of ['2026-13', '26-11', 'november', '2026-1']) {
      await expect(
        runCost({ all: true, month, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath })
      ).rejects.toThrow('--month must be YYYY-MM');
    }
    expect(calls).toEqual([]);
  });

  it('json output never contains any token string', async () => {
    const a = workspace('a', 'alpha', [
      { env: 'production', provider: 'digitalocean', row: DO_ROW },
      { env: 'staging', provider: 'hetzner', row: { priceKey: 'hetzner:server:cx22:fsn1', remoteId: '51', region: 'fsn1' } },
      { env: 'dev', provider: 'vultr', row: { priceKey: 'vultr:instance:vc2-1c-1gb:ewr', remoteId: 'v-1', region: 'ewr' } },
    ]);
    register({ path: a, project: 'alpha' });
    userEnv('.env.digitalocean', `DIGITALOCEAN_TOKEN=${TOKENS.doDeploy}\nDIGITALOCEAN_BILLING_TOKEN=${TOKENS.doBilling}\n`);
    userEnv('.env.hetzner', `HCLOUD_TOKEN=${TOKENS.hcloud}\n`);
    userEnv('.env.vultr', `VULTR_API_KEY=${TOKENS.vultr}\n`);

    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });

    const out = JSON.stringify(report, null, 2) + renderCostTable(report);
    for (const t of Object.values(TOKENS)) expect(out).not.toContain(t);
    for (const f of readdirSync(dir).filter((n) => n.startsWith('billing.db'))) {
      const bytes = readFileSync(join(dir, f)).toString('latin1');
      for (const t of Object.values(TOKENS)) expect(bytes).not.toContain(t);
    }
    expect(report.projects[0]!.environments).toHaveLength(3);
  });

  it('exit 1 when no workspace has a ledger or key', async () => {
    const a = workspace('a', 'alpha', [{ env: 'production', provider: 'hetzner' }]);
    register({ path: a, project: 'alpha' });
    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
    expect(reportExitCode(report)).toBe(1);
    expect(report.gaps.some((g) => g.kind === 'missing_key')).toBe(true);
  });

  it('fetches prices with the deploy token when a billing token is also set', async () => {
    const a = workspace('a', 'alpha', [{ env: 'production', provider: 'digitalocean', row: DO_ROW }]);
    register({ path: a, project: 'alpha' });
    userEnv('.env.digitalocean', `DIGITALOCEAN_TOKEN=${TOKENS.doDeploy}\nDIGITALOCEAN_BILLING_TOKEN=${TOKENS.doBilling}\n`);
    const auth: Record<string, string> = {};
    const inner = stub();
    const fetchFn: FetchLike = async (url, init) => {
      auth[url] = String((init?.headers as Record<string, string> | undefined)?.['Authorization']);
      return inner(url, init);
    };
    await runCost({ all: true, refresh: false, now: NOW, fetchFn, billingStorePath: storePath });
    const sizes = Object.keys(auth).find((u) => u.includes('/v2/sizes'))!;
    expect(auth[sizes]).toBe(`Bearer ${TOKENS.doDeploy}`);
    expect(auth[Object.keys(auth).find((u) => u.endsWith('/customers/my/balance'))!]).toBe(`Bearer ${TOKENS.doBilling}`);
  });

  it('403 on sizes with an empty store gives a gap and no amounts, and exit 0 when another provider has amounts', async () => {
    const a = workspace('a', 'alpha', [{ env: 'production', provider: 'digitalocean', row: { ...DO_ROW, remoteId: '555', name: 'unrelated' } }]);
    register({ path: a, project: 'alpha' });
    userEnv('.env.digitalocean', `DIGITALOCEAN_TOKEN=${TOKENS.doDeploy}\n`);
    const inner = stub();
    const fetchFn: FetchLike = async (url, init) => (url.includes('/v2/sizes') ? json({}, 403) : inner(url, init));
    const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn, billingStorePath: storePath });
    expect(report.gaps.some((g) => g.provider === 'digitalocean' && g.kind === 'rejected_key')).toBe(true);
    expect(report.projects[0]!.environments[0]!.month.amounts).toEqual([]);
    expect(report.gaps.some((g) => g.kind === 'no_price')).toBe(true);

    // A second workspace on Hetzner with a stored catalog still produces amounts.
    const h = workspace('h', 'hz', [
      { env: 'production', provider: 'hetzner', row: { priceKey: 'hetzner:server:cx22:fsn1', remoteId: '51', region: 'fsn1' } },
    ]);
    register({ path: a, project: 'alpha' }, { path: h, project: 'hz' });
    const store = openBillingStore(storePath);
    store.putCatalog('hetzner', new Date('2026-11-20T00:00:00Z'), {
      'hetzner:server:cx22:fsn1': { currency: 'EUR', hourly: 0.0063, monthly: 3.79 },
    });
    store.close();
    const both = await runCost({ all: true, refresh: false, now: NOW, fetchFn, billingStorePath: storePath });
    expect(reportExitCode(both)).toBe(0);
  });

  it('isCostAll is true only for cost with --all', () => {
    const argv = (...a: string[]) => ['node', 'boundary', ...a];
    expect(isCostAll(argv('cost', '--all', '--json'))).toBe(true);
    expect(isCostAll(argv('--all', 'cost'))).toBe(false);
    expect(isCostAll(argv('cost'))).toBe(false);
    expect(isCostAll(argv('deploy', '--all'))).toBe(false);
  });

  describe('vercel', () => {
    const VTOKEN = 'vercel-secret-token-0005';
    const vrow = (over: Record<string, unknown> = {}) => ({
      ChargeCategory: 'Usage', ServiceName: 'Functions', BilledCost: 1.25, EffectiveCost: 2, BillingCurrency: 'USD',
      ChargePeriodStart: '2026-11-03T08:00:00Z', SubAccountId: 'team_a', SubAccountName: 'Acme',
      Tags: { ProjectId: 'prj_1', ProjectName: 'app' }, ...over,
    });
    const FEE = vrow({ ChargeCategory: 'Purchase', ServiceName: 'Pro Plan', BilledCost: 13, EffectiveCost: 13, Tags: {} });
    const jsonl = (rows: unknown[]) => new Response(rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { status: 200 });
    const link = (root: string, project: string, vercel: unknown) => writeFileSync(join(root, 'infra.json'), JSON.stringify({ project, vercel }));
    const hetzner = (name: string, project: string) => {
      const root = workspace(name, project, [
        { env: 'production', provider: 'hetzner', row: { priceKey: 'hetzner:server:cx22:fsn1', remoteId: '51', region: 'fsn1' } },
      ]);
      const store = openBillingStore(storePath);
      store.putCatalog('hetzner', new Date('2026-11-20T00:00:00Z'), { 'hetzner:server:cx22:fsn1': { currency: 'EUR', hourly: 0.0063, monthly: 3.79 } });
      store.close();
      return root;
    };
    const vercelCalls = () => calls.filter((u) => u.includes('api.vercel.com'));

    it('reports a frontend-only workspace', async () => {
      const f = workspace('f', 'front', []);
      link(f, 'front', { team: 'team_a', projects: ['prj_1'], teamCharges: true });
      register({ path: f, project: 'front' });
      userEnv('.env.vercel', `VERCEL_BILLING_TOKEN=${VTOKEN}\n`);
      vercelReply = () => jsonl([vrow(), FEE]);
      const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      const p = report.projects[0]!;
      expect(p.environments).toEqual([]);
      expect(p.vercel.map((e) => [e.name, e.month.amounts[0]!.amount])).toEqual([['app', 1.25], ['team charges', 13]]);
      expect(p.month.amounts).toEqual([{ currency: 'USD', amount: 14.25, source: 'billed' }]);
      expect(reportExitCode(report)).toBe(0);
      expect(JSON.stringify(report)).not.toContain(VTOKEN);
    });

    it('a team linked by slug and by id is one account', async () => {
      const a = workspace('a', 'alpha', []);
      const b = workspace('b', 'beta', []);
      link(a, 'alpha', { team: 'team_a', projects: ['prj_1'] });
      link(b, 'beta', { team: 'acme', projects: ['prj_1'] });
      register({ path: a, project: 'alpha' }, { path: b, project: 'beta' });
      userEnv('.env.vercel', `VERCEL_BILLING_TOKEN=${VTOKEN}\n`);
      vercelReply = () => jsonl([vrow(), FEE]);
      const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      const accounts = report.accounts.filter((x) => x.provider === 'vercel');
      expect(accounts).toHaveLength(1);
      expect(accounts[0]!.month.amounts).toEqual([{ currency: 'USD', amount: 14.25, source: 'billed' }]);
      expect(report.projects.map((p) => p.vercel.length)).toEqual([1, 1]);
    });

    it('503 on one team leaves the other team and the backend alone', async () => {
      const a = hetzner('a', 'alpha');
      link(a, 'alpha', { team: 'team_down', projects: ['prj_1'] });
      const b = workspace('b', 'beta', []);
      link(b, 'beta', { team: 'team_a', projects: ['prj_1'] });
      register({ path: a, project: 'alpha' }, { path: b, project: 'beta' });
      userEnv('.env.vercel', `VERCEL_BILLING_TOKEN=${VTOKEN}\n`);
      vercelReply = (url) =>
        url.searchParams.get('teamId') === 'team_down'
          ? json({ error: { code: 'billing_data_unavailable', message: 'x' } }, 503)
          : jsonl([vrow()]);
      const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      const gap = report.gaps.find((g) => g.provider === 'vercel' && g.kind === 'provider_unreachable');
      expect(gap?.message).toContain('team_down');
      const alpha = report.projects.find((p) => p.project === 'alpha')!;
      expect(alpha.vercel).toEqual([]);
      expect(alpha.environments[0]!.month.amounts[0]!.amount).toBeGreaterThan(0);
      expect(report.projects.find((p) => p.project === 'beta')!.vercel[0]!.month.amounts[0]!.amount).toBe(1.25);
      expect(reportExitCode(report)).toBe(0);
    });

    it('a link with no token is a missing_key gap and no request', async () => {
      const a = workspace('a', 'alpha', []);
      link(a, 'alpha', { team: 'team_a', projects: ['prj_1'] });
      register({ path: a, project: 'alpha' });
      const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      expect(vercelCalls()).toEqual([]);
      const gap = report.gaps.find((g) => g.kind === 'missing_key' && g.provider === 'vercel');
      expect(gap).toMatchObject({ project: 'alpha', workspace: a });
      expect(gap!.fix).toBe(vercelKeyFix());
      expect(report.projects[0]!.vercel).toEqual([]);
    });

    it('--env leaves Vercel out', async () => {
      const a = hetzner('a', 'alpha');
      link(a, 'alpha', { team: 'team_a', projects: ['prj_1'], teamCharges: true });
      register({ path: a, project: 'alpha' });
      userEnv('.env.vercel', `VERCEL_BILLING_TOKEN=${VTOKEN}\n`);
      vercelReply = () => jsonl([vrow(), FEE]);
      const report = await runCost({ all: true, env: 'production', refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      expect(vercelCalls()).toEqual([]);
      const p = report.projects[0]!;
      expect(p.vercel).toEqual([]);
      expect(p.month).toEqual(p.environments[0]!.month);
      expect(report.accounts.some((x) => x.provider === 'vercel')).toBe(false);
    });

    it('a malformed section is a gap and the backend still reports', async () => {
      const a = hetzner('a', 'alpha');
      link(a, 'alpha', { team: 'team_a', projects: 'prj_1' });
      register({ path: a, project: 'alpha' });
      const report = await runCost({ all: true, refresh: false, now: NOW, fetchFn: stub(), billingStorePath: storePath });
      expect(report.gaps.find((g) => g.kind === 'invalid_config')).toMatchObject({ workspace: a, project: 'alpha' });
      expect(report.projects[0]!.environments[0]!.month.amounts[0]!.amount).toBeGreaterThan(0);
    });
  });

  describe('vercel table', () => {
    const set = (amount: number | null, partial = false) => ({
      partial, amounts: amount === null ? [] : [{ currency: 'USD' as const, amount, source: 'billed' as const }],
    });
    const report = {
      schemaVersion: 1 as const,
      generatedAt: '2026-12-10T00:00:00Z',
      period: { month: '2026-11', complete: true },
      projects: [{
        project: 'atlas', workspace: '/w/atlas',
        month: set(22.71), lifetime: set(40.1), environments: [],
        vercel: [
          {
            team: 'team_a', account: 'vercel:team_a', projectId: 'prj_1', name: 'atlas-app', teamCharges: false,
            period: { start: '2026-10-26T07:00:00.000Z', end: '2026-11-26T08:00:00.000Z' },
            month: set(3.25), lifetime: set(10), services: [
              { service: 'Fast Data Transfer', month: set(3.25), usageValue: set(3.25) },
              { service: 'Functions', month: set(0), usageValue: set(3.12) },
            ],
          },
          {
            team: 'team_a', account: 'vercel:team_a', projectId: null, name: 'team charges', teamCharges: true, period: null,
            month: set(19.46), lifetime: set(30.1), services: [{ service: 'Pro Plan', month: set(19.46), usageValue: set(19.46) }],
          },
        ],
      }],
      accounts: [{ provider: 'vercel' as const, account: 'vercel:team_a', month: set(23.21), unattributed: set(0.5) }],
      gaps: [],
    };

    it('shows a line per vercel entry and a project total', () => {
      const lines = renderCostTable(report).split('\n');
      const app = lines.find((l) => l.startsWith('  vercel ') && l.includes('atlas-app'))!;
      expect(app).toContain('$3.25');
      expect(app).toContain('$10.00');
      expect(lines.find((l) => l.startsWith('  vercel ') && l.includes('team charges'))).toContain('$19.46');
      const total = lines.find((l) => l.startsWith('  total '))!;
      expect(total).toContain('$22.71');
      expect(total).toContain('$40.10');
    });

    it("shows a vercel entry's billing period in Los Angeles dates", () => {
      const lines = renderCostTable(report).split('\n');
      expect(lines.find((l) => l.includes('atlas-app'))).toContain('(team_a, period Oct 26 – Nov 26)');
      expect(lines.find((l) => l.includes('team charges'))).toContain('(team_a)');
    });

    it('leaves services out without detail', () => {
      expect(renderCostTable(report)).not.toContain('Fast Data Transfer');
    });

    it('shows services and usage value with detail', () => {
      const out = renderCostTable(report, { detail: true });
      expect(out).toContain('Fast Data Transfer');
      const fn = out.split('\n').find((l) => l.includes('Functions'))!;
      expect(fn).toContain('$0.00 (usage $3.12)');
      expect(out.split('\n').find((l) => l.includes('Fast Data Transfer'))).not.toContain('usage');
    });

    it('shows the vercel account with its unattributed amount', () => {
      const line = renderCostTable(report).split('\n').find((l) => l.includes('vercel:team_a:'))!;
      expect(line).toContain('$23.21');
      expect(line).toContain('not attributed to a linked project $0.50');
    });
  });
});
