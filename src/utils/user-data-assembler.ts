import fs from 'fs-extra';
import path from 'path';
import { z } from 'zod';
import type { CatalogModule } from './user-data-modules';
import {
  expandPreset,
  loadCatalog,
  PRESETS,
} from './user-data-modules';
import { findInfrastructureConfig, getPreferredConfigFileName } from './config-loader';

export const UserDataSpecSchema = z.object({
  preset: z.string().optional(),
  modules: z.array(z.string()).min(1),
  options: z
    .object({
      node: z
        .object({
          version: z.union([z.string(), z.number()]).optional(),
        })
        .optional(),
      ufw: z
        .object({
          ports: z.array(z.number().int().positive()).optional(),
        })
        .optional(),
      'github-clone': z
        .object({
          url: z.string().min(1).optional(),
          path: z.string().min(1).optional(),
          branch: z.string().min(1).optional(),
        })
        .optional(),
      swap: z
        .object({
          size_gb: z.number().int().positive().optional(),
        })
        .optional(),
      'ssh-keys': z
        .object({
          allow_password: z.boolean().optional(),
        })
        .optional(),
    })
    .passthrough()
    .optional()
    .default({}),
});

export type UserDataSpec = z.infer<typeof UserDataSpecSchema>;

export const MODULE_BEGIN = (id: string) => `# >>> BOUNDARY-MODULE:${id} BEGIN`;
export const MODULE_END = (id: string) => `# <<< BOUNDARY-MODULE:${id} END`;
export const CUSTOM_BEGIN = '# >>> BOUNDARY-CUSTOM BEGIN';
export const CUSTOM_END = '# <<< BOUNDARY-CUSTOM END';

const DEFAULT_NODE_VERSION = '24';
const DEFAULT_UFW_PORTS = [22, 80, 443];
const DEFAULT_GITHUB_CLONE_PATH = 'app';
const DEFAULT_SWAP_SIZE_GB = 2;
const DEFAULT_CUSTOM_PLACEHOLDER = '# Add project-specific bootstrap below this line.';

export interface ComputeSizing {
  ram_gb?: number;
  disk_gb?: number;
}

export interface SwapValidationResult {
  errors: string[];
  warnings: string[];
}

/** Resolved swap size used for baking and validation (default 2 GiB). */
export function resolveSwapSizeGb(options: UserDataSpec['options']): number {
  return options?.swap?.size_gb ?? DEFAULT_SWAP_SIZE_GB;
}

/** Read compute.ram_gb / disk_gb from a loaded infra config object. */
export function extractComputeSizing(config: unknown): ComputeSizing {
  const root = config as Record<string, unknown> | null | undefined;
  const infra = (root?.['infrastructure'] ?? root) as Record<string, unknown> | undefined;
  const compute = infra?.['compute'] as Record<string, unknown> | undefined;
  const ram = compute?.['ram_gb'];
  const disk = compute?.['disk_gb'];
  return {
    ...(typeof ram === 'number' && Number.isFinite(ram) ? { ram_gb: ram } : {}),
    ...(typeof disk === 'number' && Number.isFinite(disk) ? { disk_gb: disk } : {}),
  };
}

/**
 * Validate options.swap.size_gb against declared VPS RAM/disk when the swap module is enabled.
 * Errors fail generate/diff; warnings are informational.
 */
export function validateSwapAgainstCompute(
  spec: UserDataSpec,
  compute?: ComputeSizing
): SwapValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!spec.modules.includes('swap')) {
    return { errors, warnings };
  }

  const sizeGb = resolveSwapSizeGb(spec.options);
  const ramGb = compute?.ram_gb;
  const diskGb = compute?.disk_gb;

  if (ramGb === undefined && diskGb === undefined) {
    warnings.push(
      'swap module enabled but compute.ram_gb / compute.disk_gb are missing — skipping size compatibility checks'
    );
    return { errors, warnings };
  }

  if (diskGb !== undefined) {
    if (sizeGb >= diskGb) {
      errors.push(
        `swap size_gb=${sizeGb} must be less than compute.disk_gb=${diskGb} (swapfile lives on the root disk)`
      );
    } else if (diskGb >= 3 && sizeGb > diskGb - 2) {
      warnings.push(
        `swap size_gb=${sizeGb} leaves less than 2 GiB free on compute.disk_gb=${diskGb} for OS/packages`
      );
    }
  } else {
    warnings.push('swap module enabled but compute.disk_gb is missing — cannot check disk headroom');
  }

  if (ramGb !== undefined) {
    if (sizeGb > 2 * ramGb) {
      errors.push(
        `swap size_gb=${sizeGb} exceeds 2× compute.ram_gb=${ramGb} (incompatible with declared RAM)`
      );
    } else if (sizeGb > ramGb) {
      warnings.push(
        `swap size_gb=${sizeGb} is larger than compute.ram_gb=${ramGb} (unusual except on tiny VMs; allowed up to 2×)`
      );
    }
  } else {
    warnings.push('swap module enabled but compute.ram_gb is missing — cannot check RAM compatibility');
  }

  return { errors, warnings };
}

