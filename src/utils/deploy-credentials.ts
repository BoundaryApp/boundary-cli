import path from 'path';
import chalk from 'chalk';
import type { Provider } from '../types';
import { getTerraformEnv, loadEnvFile, mergeEnvConfigs, applyMergedEnvToProcess } from './env';
import { getInfrastructureWorkspaceRoot } from './paths';

/**
 * Load the same .env / Cloudflare merge as deploy's `sourceCredentials`, mutating `process.env`.
 * Used by `import-state` for API discovery without duplicating deploy logic.
 */
export function sourceDeployCredentials(
  _project: string,
  environment: string,
  provider: Provider
): void {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  const envConfig = getTerraformEnv(workspaceRoot, environment, provider);

  const rootCloudflareEnv = loadEnvFile(path.join(workspaceRoot, '.env.cloudflare'));
  const envCloudflareEnv = environment
    ? loadEnvFile(path.join(workspaceRoot, `.env.cloudflare.${environment}`))
    : {};
  const cloudflareEnv = mergeEnvConfigs(rootCloudflareEnv, envCloudflareEnv);
  const mergedEnv = applyMergedEnvToProcess(envConfig, cloudflareEnv);

  if (Object.keys(envConfig).length > 0) {
    console.log(
      chalk.green(`✅ Loaded ${Object.keys(envConfig).length} environment variables from .env files`)
    );
  } else if (Object.keys(mergedEnv).length > 0) {
    console.log(
      chalk.green(
        `✅ Loaded ${Object.keys(mergedEnv).length} environment variables (including Cloudflare)`
      )
    );
  } else {
    console.log(
      chalk.yellow('⚠️  No .env files found for this environment/provider combination')
    );
  }
}
