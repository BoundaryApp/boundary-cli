import fs from 'fs-extra';
import { existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { getProjectRootCached } from './paths';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const ModuleMetaSchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  requires: z.array(z.string()).default([]),
  provides: z.array(z.string()).default([]),
  vars: z.array(z.string()).default([]),
  conflicts: z.array(z.string()).default([]),
  optionsSchema: z.record(z.string(), z.string()).optional(),
});

export type ModuleMeta = z.infer<typeof ModuleMetaSchema>;

export interface CatalogModule {
  meta: ModuleMeta;
  fragment: string;
  dir: string;
}

export const PRESETS: Record<string, string[]> = {
  'docker-host': ['base-apt', 'git', 'sudo-user', 'ssh-keys', 'docker', 'docker-compose', 'ufw'],
  'node-host': ['base-apt', 'git', 'sudo-user', 'fish', 'ssh-keys', 'node', 'docker', 'docker-compose', 'ufw'],
};

/**
 * Resolve bundled user-data-modules catalog directory.
 */
export function getUserDataModulesDir(): string {
  const root = getProjectRootCached();
  const candidates = [
    resolve(root, 'user-data-modules'),
    resolve(root, 'dist', 'user-data-modules'),
    resolve(__dirname, '..', 'user-data-modules'),
    resolve(__dirname, '..', '..', 'user-data-modules'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `user-data-modules catalog not found (tried: ${candidates.join(', ')})`
  );
}

export async function loadCatalog(catalogDir?: string): Promise<Map<string, CatalogModule>> {
  const dir = catalogDir ?? getUserDataModulesDir();
  const entries = await fs.readdir(dir);
  const catalog = new Map<string, CatalogModule>();

  for (const name of entries) {
    const moduleDir = resolve(dir, name);
    const stat = await fs.stat(moduleDir);
    if (!stat.isDirectory()) continue;

    const metaPath = resolve(moduleDir, 'module.json');
    const fragmentPath = resolve(moduleDir, 'fragment.sh');
    if (!(await fs.pathExists(metaPath)) || !(await fs.pathExists(fragmentPath))) {
      continue;
    }

    const raw = await fs.readJson(metaPath);
    const meta = ModuleMetaSchema.parse(raw);
    if (meta.id !== name) {
      throw new Error(`Module directory "${name}" does not match module.json id "${meta.id}"`);
    }
    const fragment = await fs.readFile(fragmentPath, 'utf-8');
    catalog.set(meta.id, { meta, fragment, dir: moduleDir });
  }

  return catalog;
}

export function expandPreset(preset: string): string[] {
  const modules = PRESETS[preset];
  if (!modules) {
    throw new Error(`Unknown preset "${preset}". Available: ${Object.keys(PRESETS).join(', ')}`);
  }
  return [...modules];
}

export function listPresets(): Array<{ id: string; modules: string[] }> {
  return Object.entries(PRESETS).map(([id, modules]) => ({ id, modules: [...modules] }));
}