type GithubCloneOptions = NonNullable<NonNullable<UserDataSpec['options']>['github-clone']>;

function getGithubCloneOptions(options: UserDataSpec['options'] | undefined): GithubCloneOptions | undefined {
  return options?.['github-clone'];
}

/** Resolve relative app dir under /home/${sudo_username}/ (baked path or env placeholder). */
export function resolveGithubCloneAppDir(options: UserDataSpec['options']): string {
  const gh = getGithubCloneOptions(options);
  return gh?.path?.trim() || DEFAULT_GITHUB_CLONE_PATH;
}

/**
 * If options.github-clone is set, ensure the github-clone module is in the list.
 * Dependencies (git, sudo-user) are pulled in by resolveModuleOrder.
 */
export function ensureGithubCloneModule(spec: UserDataSpec): UserDataSpec {
  const gh = getGithubCloneOptions(spec.options);
  if (!gh) {
    return spec;
  }
  if (spec.modules.includes('github-clone')) {
    return spec;
  }
  return {
    ...spec,
    modules: [...spec.modules, 'github-clone'],
  };
}

export interface AssembleOptions {
  spec: UserDataSpec;
  catalog?: Map<string, CatalogModule>;
  /** Existing user_data.tftpl content for CUSTOM preserve */
  existingContent?: string | null;
  /** Path of existingContent, for error messages */
  existingPath?: string;
  /**
   * Keep the BOUNDARY-CUSTOM region of existingContent (default true). When existingContent is
   * non-empty and the region can't be found, assembleUserData throws CustomRegionNotFoundError.
   */
  preserveCustom?: boolean;
}

export interface AssembleResult {
  script: string;
  orderedModules: string[];
  requiredVars: string[];
}

/**
 * Topologically sort modules by `requires`. Throws on missing ids, cycles, or conflicts.
 */
export function resolveModuleOrder(
  requested: string[],
  catalog: Map<string, CatalogModule>
): string[] {
  const needed = new Set<string>();

  function addWithDeps(id: string, stack: string[]): void {
    if (needed.has(id)) return;
    if (stack.includes(id)) {
      throw new Error(`Circular module dependency: ${[...stack, id].join(' -> ')}`);
    }
    const mod = catalog.get(id);
    if (!mod) {
      throw new Error(`Unknown module "${id}". Available: ${[...catalog.keys()].sort().join(', ')}`);
    }
    for (const dep of mod.meta.requires) {
      addWithDeps(dep, [...stack, id]);
    }
    needed.add(id);
  }

  for (const id of requested) {
    addWithDeps(id, []);
  }

  // Conflict check among selected modules
  const selected = [...needed];
  for (const id of selected) {
    const conflicts = catalog.get(id)!.meta.conflicts;
    for (const other of conflicts) {
      if (needed.has(other)) {
        throw new Error(`Module conflict: "${id}" conflicts with "${other}"`);
      }
    }
  }

  // Kahn topological sort respecting requires edges
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of selected) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of selected) {
    for (const dep of catalog.get(id)!.meta.requires) {
      if (!needed.has(dep)) continue;
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  const queue = selected
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort((a, b) => {
      // Prefer request order, then alpha
      const ai = requested.indexOf(a);
      const bi = requested.indexOf(b);
      if (ai !== -1 && bi !== -1) return ai - bi;
      if (ai !== -1) return -1;
      if (bi !== -1) return 1;
      return a.localeCompare(b);
    });

  const ordered: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(id);
    for (const child of dependents.get(id) ?? []) {
      const next = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        queue.push(child);
        queue.sort((a, b) => {
          const ai = requested.indexOf(a);
          const bi = requested.indexOf(b);
          if (ai !== -1 && bi !== -1) return ai - bi;
          if (ai !== -1) return -1;
          if (bi !== -1) return 1;
          return a.localeCompare(b);
        });
      }
    }
  }

  if (ordered.length !== selected.length) {
    throw new Error('Circular module dependency detected during topological sort');
  }

  return ordered;
}

