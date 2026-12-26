import chalk from 'chalk';
import { MailgunClient, type MailgunAllowlistEntry, type MailgunRegion } from '../providers/mailgun';
import {
  extractEmailConfigFromConfig,
  isMailgunAllowlistEnabled,
  resolveAllowlistDescription,
  shouldRemoveAllowlistOnDestroy,
  type EmailConfig,
} from '../utils/email-config';
import { getMailgunApiKey, loadMailgunEnv } from '../utils/env';
import { findInfrastructureConfig } from '../utils/config-loader';
import { getInfrastructureWorkspaceRoot } from '../utils/paths';
import { resolvePublicIp } from '../utils/ssh-target';
import { logger } from '../utils/logger';

export interface EmailAllowlistContext {
  project: string;
  environment: string;
  /** Cloud provider (vultr, hetzner, …) — used for deployment dir / IP resolution. */
  cloudProvider: string;
  workingDir?: string;
  email?: EmailConfig | null;
  /** When true, log intended actions without calling Mailgun. */
  dryRun?: boolean;
}

export interface SyncAllowlistResult {
  skipped: boolean;
  reason?: string;
  added?: string;
  removed?: string[];
  description?: string;
  currentIp?: string;
}

export interface RemoveAllowlistResult {
  skipped: boolean;
  reason?: string;
  removed?: string[];
  description?: string;
}

async function loadEmailConfig(
  environment: string,
  override?: EmailConfig | null
): Promise<EmailConfig | null> {
  if (override !== undefined) {
    return override;
  }
  const { config } = await findInfrastructureConfig({
    projectRoot: getInfrastructureWorkspaceRoot(),
    environment,
  });
  return extractEmailConfigFromConfig(config);
}

function createClient(email: EmailConfig): MailgunClient {
  const region = (email.options?.region ?? 'us') as MailgunRegion;
  const apiKey = getMailgunApiKey();
  return new MailgunClient(apiKey ? { apiKey, region } : { region });
}

function entriesMatchingDescription(
  entries: MailgunAllowlistEntry[],
  description: string
): MailgunAllowlistEntry[] {
  return entries.filter((e) => e.description === description);
}

/**
 * Ensure the current instance IP is on the Mailgun allowlist; remove older
 * entries that share our ownership description tag.
 */
export async function syncMailgunIpAllowlist(
  ctx: EmailAllowlistContext
): Promise<SyncAllowlistResult> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  loadMailgunEnv(workspaceRoot, ctx.environment);

  const email = await loadEmailConfig(ctx.environment, ctx.email);
  if (!isMailgunAllowlistEnabled(email)) {
    return { skipped: true, reason: 'email.manage_ip_allowlist is not enabled' };
  }

  const description = resolveAllowlistDescription(email!.options, ctx.project, ctx.environment);
  const workingDir = ctx.workingDir;
  if (!workingDir) {
    throw new Error('workingDir is required to sync Mailgun IP allowlist');
  }

  const currentIp = await resolvePublicIp(workingDir);

  if (ctx.dryRun) {
    console.log(
      chalk.yellow(
        `⚠️  DRY RUN — would sync Mailgun allowlist: add ${currentIp} (description=${description}), prune other tagged entries`
      )
    );
    return { skipped: false, currentIp, description, added: currentIp, removed: [] };
  }

  if (!getMailgunApiKey()) {
    throw new Error(
      'MAILGUN_API_KEY (or mailgun_api_key) is required when manage_ip_allowlist is enabled. Set it in .env.mailgun.'
    );
  }

  const client = createClient(email!);
  const existing = await client.listAllowlist();
  const alreadyPresent = existing.some((e) => e.ip_address === currentIp);

  if (!alreadyPresent) {
    await client.addAllowlistEntry(currentIp, description);
    console.log(
      chalk.green(`✅ Mailgun allowlist: added ${currentIp} (${description})`)
    );
  } else {
    console.log(chalk.blue(`ℹ️  Mailgun allowlist: ${currentIp} already present`));
  }

  const taggedOthers = entriesMatchingDescription(existing, description).filter(
    (e) => e.ip_address !== currentIp
  );
  const removed: string[] = [];
  for (const entry of taggedOthers) {
    await client.deleteAllowlistEntry(entry.ip_address);
    removed.push(entry.ip_address);
    console.log(
      chalk.green(`✅ Mailgun allowlist: removed old IP ${entry.ip_address} (${description})`)
    );
  }

  logger.info('Mailgun allowlist sync complete', {
    currentIp,
    description,
    added: alreadyPresent ? undefined : currentIp,
    removed,
  });

  return {
    skipped: false,
    currentIp,
    description,
    removed,
    ...(alreadyPresent ? {} : { added: currentIp }),
  };
}

