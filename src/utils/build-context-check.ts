import fs from 'fs-extra';
import path from 'path';
import type { DockerIgnore } from './dockerignore';

/** Directories boundary keeps state and secrets in (db, tfvars, tfstate, plans). */
const SECRET_DIR_NAMES = new Set(['.boundary', '.terraform']);

/** Directories that are never secret and are expensive to walk. */
const SKIP_DIR_NAMES = new Set(['.git']);

/**
 * File names boundary reads secrets from or writes state to: provider and
 * user-data env files, Terraform vars/state/plans, and PEM keys.
 * Example/template env files are allowed.
 */
export function isSecretFileName(name: string): boolean {
  if (/^\.env(\..+)?$/.test(name)) {
    return !/\.(example|sample|template|dist)$/.test(name);
  }
  return (
    /\.tfvars(\.json)?$/.test(name) ||
    /\.tfstate(\.backup)?$/.test(name) ||
    name === 'tfplan' ||
    /\.tfplan$/.test(name) ||
    /\.pem$/.test(name)
  );
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

/**
 * List secret files that would be sent to `docker build` from `contextDir`
 * after applying .dockerignore. Paths are context-relative; secret
 * directories are reported once with a trailing slash.
 *
 * `extraSecretPaths` are absolute paths (e.g. initialization.files sources)
 * that count as secret wherever they appear in the context.
 */
export async function findSecretsInBuildContext(params: {
  contextDir: string;
  ignore: DockerIgnore;
  extraSecretPaths?: string[] | undefined;
  allow?: string[] | undefined;
}): Promise<string[]> {
  const { contextDir, ignore } = params;
  const extraRel = (params.extraSecretPaths ?? [])
    .map((abs) => toPosix(path.relative(contextDir, abs)))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  const allow = new Set((params.allow ?? []).map((p) => p.replace(/^\.\/+|\/+$/g, '')));
  const found: string[] = [];

  const isExtraSecret = (rel: string) =>
    extraRel.some((secret) => rel === secret || rel.startsWith(`${secret}/`));

  const prune = (rel: string) => ignore.ignores(rel) && !ignore.hasExclusions;

  async function anyIncluded(dirRel: string): Promise<boolean> {
    const entries = await fs.readdir(path.join(contextDir, dirRel), { withFileTypes: true });
    for (const entry of entries) {
      const rel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!prune(rel) && (await anyIncluded(rel))) {
          return true;
        }
      } else if (!ignore.ignores(rel)) {
        return true;
      }
    }
    return false;
  }

  async function walk(dirRel: string): Promise<void> {
    const entries = await fs.readdir(path.join(contextDir, dirRel), { withFileTypes: true });
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        if (SECRET_DIR_NAMES.has(entry.name)) {
          if (!prune(rel) && (await anyIncluded(rel))) {
            found.push(`${rel}/`);
          }
          continue;
        }
        if (!prune(rel)) {
          await walk(rel);
        }
        continue;
      }
      if (ignore.ignores(rel)) {
        continue;
      }
      if (isSecretFileName(entry.name) || isExtraSecret(rel)) {
        found.push(rel);
      }
    }
  }

  await walk('');
  return found.filter((rel) => !allow.has(rel.replace(/\/$/, ''))).sort();
}
