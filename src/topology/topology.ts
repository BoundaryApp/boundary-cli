import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { findInfrastructureConfig } from '../utils/config-loader';
import { getWorkspaceConfigPaths } from '../utils/paths';
import { inferGithubRepo } from '../utils/github-deployment';
import { extractUserDataSpecFromConfig } from '../utils/user-data-assembler';
import { readVercelLink } from '../cost/vercel-links';
import { openWorkspaceDatabase } from '../db/workspace-db';
import { latestDeployRecords, type DeployRecordRow } from '../db/deploy-records';
import { listBoundaryEnvironments } from '../commands/projects';
import type { Gap } from '../cost/types';

/**
 * `boundary-cli projects --json`: each workspace's environments, domains, backend repo, Vercel
 * link and latest deploy records, from local files only. No network, no tokens.
 */

export interface TopologyDeploy {
  command: string;
  sha: string | null;
  ref: string | null;
  shaSource: string | null;
  onRemote: boolean | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: string;
}

export interface TopologyEnvironment {
  environment: string;
  provider: string | null;
  domains: string[] | null;
  vercelTarget: string | null;
  lastDeploy: TopologyDeploy | null;
  lastSuccessfulDeploy: TopologyDeploy | null;
}

export interface TopologyProject {
  project: string;
  workspace: string;
  repo: string | null;
  vercel: { team: string; projects: string[] } | null;
  environments: TopologyEnvironment[];
}

export interface TopologyReport {
  schemaVersion: 1;
  generatedAt: string;
  projects: TopologyProject[];
  gaps: Gap[];
}

type Latest = Map<string, { last: DeployRecordRow; lastSuccess: DeployRecordRow | null }>;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toDeploy(row: DeployRecordRow | null | undefined): TopologyDeploy | null {
  if (!row) return null;
  return {
    command: row.command,
    sha: row.sha,
    ref: row.ref,
    shaSource: row.shaSource,
    onRemote: row.onRemote,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    outcome: row.outcome,
  };
}

/** The workspace-level config file, parsed as written (no override, no placeholders). Throws when it doesn't parse. */
function readBaseConfig(root: string): { file: string; config: Record<string, unknown> } | null {
  for (const file of getWorkspaceConfigPaths(root)) {
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf-8'));
    } catch (err) {
      throw new Error(`${file} does not parse: ${message(err)}`);
    }
    return { file, config: obj(parsed) ?? {} };
  }
  return null;
}

function repoFrom(config: Record<string, unknown>): string | null {
  const infra = obj(config['infrastructure']) ?? config;
  const gd = obj(obj(obj(infra['lifecycle'])?.['update'])?.['github_deployment']);
  const repo = gd?.['repo'];
  if (typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo)) return repo;
  let url: unknown;
  try {
    url = extractUserDataSpecFromConfig(config)?.options?.['github-clone']?.url;
  } catch {
    url = undefined;
  }
  return inferGithubRepo(typeof url === 'string' ? url : undefined) ?? null;
}

function readLatest(root: string, project: string, gaps: Gap[]): Latest {
  const dbPath = join(root, '.boundary', 'boundary.db');
  if (!existsSync(dbPath)) return new Map();
  try {
    const handle = openWorkspaceDatabase(dbPath);
    try {
      return latestDeployRecords(handle.db, project);
    } finally {
      handle.close();
    }
  } catch (err) {
    gaps.push({
      kind: 'invalid_config',
      workspace: root,
      project,
      message: `${dbPath} could not be read (${message(err)}); deploys are left out.`,
      fix: `Run any boundary-cli command in ${root} to see the error, or move the file aside if it is damaged.`,
    });
    return new Map();
  }
}

/** The provider to report: the last record's when it has a directory (or there are none), else the first directory. */
function pickProvider(providers: string[], latest: DeployRecordRow | undefined): string | null {
  const recorded = latest?.provider;
  if (recorded && (providers.length === 0 || providers.includes(recorded))) return recorded;
  return providers[0] ?? null;
}