export type CustomRegionLookup =
  | { found: true; body: string }
  | { found: false; reason: string };

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  for (let i = content.indexOf(needle); i !== -1; i = content.indexOf(needle, i + needle.length)) {
    count++;
  }
  return count;
}

/**
 * Find the BOUNDARY-CUSTOM region in an existing user_data.tftpl. Returns the reason when the
 * markers are missing, unbalanced, out of order or repeated, so callers can refuse rather than
 * replace the region.
 */
export function findCustomRegion(content: string): CustomRegionLookup {
  const begins = countOccurrences(content, CUSTOM_BEGIN);
  const ends = countOccurrences(content, CUSTOM_END);
  if (begins === 0 && ends === 0) {
    return { found: false, reason: `no "${CUSTOM_BEGIN}" or "${CUSTOM_END}" marker` };
  }
  if (begins === 0) {
    return { found: false, reason: `"${CUSTOM_END}" without "${CUSTOM_BEGIN}"` };
  }
  if (ends === 0) {
    return { found: false, reason: `"${CUSTOM_BEGIN}" without "${CUSTOM_END}"` };
  }
  if (begins > 1 || ends > 1) {
    return {
      found: false,
      reason: `${begins} "${CUSTOM_BEGIN}" and ${ends} "${CUSTOM_END}" markers; expected one of each`,
    };
  }
  const beginIdx = content.indexOf(CUSTOM_BEGIN);
  const endIdx = content.indexOf(CUSTOM_END);
  if (endIdx < beginIdx) {
    return { found: false, reason: `"${CUSTOM_END}" comes before "${CUSTOM_BEGIN}"` };
  }
  const start = beginIdx + CUSTOM_BEGIN.length;
  return {
    found: true,
    body: content.slice(start, endIdx).replace(/^\n/, '').replace(/\n$/, ''),
  };
}

/** The BOUNDARY-CUSTOM body, or '' when the region can't be found. */
export function extractCustomRegion(content: string | null | undefined): string {
  if (!content) return '';
  const lookup = findCustomRegion(content);
  return lookup.found ? lookup.body : '';
}

export class CustomRegionNotFoundError extends Error {
  constructor(
    readonly reason: string,
    readonly filePath?: string
  ) {
    const where = filePath ?? 'the existing user_data.tftpl';
    super(
      `Can't find the BOUNDARY-CUSTOM region in ${where}: ${reason}. ` +
        'Nothing was written. Put your bootstrap between one ' +
        `"${CUSTOM_BEGIN}" line and one "${CUSTOM_END}" line, ` +
        'or pass --no-preserve-custom to replace the region with the stub.'
    );
    this.name = 'CustomRegionNotFoundError';
  }
}

/** Strip CUSTOM region for diffing generated modules only. */
export function stripCustomRegion(content: string): string {
  const beginIdx = content.indexOf(CUSTOM_BEGIN);
  const endIdx = content.indexOf(CUSTOM_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    return content;
  }
  return (
    content.slice(0, beginIdx).replace(/\n+$/, '') +
    '\n' +
    content.slice(endIdx + CUSTOM_END.length).replace(/^\n+/, '')
  );
}

function githubBranchSetup(gh: GithubCloneOptions | undefined): string {
  const branch = gh?.branch?.trim();
  if (branch) {
    // Escape double quotes in branch name for safe shell assignment
    const escaped = branch.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return [
      `REPO_BRANCH="${escaped}"`,
      `BRANCH_ARGS="--branch ${escaped} --single-branch"`,
    ].join('\n');
  }
  // Optional branch from .env.user_data when not baked in options
  return [
    'REPO_BRANCH=""',
    'BRANCH_ARGS=""',
    'if [ -n "${github_repo_branch}" ]; then',
    '  REPO_BRANCH="${github_repo_branch}"',
    '  BRANCH_ARGS="--branch ${github_repo_branch} --single-branch"',
    'fi',
  ].join('\n');
}

