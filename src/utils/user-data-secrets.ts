import { SECRET_NAME } from './migration-log';

/**
 * Secrets that ended up in rendered user_data, which the provider stores and shows in its panel
 * and API, the instance metadata endpoint serves to any process on the server, and Terraform
 * keeps in terraform.tfstate. Findings name the variable or kind of secret, never the value.
 */
export interface UserDataSecretFinding {
  /** "the value of sudo_password", "a GitHub token", ... */
  what: string;
  advice: string;
}

const TOKEN_PATTERNS: Array<{ what: string; re: RegExp }> = [
  { what: 'a GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { what: 'a private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { what: 'an AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { what: 'a Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
];

const ADVICE: Record<string, string> = {
  sudo_password:
    'user_data.tftpl sets the password from the plain value; run boundary-cli user-data generate so the sudo-user module sends a SHA-512 hash (sudo_password_hash) instead.',
  github_access_token:
    'github-clone needs it at boot. Use a fine-grained token limited to this one repository with read-only Contents access, so a leak exposes only that repository.',
};

const GENERIC_ADVICE = 'Deliver it with initialization.files instead, which go over SSH.';

/** A value counts only when it's long enough not to match by chance. */
const MIN_VALUE_LENGTH = 8;

function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) && !/public/i.test(name);
}

export function findSecretsInUserData(
  script: string,
  envVars: Record<string, string>
): UserDataSecretFinding[] {
  const findings: UserDataSecretFinding[] = [];
  const reportedNames = new Set<string>();
  const reportedValues: string[] = [];

  for (const [name, value] of Object.entries(envVars)) {
    const key = name.toLowerCase();
    if (!value || value.length < MIN_VALUE_LENGTH || !isSecretName(name) || reportedNames.has(key)) {
      continue;
    }
    if (script.includes(value)) {
      reportedNames.add(key);
      reportedValues.push(value);
      findings.push({ what: `the value of ${key}`, advice: ADVICE[key] ?? GENERIC_ADVICE });
    }
  }

  for (const { what, re } of TOKEN_PATTERNS) {
    const match = re.exec(script);
    if (match && !reportedValues.some((v) => v.includes(match[0]))) {
      findings.push({ what, advice: GENERIC_ADVICE });
    }
  }
  return findings;
}

export function formatUserDataSecretWarning(finding: UserDataSecretFinding): string {
  return (
    `user_data contains ${finding.what}, which the provider stores and shows in its panel and API, ` +
    'the metadata endpoint (169.254.169.254) serves to any process on the server, and ' +
    `terraform.tfstate keeps. ${finding.advice}`
  );
}
