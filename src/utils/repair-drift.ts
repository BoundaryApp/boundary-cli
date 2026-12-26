import fs from 'fs-extra';
import path from 'path';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/connection';
import { deployments, environments, projects } from '../db/schema';
import { hasConfigFiles, hasRunningInfrastructure } from './tools';
import { getDeploymentWorkingDir } from './paths';

export const DEFAULT_REPAIR_STATUSES = ['deployed', 'deploying', 'pending'] as const;

export type DriftKind = 'missing_dir' | 'missing_config' | 'missing_state_or_outputs';

export type DeploymentDriftRow = {
  deploymentId: string;
  status: string;
  provider: string;
  projectName: string;
  environmentName: string;
  deploymentPath: string;
  driftKinds: DriftKind[];
  needsGenerate: boolean;
  needsImport: boolean;
};

export type RepairDriftFilter = {
  project?: string;
  environment?: string;
  provider?: string;
  statuses?: string[];
};

/**
 * Classify drift for a deployment directory (async; uses same helpers as status).
 */
export async function classifyDeploymentDrift(deploymentPath: string): Promise<{
  driftKinds: DriftKind[];
  needsGenerate: boolean;
  needsImport: boolean;
}> {
  if (!(await fs.pathExists(deploymentPath))) {
    return {
      driftKinds: ['missing_dir'],
      needsGenerate: true,
      needsImport: true
    };
  }

  const stat = await fs.stat(deploymentPath);
  if (!stat.isDirectory()) {
    return {
      driftKinds: ['missing_dir'],
      needsGenerate: true,
      needsImport: true
    };
  }

  const configOk = await hasConfigFiles(deploymentPath);
  const driftKinds: DriftKind[] = [];

  if (!configOk) {
    driftKinds.push('missing_config');
  }

  const stateFile = path.join(deploymentPath, 'terraform.tfstate');
  const stateExists = await fs.pathExists(stateFile);
  const hasOutputs = stateExists ? await hasRunningInfrastructure(deploymentPath) : false;

  if (configOk && (!stateExists || !hasOutputs)) {
    driftKinds.push('missing_state_or_outputs');
  }

  const needsGenerate = driftKinds.includes('missing_dir') || driftKinds.includes('missing_config');
  const needsImport =
    driftKinds.includes('missing_dir') ||
    driftKinds.includes('missing_config') ||
    driftKinds.includes('missing_state_or_outputs');

  return {
    driftKinds,
    needsGenerate,
    needsImport
  };
}

/**
 * Load deployment rows from SQLite with project/environment names for `.boundary/<env>/<provider>` paths.
 * Returns empty array when SKIP_DB_INIT is set.
 * `projectRoot` is retained for call-site compatibility; paths use getDeploymentWorkingDir().
 */
export async function loadDeploymentsWithDrift(
  _projectRoot: string,
  filter: RepairDriftFilter
): Promise<DeploymentDriftRow[]> {
  if (process.env['SKIP_DB_INIT']) {
    return [];
  }

  const statuses = filter.statuses?.length ? filter.statuses : [...DEFAULT_REPAIR_STATUSES];

  const conditions = [inArray(deployments.status, statuses)];

  if (filter.project) {
    conditions.push(eq(projects.name, filter.project));
  }
  if (filter.environment) {
    conditions.push(eq(environments.name, filter.environment));
  }
  if (filter.provider) {
    conditions.push(eq(deployments.provider, filter.provider));
  }

  const rows = await db
    .select({
      deploymentId: deployments.id,
      status: deployments.status,
      provider: deployments.provider,
      projectName: projects.name,
      environmentName: environments.name
    })
    .from(deployments)
    .innerJoin(projects, eq(deployments.projectId, projects.id))
    .innerJoin(environments, eq(deployments.environmentId, environments.id))
    .where(and(...conditions));

  const out: DeploymentDriftRow[] = [];

  for (const r of rows) {
    const deploymentPath = getDeploymentWorkingDir(r.environmentName, r.provider);
    const c = await classifyDeploymentDrift(deploymentPath);
    if (c.driftKinds.length === 0) {
      continue;
    }
    out.push({
      deploymentId: r.deploymentId,
      status: r.status,
      provider: r.provider,
      projectName: r.projectName,
      environmentName: r.environmentName,
      deploymentPath,
      driftKinds: c.driftKinds,
      needsGenerate: c.needsGenerate,
      needsImport: c.needsImport
    });
  }

  return out;
}