function applyFragmentOptions(moduleId: string, fragment: string, options: UserDataSpec['options']): string {
  let out = fragment;

  if (moduleId === 'node') {
    const version = String(options?.node?.version ?? DEFAULT_NODE_VERSION);
    out = out.replaceAll('__BOUNDARY_NODE_VERSION__', version);
  }

  if (moduleId === 'ufw') {
    const ports = options?.ufw?.ports ?? DEFAULT_UFW_PORTS;
    const lines = ports.map((p) => `ufw allow ${p}`).join('\n');
    out = out.replace('__BOUNDARY_UFW_PORTS__', lines);
  }

  if (moduleId === 'github-clone') {
    const gh = getGithubCloneOptions(options);
    const url = gh?.url?.trim();
    const urlReplacement = url || '${github_repo_url}';
    const appDir = resolveGithubCloneAppDir(options);
    out = out.replaceAll('__BOUNDARY_GITHUB_REPO_URL__', urlReplacement);
    out = out.replaceAll('__BOUNDARY_APP_DIR__', appDir);
    out = out.replace('__BOUNDARY_GITHUB_BRANCH_SETUP__', githubBranchSetup(gh));
  }

  if (moduleId === 'swap') {
    const sizeGb = resolveSwapSizeGb(options);
    out = out.replaceAll('__BOUNDARY_SWAP_SIZE__', `${sizeGb}G`);
    out = out.replaceAll('__BOUNDARY_SWAP_SIZE_MB__', String(sizeGb * 1024));
  }

  if (moduleId === 'ssh-keys') {
    const allowPassword = options?.['ssh-keys']?.allow_password === true;
    out = out.replaceAll('__BOUNDARY_SSH_PASSWORD_AUTH__', allowPassword ? 'yes' : 'no');
  }

  return out;
}

export function collectRequiredVars(
  orderedModules: string[],
  catalog: Map<string, CatalogModule>,
  options?: UserDataSpec['options']
): string[] {
  const vars = new Set<string>();
  for (const id of orderedModules) {
    for (const v of catalog.get(id)!.meta.vars) {
      vars.add(v);
    }
  }

  if (orderedModules.includes('github-clone')) {
    const gh = getGithubCloneOptions(options);
    if (!gh?.url?.trim()) {
      vars.add('github_repo_url');
    }
  }

  return [...vars].sort();
}

function isEmptyCustomBody(customBody: string): boolean {
  const trimmed = customBody.trim();
  return !trimmed || trimmed === DEFAULT_CUSTOM_PLACEHOLDER;
}

export function buildGithubCloneCustomStub(options: UserDataSpec['options']): string {
  const appDir = resolveGithubCloneAppDir(options);
  return [
    '# App bootstrap (preserved across generate). Clone is done by github-clone module.',
    `APP_DIR="/home/\${sudo_username}/${appDir}"`,
    'cd "$APP_DIR" || { echo "ERROR: $APP_DIR missing"; exit 1; }',
    '',
    '# --- Add your app startup command below ---',
    '# Examples:',
    '#   sudo -u ${sudo_username} docker compose up -d',
    "#   sudo -u ${sudo_username} bash -lc 'npm ci && npm start'",
    '# -----------------------------------------',
  ].join('\n');
}

export async function assembleUserData(options: AssembleOptions): Promise<AssembleResult> {
  const catalog = options.catalog ?? (await loadCatalog());
  const preserveCustom = options.preserveCustom !== false;
  const spec = ensureGithubCloneModule(options.spec);
  const orderedModules = resolveModuleOrder(spec.modules, catalog);
  const opts = spec.options ?? {};

  const headerLines = [
    '#!/bin/bash',
    '#',
    '# Generated by: boundary-cli user-data generate',
    `# Modules: ${orderedModules.join(', ')}`,
    '# Do not edit inside BOUNDARY-MODULE regions; put custom code in BOUNDARY-CUSTOM.',
    '#',
    '',
  ];

  const parts: string[] = [headerLines.join('\n')];

  for (const id of orderedModules) {
    const mod = catalog.get(id)!;
    const fragment = applyFragmentOptions(id, mod.fragment.trimEnd(), opts);
    parts.push(MODULE_BEGIN(id));
    parts.push(fragment);
    parts.push(MODULE_END(id));
    parts.push('');
  }

  let customBody = '';
  // An empty file has no region to lose.
  if (preserveCustom && options.existingContent?.trim()) {
    const lookup = findCustomRegion(options.existingContent);
    if (!lookup.found) {
      throw new CustomRegionNotFoundError(lookup.reason, options.existingPath);
    }
    customBody = lookup.body;
  }

  parts.push(CUSTOM_BEGIN);
  if (!isEmptyCustomBody(customBody)) {
    parts.push(customBody.replace(/\n$/, ''));
  } else if (orderedModules.includes('github-clone')) {
    parts.push(buildGithubCloneCustomStub(opts));
  } else {
    parts.push(DEFAULT_CUSTOM_PLACEHOLDER);
  }
  parts.push(CUSTOM_END);
  parts.push('');

  return {
    script: parts.join('\n'),
    orderedModules,
    requiredVars: collectRequiredVars(orderedModules, catalog, opts),
  };
}

