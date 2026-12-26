import { z } from 'zod';

export const EmailProviderSchema = z.literal('mailgun');

export const MailgunEmailOptionsSchema = z
  .object({
    manage_ip_allowlist: z.boolean().default(false),
    remove_on_destroy: z.boolean().default(true),
    region: z.enum(['us', 'eu']).default('us'),
    /** Allowlist entry description / ownership tag. Supports {{project}} and {{environment}}. */
    description: z.string().min(1).optional(),
  })
  .strict();

export const EmailConfigSchema = z
  .object({
    provider: EmailProviderSchema,
    options: MailgunEmailOptionsSchema.optional(),
  })
  .strict();

export type EmailConfig = z.infer<typeof EmailConfigSchema>;
export type MailgunEmailOptions = z.infer<typeof MailgunEmailOptionsSchema>;

export class EmailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailConfigError';
  }
}

export function parseEmailConfig(raw: unknown): EmailConfig {
  return EmailConfigSchema.parse(raw);
}

/** Read `infrastructure.email` from a loaded infra config object (root or unwrapped). */
export function extractEmailConfigFromConfig(config: unknown): EmailConfig | null {
  if (!config || typeof config !== 'object') {
    return null;
  }
  const root = config as Record<string, unknown>;
  const infra =
    (root['infrastructure'] as Record<string, unknown> | undefined) ??
    (root['email'] !== undefined ? root : undefined);
  const email = infra?.['email'];
  if (email === undefined || email === null) {
    return null;
  }
  try {
    return parseEmailConfig(email);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EmailConfigError(`Invalid infrastructure.email: ${detail}`);
  }
}

export function resolveAllowlistDescription(
  options: MailgunEmailOptions | undefined,
  project: string,
  environment: string
): string {
  const template = options?.description ?? 'boundary:{{project}}:{{environment}}';
  return template
    .replaceAll('{{project}}', project)
    .replaceAll('{{environment}}', environment)
    .replaceAll('<project>', project)
    .replaceAll('<env>', environment)
    .replaceAll('<environment>', environment);
}

/** True when email.provider is mailgun and manage_ip_allowlist is enabled. */
export function isMailgunAllowlistEnabled(email: EmailConfig | null | undefined): boolean {
  if (!email || email.provider !== 'mailgun') {
    return false;
  }
  return email.options?.manage_ip_allowlist === true;
}

export function shouldRemoveAllowlistOnDestroy(email: EmailConfig | null | undefined): boolean {
  if (!isMailgunAllowlistEnabled(email)) {
    return false;
  }
  return email?.options?.remove_on_destroy !== false;
}
