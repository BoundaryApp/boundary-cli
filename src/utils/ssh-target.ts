import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { getEnvValue } from './user-data-substitution';
import { extractIpAddressFromState } from './tools';
import { probeSsh, type SshRemoteOptions } from './ssh-remote';

const execFileAsync = promisify(execFile);

/**
 * Resolve instance public IP from terraform output, then state.
 */
export async function resolvePublicIp(workingDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'terraform',
      ['output', '-raw', 'public_ip'],
      { cwd: workingDir, encoding: 'utf8', maxBuffer: 1024 * 1024 }
    );
    const ip = stdout.trim();
    if (ip && ip !== 'null') {
      return ip;
    }
  } catch {
    // fall through to state
  }

  const fromState = await extractIpAddressFromState(workingDir);
  if (fromState) {
    return fromState;
  }

  throw new Error(
    `Could not resolve public IP from terraform output or state in ${workingDir}. Deploy first, or check terraform output public_ip.`
  );
}

export function buildUserCandidates(
  explicitUser: string | undefined,
  envVars: Record<string, string>
): string[] {
  if (explicitUser) {
    return [explicitUser];
  }
  const sudo =
    getEnvValue(envVars, 'sudo_username') || getEnvValue(envVars, 'SUDO_USERNAME');
  const candidates: string[] = [];
  if (sudo) {
    candidates.push(sudo);
  }
  for (const u of ['root', 'ubuntu']) {
    if (!candidates.includes(u)) {
      candidates.push(u);
    }
  }
  return candidates;
}

export function resolveIdentity(cliIdentity: string | undefined): string | undefined {
  const fromCli = cliIdentity?.trim();
  if (fromCli) {
    return path.resolve(fromCli);
  }
  const fromEnv = process.env['BOUNDARY_SSH_IDENTITY']?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return undefined;
}

export async function pickSshUser(
  host: string,
  candidates: string[],
  opts: SshRemoteOptions
): Promise<string> {
  const errors: string[] = [];
  for (const user of candidates) {
    try {
      await probeSsh(host, user, opts);
      return user;
    } catch (err) {
      errors.push(`${user}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `SSH connection failed for all users (${candidates.join(', ')}):\n  ${errors.join('\n  ')}`
  );
}