export function parseUserDataSpec(raw: unknown): UserDataSpec {
  return UserDataSpecSchema.parse(raw);
}

/** Read `infrastructure.initialization.user_data` from a loaded infra config object. */
export function extractUserDataSpecFromConfig(config: unknown): UserDataSpec | null {
  const root = config as Record<string, unknown> | null | undefined;
  const infra = (root?.['infrastructure'] ?? root) as Record<string, unknown> | undefined;
  const initialization = infra?.['initialization'] as Record<string, unknown> | undefined;
  const block = initialization?.['user_data'];
  if (block === undefined || block === null) {
    return null;
  }
  return parseUserDataSpec(block);
}

export async function loadUserDataSpec(specPath: string): Promise<UserDataSpec> {
  if (!(await fs.pathExists(specPath))) {
    throw new Error(`user-data spec not found: ${specPath}`);
  }
  const raw = await fs.readJson(specPath);
  return parseUserDataSpec(raw);
}

export type UserDataSpecSource = 'infra' | 'legacy-file';

export interface ResolvedUserDataSpec {
  spec: UserDataSpec;
  source: UserDataSpecSource;
  /** Path of infra config or legacy user-data.spec.json */
  path: string;
}

async function hasInfraConfigFile(workspaceRoot: string): Promise<boolean> {
  for (const name of ['infra.json', 'infrastructure-config.json']) {
    if (await fs.pathExists(path.join(workspaceRoot, name))) {
      return true;
    }
  }
  return false;
}

/**
 * Prefer `infrastructure.initialization.user_data` in infra.json / infrastructure-config.json.
 * Fall back to workspace `user-data.spec.json` for soft migration.
 *
 * `{{vars.*}}`, `{{environment}}` and `{{project}}` in the options stay as written, so the
 * generated user_data.tftpl is shared by every environment and resolved per environment at deploy.
 */
export async function resolveUserDataSpec(
  workspaceRoot: string,
  options?: { specPath?: string; environment?: string }
): Promise<ResolvedUserDataSpec> {
  if (options?.specPath) {
    const spec = await loadUserDataSpec(options.specPath);
    return { spec, source: 'legacy-file', path: options.specPath };
  }

  if (await hasInfraConfigFile(workspaceRoot)) {
    const { filePath, config } = await findInfrastructureConfig({
      projectRoot: workspaceRoot,
      ...(options?.environment ? { environment: options.environment } : {}),
      keepPlaceholders: true,
    });
    const fromInfra = extractUserDataSpecFromConfig(config);
    if (fromInfra) {
      return { spec: fromInfra, source: 'infra', path: filePath };
    }
  }

  const legacyPath = getSpecPath(workspaceRoot);
  if (await fs.pathExists(legacyPath)) {
    const spec = await loadUserDataSpec(legacyPath);
    return { spec, source: 'legacy-file', path: legacyPath };
  }

  throw new Error(
    `No user-data module spec found. Add infrastructure.initialization.user_data to infra.json ` +
      `(or infrastructure-config.json), or run: boundary-cli user-data init --preset node-host`
  );
}

/**
 * Write (or create) infra config with `infrastructure.initialization.user_data`.
 * Preserves existing infra fields. Refuses to overwrite an existing user_data block unless force.
 */
