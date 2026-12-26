import fs from 'fs-extra';
import path from 'path';
import { sha512Crypt, deriveSudoSalt } from './sha512-crypt';

export interface SubstituteResult {
  script: string;
  variableCount: number;
  /** Parsed env map used for substitution (includes built-ins when an env file exists). */
  envVars: Record<string, string>;
}

/** Common short/long environment name aliases for `.env.user_data.*` lookup. */
const USER_DATA_ENV_ALIASES: Record<string, string[]> = {
  production: ['prod'],
  prod: ['production'],
  staging: ['stage'],
  stage: ['staging'],
  development: ['dev'],
  dev: ['development'],
};

/**
 * Candidate paths for user_data env files (exact env, then aliases, then generic).
 */
export function getUserDataEnvFileCandidates(projectRoot: string, environment: string): string[] {
  const names = [`.env.user_data.${environment}`];
  for (const alias of USER_DATA_ENV_ALIASES[environment] ?? []) {
    names.push(`.env.user_data.${alias}`);
  }
  names.push('.env.user_data');
  return names.map((name) => path.join(projectRoot, name));
}

/**
 * Parse KEY=value lines from .env.user_data content.
 */
export function parseUserDataEnvContent(envContent: string): Record<string, string> {
  const envVars: Record<string, string> = {};

  for (const line of envContent.split('\n')) {
    const trimmedLine = line.trim();
    if (trimmedLine && !trimmedLine.startsWith('#')) {
      const equalIndex = trimmedLine.indexOf('=');
      if (equalIndex > 0) {
        const key = trimmedLine.substring(0, equalIndex).trim();
        let value = trimmedLine.substring(equalIndex + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
          value = value.slice(1, -1).replace(/\\"/g, '"');
        } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
          value = value.slice(1, -1).replace(/\\'/g, "'");
        }
        envVars[key] = value;
      }
    }
  }

  return envVars;
}

/**
 * Load `.env.user_data.<environment>` (or alias like `.prod` for `production`)
 * or `.env.user_data` and merge built-ins.
 * Returns an empty object (plus built-ins) when no env file exists.
 */
export async function loadUserDataEnvVars(
  project: string,
  environment: string,
  provider: string,
  projectRoot: string
): Promise<{ envVars: Record<string, string>; envFilePath: string | null }> {
  const candidates = getUserDataEnvFileCandidates(projectRoot, environment);

  let userDataEnvPath: string | null = null;
  for (const candidate of candidates) {
    if (await fs.pathExists(candidate)) {
      userDataEnvPath = candidate;
      break;
    }
  }

  const envVars: Record<string, string> = userDataEnvPath
    ? parseUserDataEnvContent(await fs.readFile(userDataEnvPath, 'utf-8'))
    : {};

  envVars['PROJECT_NAME'] = project;
  envVars['ENVIRONMENT'] = environment;
  envVars['CLOUD_PROVIDER'] = provider;
  addSudoPasswordHash(envVars, project, environment);

  return { envVars, envFilePath: userDataEnvPath };
}

/**
 * Set `sudo_password_hash` (SHA-512 crypt of `sudo_password`) unless the env file sets it, so
 * user_data can set the password with `chpasswd -e` and never carry it in plain text.
 */
export function addSudoPasswordHash(
  envVars: Record<string, string>,
  project: string,
  environment: string
): void {
  if (getEnvValue(envVars, 'sudo_password_hash')) {
    return;
  }
  const password = getEnvValue(envVars, 'sudo_password');
  if (!password) {
    envVars['sudo_password_hash'] = '';
    return;
  }
  const username = getEnvValue(envVars, 'sudo_username') ?? '';
  envVars['sudo_password_hash'] = sha512Crypt(
    password,
    deriveSudoSalt(project, environment, username)
  );
}

/**
 * Replace `${lowercase_key}` placeholders using env var keys (matched case-insensitively via lowercasing).
 */
export function applyEnvPlaceholders(text: string, envVars: Record<string, string>): string {
  let result = text;
  for (const [key, value] of Object.entries(envVars)) {
    const lowercaseKey = key.toLowerCase();
    const placeholder = `\${${lowercaseKey}}`;
    const escapedPlaceholder = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A function, so `$&` and the like in a value (a password, a crypt hash) stay literal.
    result = result.replace(new RegExp(escapedPlaceholder, 'g'), () => value);
  }
  return result;
}

/** Case-insensitive lookup in an env map. */
export function getEnvValue(envVars: Record<string, string>, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(envVars, name)) {
    return envVars[name];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(envVars)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

/**
 * Substitute template variables in a user_data script from .env.user_data
 * at the workspace root (flat layout).
 */
export async function substituteUserDataVariables(
  startupScript: string,
  project: string,
  environment: string,
  provider: string,
  projectRoot: string
): Promise<SubstituteResult> {
  try {
    const { envVars, envFilePath } = await loadUserDataEnvVars(
      project,
      environment,
      provider,
      projectRoot
    );

    if (!envFilePath) {
      // Still return built-ins so callers (e.g. files injection) can use them
      return {
        script: applyEnvPlaceholders(startupScript, envVars),
        variableCount: 0,
        envVars,
      };
    }

    const substitutedScript = applyEnvPlaceholders(startupScript, envVars);
    return {
      script: substitutedScript,
      variableCount: Object.keys(envVars).length,
      envVars,
    };
  } catch {
    return { script: startupScript, variableCount: 0, envVars: {} };
  }
}

/**
 * Resolve a user_data template path at the workspace root.
 * Tries `<name>.tftpl` then `user_data.tftpl`.
 */
export async function resolveUserDataTemplate(
  workspaceRoot: string,
  scriptName?: string
): Promise<string | null> {
  const candidates: string[] = [];
  if (scriptName) {
    const base = scriptName.endsWith('.tftpl') ? scriptName : `${scriptName}.tftpl`;
    candidates.push(path.join(workspaceRoot, base));
  }
  candidates.push(path.join(workspaceRoot, 'user_data.tftpl'));

  for (const candidate of candidates) {
    if (await fs.pathExists(candidate)) {
      return candidate;
    }
  }
  return null;
}
