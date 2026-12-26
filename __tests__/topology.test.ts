import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { insertDeployRecord, finishDeployRecord } from '../src/db/deploy-records';
import { buildTopologyReport, readWorkspaceTopology } from '../src/topology/topology';
import { listBoundaryEnvironments } from '../src/commands/projects';

const T1 = new Date('2026-12-01T10:00:00Z');
const T2 = new Date('2026-12-02T10:00:00Z');
const NOW = new Date('2026-12-04T18:00:00Z');

let base: string;
let savedXdg: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'topology-'));
  savedXdg = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_CONFIG_HOME'] = join(base, 'xdg');
  mkdirSync(join(base, 'xdg'));
});
afterEach(() => {
  if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
  else process.env['XDG_CONFIG_HOME'] = savedXdg;
  rmSync(base, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

/** A storefront-like workspace: production and staging on vultr, a vercel section, a github-clone url. */
function workspace(name = 'api', over: { infra?: Record<string, unknown>; staging?: unknown } = {}): string {
  const root = join(base, name);
  mkdirSync(join(root, '.boundary', 'production', 'vultr'), { recursive: true });
  mkdirSync(join(root, '.boundary', 'staging', 'vultr'), { recursive: true });
  mkdirSync(join(root, '.boundary', 'logs'), { recursive: true });
  writeJson(join(root, 'infra.json'), {
    vars: { domain: 'acme.test' },
    vercel: { team: 'team_1', projects: ['prj_a', 'prj_b'], teamCharges: true },
    infrastructure: {
      networking: { domains: ['api.{{vars.domain}}', '*.{{vars.domain}}'] },
      initialization: {
        user_data: {
          modules: ['github-clone'],
          options: { 'github-clone': { url: 'https://github.com/acme/api.git', branch: 'main' } },
        },
      },
    },
    ...over.infra,
  });
  writeJson(join(root, 'infra.staging.json'), over.staging ?? { vars: { domain: 'staging.acme.test' } });
  return root;
}

function record(root: string, project: string, environment: string, startedAt: Date, outcome: 'success' | 'failure', provider = 'vultr') {
  const h = openWorkspaceDatabase(join(root, '.boundary', 'boundary.db'));
  try {
    const id = insertDeployRecord(h.db, {
      project,
      environment,
      provider,
      command: 'update',
      sha: (outcome === 'success' ? 'a' : 'b').repeat(40),
      ref: 'origin/staging',
      shaSource: 'github_deployment',
      onRemote: true,
      repo: 'acme/api',
      startedAt,
    });
    finishDeployRecord(h.db, id, outcome, new Date(startedAt.getTime() + 60_000));
  } finally {
    h.close();
  }
}

describe('listBoundaryEnvironments', () => {
  it('lists environment directories with their providers, skipping logs, hidden directories and stray files', () => {
    const root = workspace();
    mkdirSync(join(root, '.boundary', 'empty'));
    writeFileSync(join(root, '.boundary', 'boundary.db-wal'), '');
    mkdirSync(join(root, '.boundary', 'filesonly'));
    writeFileSync(join(root, '.boundary', 'filesonly', 'x'), '');
    // A stray .boundary/.boundary/logs, left by a run started inside .boundary/.
    mkdirSync(join(root, '.boundary', '.boundary', 'logs'), { recursive: true });
    expect(listBoundaryEnvironments(root)).toEqual([
      { environment: 'empty', providers: [] },
      { environment: 'production', providers: ['vultr'] },
      { environment: 'staging', providers: ['vultr'] },
    ]);
  });

  it('is empty without a .boundary directory and does not create one', () => {
    const root = join(base, 'bare');
    mkdirSync(root);
    expect(listBoundaryEnvironments(root)).toEqual([]);
    expect(existsSync(join(root, '.boundary'))).toBe(false);
  });
});

describe('readWorkspaceTopology', () => {
  it('reports a storefront-like workspace', async () => {
    const root = workspace();
    record(root, 'api', 'staging', T1, 'success');
    record(root, 'api', 'staging', T2, 'failure');

    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toEqual([]);
    expect(project).toMatchObject({
      project: 'api',
      workspace: root,
      repo: 'acme/api',
      vercel: { team: 'team_1', projects: ['prj_a', 'prj_b'] },
    });
    expect(project.vercel).not.toHaveProperty('teamCharges');
    const [production, staging] = project.environments;
    expect(production).toEqual({
      environment: 'production',
      provider: 'vultr',
      domains: ['api.acme.test', '*.acme.test'],
      vercelTarget: 'production',
      lastDeploy: null,
      lastSuccessfulDeploy: null,
    });
    expect(staging).toMatchObject({
      environment: 'staging',
      provider: 'vultr',
      domains: ['api.staging.acme.test', '*.staging.acme.test'],
      vercelTarget: 'staging',
      lastDeploy: {
        command: 'update',
        sha: 'b'.repeat(40),
        ref: 'origin/staging',
        shaSource: 'github_deployment',
        onRemote: true,
        startedAt: '2026-12-02T10:00:00.000Z',
        finishedAt: '2026-12-02T10:01:00.000Z',
        outcome: 'failure',
      },
      lastSuccessfulDeploy: { outcome: 'success', startedAt: '2026-12-01T10:00:00.000Z' },
    });
  });

  it('prefers github_deployment.repo over the clone url', async () => {
    const root = workspace();
    writeJson(join(root, 'infra.json'), {
      vercel: { team: 'team_1' },
      infrastructure: {
        lifecycle: { update: { github_deployment: { repo: 'acme/other', ref: 'origin/main' }, steps: [] } },
        initialization: {
          user_data: { modules: ['github-clone'], options: { 'github-clone': { url: 'https://github.com/acme/api.git' } } },
        },
      },
    });
    const { project } = await readWorkspaceTopology(root, 'api');
    expect(project.repo).toBe('acme/other');
  });

  it('an environment with records but no directory still appears, with the record provider', async () => {
    const root = workspace();
    record(root, 'api', 'preview', T1, 'success', 'hetzner');
    const { project } = await readWorkspaceTopology(root, 'api');
    expect(project.environments.map((e) => e.environment)).toEqual(['preview', 'production', 'staging']);
    expect(project.environments[0]).toMatchObject({ provider: 'hetzner', vercelTarget: 'preview' });
  });

  it('provider is the latest record provider only when it has that directory', async () => {
    const root = workspace();
    mkdirSync(join(root, '.boundary', 'staging', 'hetzner'));
    record(root, 'api', 'staging', T1, 'success', 'vultr');
    record(root, 'api', 'staging', T2, 'success', 'hetzner');
    record(root, 'api', 'production', T1, 'success', 'scaleway');
    const { project } = await readWorkspaceTopology(root, 'api');
    expect(project.environments.find((e) => e.environment === 'staging')!.provider).toBe('hetzner');
    expect(project.environments.find((e) => e.environment === 'production')!.provider).toBe('vultr');
  });

  it('vercel.target in infra.<env>.json overrides the pairing, and null pairs with nothing', async () => {
    const root = workspace('api', { staging: { vars: { domain: 'staging.acme.test' }, vercel: { target: 'preview-x' } } });
    mkdirSync(join(root, '.boundary', 'dev', 'vultr'), { recursive: true });
    writeJson(join(root, 'infra.dev.json'), { vercel: { target: null } });
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toEqual([]);
    const target = (env: string) => project.environments.find((e) => e.environment === env)!.vercelTarget;
    expect(target('staging')).toBe('preview-x');
    expect(target('dev')).toBeNull();
    expect(target('production')).toBe('production');
  });

  it('vercel.target in infra.json is a gap and is ignored', async () => {
    const root = workspace('api', {
      infra: { vercel: { team: 'team_1', projects: ['prj_a'], target: 'staging' } },
    });
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: 'invalid_config', workspace: root, project: 'api' });
    expect(gaps[0]!.message).toMatch(/vercel\.target/);
    expect(project.environments.map((e) => e.vercelTarget)).toEqual(['production', 'staging']);
    expect(project.vercel).toEqual({ team: 'team_1', projects: ['prj_a'] });
  });

  it('without a vercel section, vercel and every vercelTarget are null', async () => {
    const root = workspace('api', { infra: { vercel: undefined } });
    const { project } = await readWorkspaceTopology(root, 'api');
    expect(project.vercel).toBeNull();
    expect(project.environments.map((e) => e.vercelTarget)).toEqual([null, null]);
  });

  it('without boundary.db, deploys are null and the file is not created', async () => {
    const root = workspace();
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toEqual([]);
    expect(project.environments.every((e) => e.lastDeploy === null && e.lastSuccessfulDeploy === null)).toBe(true);
    expect(existsSync(join(root, '.boundary', 'boundary.db'))).toBe(false);
  });

  it('a boundary.db that cannot be opened is a gap, and environments still report', async () => {
    const root = workspace();
    writeFileSync(join(root, '.boundary', 'boundary.db'), 'not a database, just text long enough to be read as a header');
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: 'invalid_config', workspace: root });
    expect(project.environments).toHaveLength(2);
  });

  it('an infra.<env>.json that does not parse nulls that environment only', async () => {
    const root = workspace('api', { staging: '{' });
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: 'invalid_config', environment: 'staging', workspace: root, project: 'api' });
    const staging = project.environments.find((e) => e.environment === 'staging')!;
    expect(staging.domains).toBeNull();
    expect(project.environments.find((e) => e.environment === 'production')!.domains).toEqual(['api.acme.test', '*.acme.test']);
  });

  it('a placeholder that does not resolve nulls that environment only', async () => {
    const root = workspace('api', { staging: { infrastructure: { networking: { domains: ['{{vars.missing}}'] } } } });
    const { project, gaps } = await readWorkspaceTopology(root, 'api');
    expect(gaps.map((g) => g.environment)).toEqual(['staging']);
    expect(project.environments.find((e) => e.environment === 'staging')!.domains).toBeNull();
  });
});