export async function writeUserDataSpecToInfraConfig(
  workspaceRoot: string,
  spec: UserDataSpec,
  options?: { force?: boolean }
): Promise<{ filePath: string; created: boolean }> {
  let filePath: string;
  let config: Record<string, unknown>;
  let created = false;

  if (await hasInfraConfigFile(workspaceRoot)) {
    // Written back to disk: keep {{vars.*}} etc. as written, and let a bad placeholder throw
    // rather than fall through to creating a fresh config over the user's file.
    const found = await findInfrastructureConfig({
      projectRoot: workspaceRoot,
      keepPlaceholders: true,
    });
    filePath = found.filePath;
    config = found.config as Record<string, unknown>;
  } else {
    filePath = path.join(workspaceRoot, getPreferredConfigFileName());
    config = { infrastructure: {} };
    created = true;
  }

  if (!config['infrastructure'] || typeof config['infrastructure'] !== 'object') {
    config['infrastructure'] = {};
  }
  const infra = config['infrastructure'] as Record<string, unknown>;
  if (!infra['initialization'] || typeof infra['initialization'] !== 'object') {
    infra['initialization'] = {};
  }
  const initialization = infra['initialization'] as Record<string, unknown>;

  if (initialization['user_data'] !== undefined && !options?.force) {
    throw new Error(
      `infrastructure.initialization.user_data already exists in ${filePath}. Use --force to overwrite.`
    );
  }

  if (initialization['startup_script'] === undefined) {
    initialization['startup_script'] = 'user_data';
  }

  // Persist a clean JSON object (drop zod defaults noise by re-serializing)
  const toWrite: Record<string, unknown> = {
    modules: spec.modules,
  };
  if (spec.preset) {
    toWrite['preset'] = spec.preset;
  }
  if (spec.options && Object.keys(spec.options).length > 0) {
    toWrite['options'] = spec.options;
  }
  initialization['user_data'] = toWrite;

  await fs.writeJson(filePath, config, { spaces: 2 });
  return { filePath, created };
}

export function buildSpecFromInit(input: {
  preset?: string;
  modules?: string[];
  options?: UserDataSpec['options'];
  hintModules?: string[];
}): UserDataSpec {
  let modules: string[] = [];
  let preset = input.preset;

  if (input.modules && input.modules.length > 0) {
    modules = [...input.modules];
  } else if (preset) {
    modules = expandPreset(preset);
  } else {
    preset = 'docker-host';
    modules = expandPreset(preset);
  }

  for (const hint of input.hintModules ?? []) {
    if (!modules.includes(hint)) {
      modules.push(hint);
    }
  }

  // Ensure deps will resolve; leave order to assembler
  const options = input.options ?? {};
  if (preset === 'node-host' && !options.node) {
    options.node = { version: DEFAULT_NODE_VERSION };
  }
  if (!options.ufw && modules.includes('ufw')) {
    options.ufw = { ports: [...DEFAULT_UFW_PORTS] };
  }

  return ensureGithubCloneModule(
    parseUserDataSpec({
      ...(preset ? { preset } : {}),
      modules,
      options,
    })
  );
}

export interface InfraHints {
  modules: string[];
  ufwPorts?: number[];
}

/**
 * Derive optional module hints from infrastructure config (never invents fish/node/docker).
 */
export function hintsFromInfrastructureConfig(config: any): InfraHints {
  const infra = config?.infrastructure ?? config ?? {};
  const modules: string[] = [];
  const ufwPorts = new Set<number>([22]);

  const volumeEnabled = infra?.storage?.external_volume?.enabled === true;
  if (volumeEnabled) {
    modules.push('external-volume');
  }

  const domains = infra?.networking?.domains;
  if (Array.isArray(domains) && domains.length > 0) {
    ufwPorts.add(80);
    ufwPorts.add(443);
  }

  return {
    modules,
    ufwPorts: [...ufwPorts].sort((a, b) => a - b),
  };
}

export function diffGeneratedScripts(existing: string, generated: string): string {
  const a = stripCustomRegion(existing).split('\n');
  const b = stripCustomRegion(generated).split('\n');
  const lines: string[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left !== undefined && right === undefined) {
      lines.push(`- ${left}`);
    } else if (left === undefined && right !== undefined) {
      lines.push(`+ ${right}`);
    } else {
      lines.push(`- ${left}`);
      lines.push(`+ ${right}`);
    }
  }
  return lines.join('\n');
}

export function getSpecPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, 'user-data.spec.json');
}

export function getUserDataTftplPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, 'user_data.tftpl');
}

export { PRESETS, expandPreset };