/** Whether the environment's own infra.<env>.json sets `vercel.target` (to a name or to null). */
function envFileTarget(overridePath: string | undefined): { set: boolean } {
  if (!overridePath) return { set: false };
  try {
    const raw = obj(JSON.parse(readFileSync(overridePath, 'utf-8')));
    const vercel = obj(raw?.['vercel']);
    return { set: vercel !== undefined && 'target' in vercel };
  } catch {
    return { set: false };
  }
}

export async function readWorkspaceTopology(
  root: string,
  project: string
): Promise<{ project: TopologyProject; gaps: Gap[] }> {
  const gaps: Gap[] = [];
  const base = readBaseConfig(root);
  const baseConfig = base?.config ?? {};

  const { link, gap: linkGap } = readVercelLink(root);
  if (linkGap) gaps.push({ ...linkGap, project });
  const baseVercel = obj(baseConfig['vercel']);
  if (link && baseVercel && 'target' in baseVercel) {
    gaps.push({
      kind: 'invalid_config',
      workspace: root,
      project,
      message: `vercel.target is set in ${base!.file}, where it would pair every environment with one Vercel target; it is ignored.`,
      fix: `Move vercel.target into each infra.<env>.json that needs a target other than its own name, or remove it.`,
    });
  }

  const latest = readLatest(root, project, gaps);
  const dirs = listBoundaryEnvironments(root);
  const names = [...new Set([...dirs.map((d) => d.environment), ...latest.keys()])].sort();

  const environments: TopologyEnvironment[] = [];
  for (const environment of names) {
    const providers = dirs.find((d) => d.environment === environment)?.providers ?? [];
    const records = latest.get(environment);
    let domains: string[] | null = null;
    let vercelTarget: string | null = link ? environment : null;
    try {
      const { config, overridePath } = await findInfrastructureConfig({ projectRoot: root, environment });
      const configured = obj(obj(obj(config)?.['infrastructure'])?.['networking'])?.['domains'];
      domains = Array.isArray(configured) ? configured.filter((d): d is string => typeof d === 'string') : [];
      if (link && envFileTarget(overridePath).set) {
        const target = obj(obj(config)?.['vercel'])?.['target'];
        vercelTarget = typeof target === 'string' && target.trim() ? target : null;
      }
    } catch (err) {
      gaps.push({
        kind: 'invalid_config',
        workspace: root,
        project,
        environment,
        message: `The config for ${environment} could not be read (${message(err)}); its domains are left out.`,
        fix: `Fix infra.json or infra.${environment}.json in ${root}.`,
      });
    }
    environments.push({
      environment,
      provider: pickProvider(providers, records?.last),
      domains,
      vercelTarget,
      lastDeploy: toDeploy(records?.last),
      lastSuccessfulDeploy: toDeploy(records?.lastSuccess),
    });
  }

  return {
    project: {
      project,
      workspace: root,
      repo: repoFrom(baseConfig),
      vercel: link ? { team: link.team, projects: link.projects } : null,
      environments,
    },
    gaps,
  };
}

export async function buildTopologyReport(
  targets: { root: string; project: string }[],
  now: Date,
  extraGaps: Gap[] = []
): Promise<TopologyReport> {
  const projects: TopologyProject[] = [];
  const gaps: Gap[] = [...extraGaps];
  for (const target of targets) {
    try {
      const result = await readWorkspaceTopology(target.root, target.project);
      projects.push(result.project);
      gaps.push(...result.gaps);
    } catch (err) {
      gaps.push({
        kind: 'invalid_config',
        workspace: target.root,
        project: target.project,
        message: `${basename(target.root)} could not be read: ${message(err)}`,
        fix: `Fix the workspace config in ${target.root}.`,
      });
    }
  }
  return { schemaVersion: 1, generatedAt: now.toISOString(), projects, gaps };
}
