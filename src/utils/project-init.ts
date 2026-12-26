import crypto from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import { getProjectRootCached } from './paths';
import { loadEnvFile, type EnvConfig } from './env';
import { parseUserDataEnvContent } from './user-data-substitution';
import type { Provider } from '../types';

/** Template file (at the CLI package root) for each provider's `.env.<provider>`. */
const ENV_TEMPLATES: Partial<Record<Provider, string>> = {
  hetzner: 'env.hetzner.example',
  vultr: 'env.vultr.example',
  digitalocean: 'env.digitalocean.example',
  scaleway: 'env.scaleway.example',
};

/** Keys deploy cannot run without, per provider. */
const REQUIRED_PROVIDER_KEYS: Partial<Record<Provider, string[]>> = {
  hetzner: ['hcloud_token', 'hetzner_location'],
  // An empty vultr_region is fine: deploy asks for one and saves it.
  vultr: ['vultr_api_key'],
  digitalocean: ['digitalocean_token', 'digitalocean_region'],
  scaleway: [
    'scaleway_access_key',
    'scaleway_secret_key',
    'scaleway_organization_id',
    'scaleway_project_id',
    'scaleway_region',
  ],
};

const CLOUDFLARE_KEYS = ['cloudflare_api_token', 'cloudflare_zone_id'];
const HETZNER_OBJECT_STORAGE_KEYS = ['object_storage_access_key', 'object_storage_secret_key'];

/** Filled in by deploy (or Terraform), never by the user. */
const BUILT_IN_USER_DATA_VARS = new Set(['project_name', 'environment', 'cloud_provider', 'volume_name']);
/** Only needed for private repositories. */
const OPTIONAL_USER_DATA_VARS = new Set(['github_access_token']);

const USER_DATA_VAR_REASONS: Record<string, string> = {
  github_access_token: 'only for private repos; leave empty for public',
  ssh_public_key: 'same key as infrastructure.access.ssh_public_key',
};

const PLACEHOLDER_PATTERN = /your_|_here$|^change-me$|REPLACE|AAAA\.\.\./i;

export interface InitFileResult {
  path: string;
  status: 'created' | 'exists';
}

export interface MissingValue {
  file: string;
  key: string;
  reason: string;
}

export function isPlaceholderValue(value: string | undefined): boolean {
  return !value?.trim() || PLACEHOLDER_PATTERN.test(value.trim());
}

/** Locate the bundled `.env.<provider>` template, or null for providers without one. */
export function getEnvTemplatePath(provider: Provider): string | null {
  const name = ENV_TEMPLATES[provider];
  if (!name) {
    return null;
  }
  const candidate = path.join(getProjectRootCached(), name);
  return fs.existsSync(candidate) ? candidate : null;
}