/**
 * Remove this project/env's tagged allowlist entry (typically on destroy).
 */
export async function removeMailgunIpAllowlist(
  ctx: EmailAllowlistContext & { ipAddress?: string | null }
): Promise<RemoveAllowlistResult> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  loadMailgunEnv(workspaceRoot, ctx.environment);

  const email = await loadEmailConfig(ctx.environment, ctx.email);
  if (!shouldRemoveAllowlistOnDestroy(email)) {
    const reason = !isMailgunAllowlistEnabled(email)
      ? 'email.manage_ip_allowlist is not enabled'
      : 'remove_on_destroy is false';
    return { skipped: true, reason };
  }

  const description = resolveAllowlistDescription(email!.options, ctx.project, ctx.environment);

  let ip = ctx.ipAddress ?? null;
  if (!ip && ctx.workingDir) {
    try {
      ip = await resolvePublicIp(ctx.workingDir);
    } catch {
      ip = null;
    }
  }

  if (ctx.dryRun) {
    console.log(
      chalk.yellow(
        `⚠️  DRY RUN — would remove Mailgun allowlist entries tagged ${description}${ip ? ` (ip=${ip})` : ''}`
      )
    );
    return { skipped: false, description, removed: ip ? [ip] : [] };
  }

  if (!getMailgunApiKey()) {
    throw new Error(
      'MAILGUN_API_KEY (or mailgun_api_key) is required when manage_ip_allowlist is enabled. Set it in .env.mailgun.'
    );
  }

  const client = createClient(email!);
  const existing = await client.listAllowlist();
  const toRemove = entriesMatchingDescription(existing, description).filter((e) =>
    ip ? e.ip_address === ip : true
  );

  // If we have an IP but no matching description, still remove that exact IP only when
  // it was tagged by us (already filtered). Avoid deleting foreign entries.
  const removed: string[] = [];
  for (const entry of toRemove) {
    await client.deleteAllowlistEntry(entry.ip_address);
    removed.push(entry.ip_address);
    console.log(
      chalk.green(`✅ Mailgun allowlist: removed ${entry.ip_address} (${description})`)
    );
  }

  if (removed.length === 0) {
    console.log(
      chalk.blue(
        `ℹ️  Mailgun allowlist: no tagged entries to remove (${description}${ip ? `, ip=${ip}` : ''})`
      )
    );
  }

  return { skipped: false, description, removed };
}

export async function listMailgunAllowlist(
  environment?: string,
  region: MailgunRegion = 'us'
): Promise<MailgunAllowlistEntry[]> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  loadMailgunEnv(workspaceRoot, environment);
  if (!getMailgunApiKey()) {
    throw new Error(
      'MAILGUN_API_KEY (or mailgun_api_key) is required. Set it in .env.mailgun.'
    );
  }
  const client = new MailgunClient({ region });
  return client.listAllowlist();
}

export async function removeMailgunAllowlistAddress(
  address: string,
  options: {
    environment?: string;
    region?: MailgunRegion;
    expectedDescription?: string;
    force?: boolean;
  } = {}
): Promise<{ removed: boolean; warned?: string }> {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  loadMailgunEnv(workspaceRoot, options.environment);
  if (!getMailgunApiKey()) {
    throw new Error(
      'MAILGUN_API_KEY (or mailgun_api_key) is required. Set it in .env.mailgun.'
    );
  }
  const client = new MailgunClient({ region: options.region ?? 'us' });
  const existing = await client.listAllowlist();
  const entry = existing.find((e) => e.ip_address === address);
  if (!entry) {
    return { removed: false, warned: `No allowlist entry found for ${address}` };
  }
  if (
    options.expectedDescription &&
    entry.description !== options.expectedDescription &&
    !options.force
  ) {
    return {
      removed: false,
      warned: `Entry ${address} has description "${entry.description}" (expected "${options.expectedDescription}"). Re-run with --force to delete anyway.`,
    };
  }
  await client.deleteAllowlistEntry(address);
  return { removed: true };
}