describe('buildTopologyReport', () => {
  it('covers several workspaces, carries extra gaps, and makes no network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const a = workspace('a');
      const b = workspace('b');
      writeJson(join(b, 'infra.json'), '{ not json');
      const report = await buildTopologyReport(
        [
          { root: a, project: 'a' },
          { root: b, project: 'b' },
        ],
        NOW,
        [{ kind: 'workspace_missing', workspace: '/gone', message: 'gone' }]
      );
      expect(report.schemaVersion).toBe(1);
      expect(report.generatedAt).toBe('2026-12-04T18:00:00.000Z');
      expect(report.projects.map((p) => p.project)).toEqual(['a']);
      expect(report.gaps[0]).toMatchObject({ kind: 'workspace_missing' });
      expect(report.gaps.slice(1)).toContainEqual(expect.objectContaining({ kind: 'invalid_config', workspace: b, project: 'b' }));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('boundary-cli projects --json', () => {
  let out: string[];
  let err: string[];
  let exit: ReturnType<typeof vi.spyOn>;
  let writeSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    out = [];
    err = [];
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      out.push(String(chunk));
      return true;
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      err.push(a.map(String).join(' '));
    });
    exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });
  afterEach(() => {
    delete process.env['BOUNDARY_WORKSPACE_ROOT'];
    writeSpy.mockRestore();
    errSpy.mockRestore();
    exit.mockRestore();
  });

  async function run(...args: string[]) {
    const { Command } = await import('commander');
    const { projectsCommand } = await import('../src/commands/projects');
    const program = new Command().exitOverride();
    projectsCommand(program);
    await program.parseAsync(['node', 'boundary', 'projects', ...args]);
  }

  it('--all --json reports every listed workspace and turns list problems into gaps', async () => {
    const a = workspace('a');
    const gone = join(base, 'gone');
    mkdirSync(join(base, 'xdg', 'boundary'), { recursive: true });
    writeJson(join(base, 'xdg', 'boundary', 'workspaces.json'), {
      workspaces: [
        { path: a, project: 'a', lastSeen: '2026-12-01T00:00:00Z' },
        { path: gone, project: 'gone', lastSeen: '2026-12-01T00:00:00Z' },
      ],
    });
    await run('--all', '--json');
    expect(exit).not.toHaveBeenCalled();
    const report = JSON.parse(out.join(''));
    expect(report.schemaVersion).toBe(1);
    expect(report.projects.map((p: { project: string }) => p.project)).toEqual(['a']);
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ kind: 'workspace_missing', workspace: gone, project: 'gone' });
  });

  it('--json reports the current workspace', async () => {
    const a = workspace('a');
    const { setWorkspaceRoot } = await import('../src/utils/paths');
    setWorkspaceRoot(a);
    await run('--json');
    const report = JSON.parse(out.join(''));
    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]).toMatchObject({ project: 'a', workspace: a, repo: 'acme/api' });
  });

  it('--json with an infra.json that does not parse prints a report with a gap', async () => {
    const a = workspace('a');
    writeJson(join(a, 'infra.json'), '{');
    const { setWorkspaceRoot } = await import('../src/utils/paths');
    setWorkspaceRoot(a);
    await run('--json');
    expect(exit).not.toHaveBeenCalled();
    const report = JSON.parse(out.join(''));
    expect(report.projects).toEqual([]);
    expect(report.gaps).toEqual([expect.objectContaining({ kind: 'invalid_config', workspace: a })]);
  });

  it('--all without --json exits 1', async () => {
    await expect(run('--all')).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('--all needs --json');
    expect(out).toEqual([]);
  });
});

describe('skipsLocalState for projects', () => {
  it('skips local state only with --all', async () => {
    const { skipsLocalState } = await import('../src/utils/local-state-argv');
    expect(skipsLocalState(['node', 'boundary', 'projects', '--all', '--json'])).toBe(true);
    expect(skipsLocalState(['node', 'boundary', 'projects', '--json'])).toBe(false);
  });
});