function bundledTemplate(name: string): string {
  const candidate = path.join(getProjectRootCached(), name);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Bundled template not found: ${candidate}`);
  }
  return candidate;
}

/** Copy the provider's env template to `.env.<provider>` unless that file already exists. */
export async function writeProviderEnvFile(
  workspace: string,
  provider: Provider
): Promise<InitFileResult | null> {
  const template = getEnvTemplatePath(provider);
  if (!template) {
    return null;
  }
  const target = path.join(workspace, `.env.${provider}`);
  if (await fs.pathExists(target)) {
    return { path: target, status: 'exists' };
  }
  await fs.copy(template, target);
  return { path: target, status: 'created' };
}

function setEnvLine(content: string, key: string, value: string): string {
  const line = new RegExp(`^${key}=.*$`, 'm');
  return line.test(content) ? content.replace(line, `${key}=${value}`) : `${content.trimEnd()}\n${key}=${value}\n`;
}

/**
 * Copy the user_data env template to `.env.user_data` unless it exists, with the values
 * boundary can fill safely: the SSH key from infra config and a random sudo password.
 */
export async function writeUserDataEnvFile(
  workspace: string,
  options: { sshPublicKey?: string }
): Promise<InitFileResult> {
  const target = path.join(workspace, '.env.user_data');
  if (await fs.pathExists(target)) {
    return { path: target, status: 'exists' };
  }
  let content = await fs.readFile(bundledTemplate('env.user_data.example'), 'utf-8');
  content = setEnvLine(content, 'sudo_password', crypto.randomBytes(18).toString('base64url'));
  if (options.sshPublicKey && !isPlaceholderValue(options.sshPublicKey)) {
    content = setEnvLine(content, 'ssh_public_key', options.sshPublicKey.trim());
  }
  await fs.writeFile(target, content, { encoding: 'utf-8', mode: 0o600 });
  return { path: target, status: 'created' };
}

/** Append `.env*` and `.boundary/` to `.gitignore` when they are not already ignored. */
export async function ensureGitignore(workspace: string): Promise<string[]> {
  const gitignorePath = path.join(workspace, '.gitignore');
  const existing = (await fs.pathExists(gitignorePath)) ? await fs.readFile(gitignorePath, 'utf-8') : '';
  const lines = new Set(existing.split('\n').map((l) => l.trim()));
  const wanted = [
    { entry: '.env*', covered: ['.env*', '.env.*'] },
    { entry: '.boundary/', covered: ['.boundary', '.boundary/', '/.boundary', '/.boundary/'] },
  ];
  const added = wanted.filter((w) => !w.covered.some((c) => lines.has(c))).map((w) => w.entry);
  if (added.length > 0) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    await fs.appendFile(gitignorePath, `${prefix}${added.join('\n')}\n`);
  }
  return added;
}

function hasValue(env: EnvConfig, key: string): boolean {
  return [key, key.toUpperCase(), `TF_VAR_${key}`].some((k) => !isPlaceholderValue(env[k]));
}

/** Provider credentials (and Cloudflare / object storage keys the config needs) still unset. */
export function findMissingProviderValues(
  workspace: string,
  provider: Provider,
  config: any
): MissingValue[] {
  const file = `.env.${provider}`;
  const env = { ...loadEnvFile(path.join(workspace, '.env')), ...loadEnvFile(path.join(workspace, file)) };
  const infra = config?.infrastructure ?? {};

  const needed = (REQUIRED_PROVIDER_KEYS[provider] ?? []).map((key) => ({ key, reason: 'required' }));
  const domains = infra.networking?.domains;
  if (Array.isArray(domains) && domains.length > 0) {
    needed.push(...CLOUDFLARE_KEYS.map((key) => ({ key, reason: 'networking.domains is set' })));
  }
  if (provider === 'hetzner' && infra.storage?.object_storage?.enabled === true) {
    needed.push(
      ...HETZNER_OBJECT_STORAGE_KEYS.map((key) => ({ key, reason: 'storage.object_storage is enabled' }))
    );
  }

  return needed.filter(({ key }) => !hasValue(env, key)).map(({ key, reason }) => ({ file, key, reason }));
}

/** Template variables user_data.tftpl needs that `.env.user_data` doesn't provide yet. */
export async function findMissingUserDataValues(
  workspace: string,
  requiredVars: string[]
): Promise<MissingValue[]> {
  const file = '.env.user_data';
  const filePath = path.join(workspace, file);
  const env = (await fs.pathExists(filePath))
    ? parseUserDataEnvContent(await fs.readFile(filePath, 'utf-8'))
    : {};

  return requiredVars
    .filter((key) => !BUILT_IN_USER_DATA_VARS.has(key))
    .filter((key) => isPlaceholderValue(env[key]))
    // An empty token is how you say "public repo"; only flag it if it's still a placeholder.
    .filter((key) => !(OPTIONAL_USER_DATA_VARS.has(key) && env[key] === ''))
    .map((key) => ({
      file,
      key,
      reason: USER_DATA_VAR_REASONS[key] ?? 'used by user_data.tftpl',
    }));
}

/** Infra config values deploy needs that are missing or still the example placeholder. */
export function findMissingInfraValues(configFile: string, config: any): MissingValue[] {
  const key = config?.infrastructure?.access?.ssh_public_key;
  return isPlaceholderValue(key)
    ? [{ file: path.basename(configFile), key: 'infrastructure.access.ssh_public_key', reason: 'required' }]
    : [];
}

/** A local update script that `infrastructure.lifecycle.update` does not run yet. */
export async function findUnwiredUpdateScript(workspace: string, config: any): Promise<string | null> {
  if (config?.infrastructure?.lifecycle?.update) {
    return null;
  }
  for (const candidate of ['update.sh', 'scripts/update.sh']) {
    if (await fs.pathExists(path.join(workspace, candidate))) {
      return `./${candidate}`;
    }
  }
  return null;
}
