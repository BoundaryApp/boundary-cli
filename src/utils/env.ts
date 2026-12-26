import fs from 'fs-extra';
import { join, dirname } from 'path';
import { logger } from './logger';
import { getUserConfigDir } from './paths';
import { getProviderAlias } from './provider-aliases';
import { applyTfVarAliases, normalizeProcessEnvTfVars } from './tf-var-aliases';
import type { Provider } from '../types';

export interface EnvConfig {
  [key: string]: string;
}

/**
 * Load and parse a .env file
 */
export function loadEnvFile(filePath: string): EnvConfig {
  const config: EnvConfig = {};

  if (!fs.existsSync(filePath)) {
    return config;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');

    for (const line of lines) {
      const trimmedLine = line.trim();

      // Skip empty lines and comments
      if (!trimmedLine || trimmedLine.startsWith('#')) {
        continue;
      }

      // Parse KEY=value format
      const equalIndex = trimmedLine.indexOf('=');
      if (equalIndex > 0) {
        const key = trimmedLine.substring(0, equalIndex).trim();
        const value = trimmedLine.substring(equalIndex + 1).trim();

        // Remove quotes if present
        const cleanValue = value.replace(/^["']|["']$/g, '');
        config[key] = cleanValue;
      }
    }
  } catch (error) {
    logger.warn(`Failed to load .env file: ${filePath}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return config;
}

/**
 * Merge environment configurations with precedence.
 * Later configurations override earlier ones.
 */
export function mergeEnvConfigs(...configs: EnvConfig[]): EnvConfig {
  const merged: EnvConfig = {};

  for (const config of configs) {
    Object.assign(merged, config);
  }

  return merged;
}

function loadProviderEnv(dir: string, provider: string): EnvConfig {
  const providerEnvPath = join(dir, `.env.${provider}`);
  let providerEnv = loadEnvFile(providerEnvPath);

  if (Object.keys(providerEnv).length === 0) {
    try {
      const providerAlias = getProviderAlias(provider as Provider);
      providerEnv = loadEnvFile(join(dir, `.env.${providerAlias}`));
    } catch {
      // Provider alias not found
    }
  }

  return providerEnv;
}

/**
 * Load and merge .env files from a flat workspace root.
 *
 * Precedence (low → high):
 *   <user>/.env → <user>/.env.<provider> →
 *   .env → .env.<provider> → .env.<environment> → .env.<environment>.<provider>
 * where <user> is getUserConfigDir().
 */
export function loadProjectEnv(
  workspaceRoot: string,
  environmentName?: string,
  provider?: string
): EnvConfig {
  const userDir = getUserConfigDir();
  const userEnv = loadEnvFile(join(userDir, '.env'));
  const userProviderEnv = provider ? loadProviderEnv(userDir, provider) : {};
  const rootEnv = loadEnvFile(join(workspaceRoot, '.env'));
  const rootProviderEnv = provider ? loadProviderEnv(workspaceRoot, provider) : {};

  let environmentEnv: EnvConfig = {};
  let environmentProviderEnv: EnvConfig = {};

  if (environmentName) {
    environmentEnv = loadEnvFile(join(workspaceRoot, `.env.${environmentName}`));
    if (provider) {
      environmentProviderEnv = loadEnvFile(
        join(workspaceRoot, `.env.${environmentName}.${provider}`)
      );
      if (Object.keys(environmentProviderEnv).length === 0) {
        try {
          const providerAlias = getProviderAlias(provider as Provider);
          environmentProviderEnv = loadEnvFile(
            join(workspaceRoot, `.env.${environmentName}.${providerAlias}`)
          );
        } catch {
          // ignore
        }
      }
    }
  }

  const mergedEnv = mergeEnvConfigs(
    userEnv,
    userProviderEnv,
    rootEnv,
    rootProviderEnv,
    environmentEnv,
    environmentProviderEnv
  );

  logger.info(
    `Loaded .env files from ${workspaceRoot}${environmentName ? ` (${environmentName})` : ''}${provider ? ` [${provider}]` : ''}`,
    {
      userEnvKeys: Object.keys(userEnv).length,
      userProviderEnvKeys: Object.keys(userProviderEnv).length,
      rootEnvKeys: Object.keys(rootEnv).length,
      rootProviderEnvKeys: Object.keys(rootProviderEnv).length,
      environmentEnvKeys: Object.keys(environmentEnv).length,
      environmentProviderEnvKeys: Object.keys(environmentProviderEnv).length,
      mergedKeys: Object.keys(mergedEnv).length,
    }
  );

  return mergedEnv;
}

/**
 * Apply environment variables to process.env, filling TF_VAR_* from cleaner aliases.
 */
export function applyEnvToProcess(envConfig: EnvConfig): void {
  const normalized = applyTfVarAliases(envConfig, process.env as Record<string, string | undefined>);
  for (const [key, value] of Object.entries(normalized)) {
    process.env[key] = value;
  }
  normalizeProcessEnvTfVars();
}

/**
 * Get environment variables for Terraform operations (flat workspace).
 */
export function getTerraformEnv(
  workspaceRoot: string,
  environmentName?: string,
  provider?: string
): EnvConfig {
  const envConfig = loadProjectEnv(workspaceRoot, environmentName, provider);
  applyEnvToProcess(envConfig);
  // Return aliased view so callers see TF_VAR_* even when files used clean names
  return applyTfVarAliases(envConfig, process.env as Record<string, string | undefined>);
}

/**
 * Merge env maps, apply TF_VAR aliases, and write into process.env.
 * Use after combining provider .env files with .env.cloudflare, etc.
 */
export function applyMergedEnvToProcess(...configs: EnvConfig[]): EnvConfig {
  const merged = mergeEnvConfigs(...configs);
  const normalized = applyTfVarAliases(merged, process.env as Record<string, string | undefined>);
  for (const [key, value] of Object.entries(normalized)) {
    process.env[key] = value;
  }
  normalizeProcessEnvTfVars();
  return normalized;
}

/**
 * Load `.env.mailgun` and optional `.env.mailgun.<environment>`, merge into process.env.
 * Does not require Mailgun keys to be present.
 */
export function loadMailgunEnv(workspaceRoot: string, environment?: string): EnvConfig {
  const rootMailgunEnv = loadEnvFile(join(workspaceRoot, '.env.mailgun'));
  const envMailgunEnv = environment
    ? loadEnvFile(join(workspaceRoot, `.env.mailgun.${environment}`))
    : {};
  const mailgunEnv = mergeEnvConfigs(rootMailgunEnv, envMailgunEnv);
  if (Object.keys(mailgunEnv).length === 0) {
    return mailgunEnv;
  }
  for (const [key, value] of Object.entries(mailgunEnv)) {
    process.env[key] = value;
  }
  return mailgunEnv;
}

/**
 * Get Mailgun private API key from env.
 */
export function getMailgunApiKey(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string | undefined {
  return env['MAILGUN_API_KEY'] || env['mailgun_api_key'] || undefined;
}

/**
 * Get Hetzner token from env - supports HCLOUD_TOKEN, TF_VAR_hcloud_token, and TF_VAR_hetzner_token (alias)
 */
export function getHetznerToken(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string | undefined {
  return env['HCLOUD_TOKEN'] || env['TF_VAR_hcloud_token'] || env['TF_VAR_hetzner_token'] || env['hcloud_token'] || env['hetzner_token'];
}

/**
 * Get Hetzner location from env - supports TF_VAR_hetzner_location and TF_VAR_hcloud_location (alias)
 */
export function getHetznerLocation(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string | undefined {
  return (
    env['TF_VAR_hetzner_location'] ||
    env['TF_VAR_hcloud_location'] ||
    env['hetzner_location'] ||
    env['hcloud_location'] ||
    env['HCLOUD_LOCATION']
  );
}

/**
 * Write environment variables to a .env file
 */
export function writeEnvFile(filePath: string, envConfig: EnvConfig, append = false): void {
  try {
    fs.ensureDirSync(dirname(filePath));

    let content = '';

    if (append && fs.existsSync(filePath)) {
      const existingContent = fs.readFileSync(filePath, 'utf8');
      content = existingContent;

      if (!content.endsWith('\n')) {
        content += '\n';
      }
    }

    for (const [key, value] of Object.entries(envConfig)) {
      const keyRegex = new RegExp(`^${key}=.*$`, 'm');
      if (keyRegex.test(content)) {
        const globalKeyRegex = new RegExp(`^${key}=.*$`, 'gm');
        content = content.replace(globalKeyRegex, `${key}=${value}`);
      } else {
        content += `${key}=${value}\n`;
      }
    }

    fs.writeFileSync(filePath, content, 'utf8');

    logger.info(`Updated .env file: ${filePath}`, {
      keys: Object.keys(envConfig),
      append,
    });
  } catch (error) {
    logger.error(`Failed to write .env file: ${filePath}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
