import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { spawn } from 'child_process';
import inquirer from 'inquirer';
import { resolveRunnableProvider } from '../utils/provider-aliases';
import type { Provider } from '../types';
import {
  getInfrastructureWorkspaceRoot,
  getDeploymentWorkingDir,
  inferProjectName
} from '../utils/paths';
import { findInfrastructureConfig } from '../utils/config-loader';
import {
  buildImportTargets,
  sortImportTargets,
  discoverImportAddressesFromMainTf,
  type ImportTarget
} from '../utils/terraform-import-addresses';
import { buildImportMapFromApis } from '../utils/terraform-import-discovery';
import { normalizeHcloudVolumeAttachmentImportId } from '../services/hetzner-discovery';
import { normalizeCloudflareDnsRecordImportId } from '../services/cloudflare-discovery';
import { sourceDeployCredentials } from '../utils/deploy-credentials';
import { getHetznerToken } from '../utils/env';
import {
  loadRemoteIdMap,
  replaceTerraformRemoteIds,
  type RemoteIdSource
} from '../db/terraform-remote-ids';
import { logger } from '../utils/logger';
import { recordTerraformStateInLedger } from '../cost/ledger-hooks';

/** Thrown for expected CLI failures (wrong flags, missing dirs); carries process exit code. */
export class ImportStateCliError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 1
  ) {
    super(message);
    this.name = 'ImportStateCliError';
  }
}

function runTerraform(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('terraform', args, {
      cwd,
      stdio: 'inherit',
      env: process.env
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`terraform exited with code ${code}`));
      }
    });
    child.on('error', (err) => reject(err));
  });
}

/** Terraform error when the remote object does not exist (e.g. bucket not created yet). */
const TERRAFORM_IMPORT_REMOTE_MISSING = /Cannot import non-existent remote object/i;

type TerraformImportResult = { ok: true } | { ok: false; reason: 'missing_remote' };

/**
 * Run `terraform import` with streamed output; detect "non-existent remote object" without failing the CLI.
 */
function runTerraformImport(
  cwd: string,
  address: string,
  importId: string
): Promise<TerraformImportResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('terraform', ['import', address, importId], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let combined = '';
    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString();
      combined += s;
      process.stdout.write(s);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const s = d.toString();
      combined += s;
      process.stderr.write(s);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      if (TERRAFORM_IMPORT_REMOTE_MISSING.test(combined)) {
        resolve({ ok: false, reason: 'missing_remote' });
        return;
      }
      reject(new Error(`terraform import failed (exit ${code})`));
    });
    child.on('error', (err) => reject(err));
  });
}

/** Addresses in local state (root + modules); used to skip already-imported resources. */
function terraformStateListAddresses(cwd: string): Promise<{
  exitCode: number;
  addresses: Set<string>;
}> {
  return new Promise((resolve) => {
    const child = spawn('terraform', ['state', 'list', '-no-color'], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.on('close', (code) => {
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (code !== 0) {
        resolve({ exitCode: code ?? -1, addresses: new Set() });
        return;
      }
      resolve({ exitCode: 0, addresses: new Set(lines) });
    });
    child.on('error', () => resolve({ exitCode: -1, addresses: new Set() }));
  });
}

type MappingJson = Record<string, string>;

function parseMappingJson(raw: string): MappingJson {
  const data = JSON.parse(raw) as unknown;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Mapping file must be a JSON object of { "terraform_address": "import_id" }');
  }
  const out: MappingJson = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim() !== '') {
      out[k] = v.trim();
    }
  }
  return out;
}

/** Add synthetic targets for any mapping keys not produced by discovery (e.g. custom or AWS resources). */
function mergeMappingExtraAddresses(targets: ImportTarget[], rawMapping: Record<string, unknown>): ImportTarget[] {
  const map = new Map(targets.map((t) => [t.address, t]));
  for (const addr of Object.keys(rawMapping)) {
    if (!map.has(addr)) {
      map.set(addr, {
        address: addr,
        hint: 'Remote ID from mapping file (not in auto-discovered list)',
        order: 999,
        optional: false
      });
    }
  }
  return sortImportTargets([...map.values()]);
}

/** hetznercloud/hcloud expects volume ID only for hcloud_volume_attachment import; fix legacy server:volume strings. */
function normalizeHetznerVolumeAttachmentMapping(mapping: MappingJson, provider: Provider): void {
  if (provider !== 'hetzner') return;
  for (const [addr, id] of Object.entries(mapping)) {
    const next = normalizeHcloudVolumeAttachmentImportId(addr, id);
    if (next !== id) {
      mapping[addr] = next;
    }
  }
}

/** cloudflare/cloudflare expects zone_id/dns_record_id for cloudflare_dns_record import. */
function normalizeCloudflareDnsImportMapping(mapping: MappingJson): void {
  const zone = process.env['TF_VAR_cloudflare_zone_id']?.trim();
  if (!zone) return;
  for (const [addr, id] of Object.entries(mapping)) {
    const next = normalizeCloudflareDnsRecordImportId(addr, id, zone);
    if (next !== id) {
      mapping[addr] = next;
    }
  }
}

async function resolveTargets(
  provider: Provider,
  project: string,
  environment: string,
  infrastructure: Record<string, unknown>,
  deploymentDir: string
): Promise<ImportTarget[]> {
  let targets = sortImportTargets(buildImportTargets(provider, project, environment, infrastructure));
  if (targets.length === 0) {
    const mainTfPath = path.join(deploymentDir, 'main.tf');
    if (await fs.pathExists(mainTfPath)) {
      const mainTf = await fs.readFile(mainTfPath, 'utf-8');
      const domains =
        (infrastructure?.['networking'] as { domains?: string[] } | undefined)?.domains ?? [];
      targets = discoverImportAddressesFromMainTf(mainTf, domains);
    }
  }
  return targets;
}

export type ImportStateCliOptions = {
  list?: boolean;
  dryRun?: boolean;
  mapping?: string;
  interactive?: boolean;
  includeOptionalSshKey?: boolean;
  skipInit?: boolean;
  writeTemplate?: string;
  discover?: boolean;
  discoverOnly?: boolean;
  fromDb?: boolean;
  saveDb?: boolean;
  strictImports?: boolean;
};

/**
 * Core import-state logic (used by CLI and `repair`).
 * Throws {@link ImportStateCliError} for user-facing failures (same as former process.exit(1)).
 */
export async function runImportStateCli(
  project: string,
  environment: string,
  providerArg: string | undefined,
  options: ImportStateCliOptions
): Promise<void> {
  const resolvedProvider = resolveRunnableProvider(providerArg || 'vultr');
  const projectRoot = getInfrastructureWorkspaceRoot();
  const deploymentDir = getDeploymentWorkingDir(environment, resolvedProvider);

  const { config } = await findInfrastructureConfig({
    projectRoot,
    environment,
  });
  const infrastructure = (config as { infrastructure?: Record<string, unknown> }).infrastructure ?? config;

  const discoverOnly = Boolean(options.discoverOnly);
  const shouldDiscover = Boolean(options.discover) || discoverOnly;

  if (discoverOnly) {
    if (options.list) {
      throw new ImportStateCliError('--discover-only cannot be used with --list');
    }
    if (options.writeTemplate) {
      throw new ImportStateCliError('--discover-only cannot be used with --write-template');
    }
    if (options.interactive) {
      throw new ImportStateCliError('--discover-only cannot be used with --interactive');
    }
  }

  if (!discoverOnly) {
    if (!(await fs.pathExists(deploymentDir))) {
      throw new ImportStateCliError(`Deployment directory not found: ${deploymentDir}`);
    }
    if (!(await fs.pathExists(path.join(deploymentDir, 'main.tf')))) {
      throw new ImportStateCliError(
        `No main.tf in ${deploymentDir}. Run deploy (or generate Terraform) first.`
      );
    }
  }

  let targets = await resolveTargets(
    resolvedProvider,
    project,
    environment,
    infrastructure as Record<string, unknown>,
    deploymentDir
  );

  if (!options.includeOptionalSshKey) {
    targets = targets.filter((t) => !t.optional);
  }

  const mapping: MappingJson = {};
  const discoverApiKeys = new Set<string>();
  const fileKeys = new Set<string>();

  const skipDb = Boolean(process.env['SKIP_DB_INIT']);

  const statusOut = discoverOnly ? console.error : console.log;

  if (options.fromDb) {
    if (skipDb) {
      statusOut(chalk.yellow('⚠️  SKIP_DB_INIT is set; --from-db ignored'));
    } else {
      const dbMap = await loadRemoteIdMap(project, environment, resolvedProvider);
      Object.assign(mapping, dbMap);
      statusOut(chalk.blue(`📂 Loaded ${Object.keys(dbMap).length} ID(s) from database`));
    }
  }

  if (shouldDiscover) {
    statusOut(chalk.blue('🔍 Discovering resource IDs from APIs...'));
    sourceDeployCredentials(project, environment, resolvedProvider);
    const token = process.env['TF_VAR_cloudflare_api_token'] ?? '';
    const zone = process.env['TF_VAR_cloudflare_zone_id'] ?? '';
    if (!token || !zone) {
      throw new ImportStateCliError(
        'cloudflare_api_token (or CLOUDFLARE_API_TOKEN / TF_VAR_cloudflare_api_token) and cloudflare_zone_id are required for --discover / --discover-only'
      );
    }
    const hcloudToken = getHetznerToken()?.trim();
    const apiResult = await buildImportMapFromApis({
      provider: resolvedProvider,
      project,
      environment,
      infrastructure: infrastructure as Record<string, unknown>,
      includeOptionalSshKey: options.includeOptionalSshKey ?? false,
      cloudflareToken: token,
      cloudflareZoneId: zone,
      ...(hcloudToken ? { hcloudToken } : {})
    });
    for (const w of apiResult.warnings) {
      statusOut(chalk.yellow(`  ⚠️  ${w}`));
    }
    for (const e of apiResult.errors) {
      console.error(chalk.red(`  ${e}`));
    }
    for (const [k, v] of Object.entries(apiResult.mapping)) {
      mapping[k] = v;
      discoverApiKeys.add(k);
    }
  }

  if (options.mapping) {
    const mapPath = path.isAbsolute(options.mapping)
      ? options.mapping
      : path.resolve(process.cwd(), options.mapping);
    if (!(await fs.pathExists(mapPath))) {
      throw new ImportStateCliError(`Mapping file not found: ${mapPath}`);
    }
    const raw = await fs.readFile(mapPath, 'utf-8');
    let rawObj: Record<string, unknown>;
    try {
      rawObj = JSON.parse(raw) as Record<string, unknown>;
    } catch (e) {
      throw new ImportStateCliError(
        `Invalid JSON in mapping file: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    if (rawObj === null || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
      throw new ImportStateCliError('Mapping file must be a JSON object');
    }
    try {
      const fileParsed = parseMappingJson(raw);
      for (const [k, v] of Object.entries(fileParsed)) {
        mapping[k] = v;
        fileKeys.add(k);
      }
    } catch (e) {
      throw new ImportStateCliError(e instanceof Error ? e.message : String(e));
    }
    targets = mergeMappingExtraAddresses(targets, rawObj as Record<string, unknown>);
  }

  sourceDeployCredentials(project, environment, resolvedProvider);
  normalizeCloudflareDnsImportMapping(mapping);
  normalizeHetznerVolumeAttachmentMapping(mapping, resolvedProvider);

  if (targets.length === 0) {
    if (discoverOnly) {
      throw new ImportStateCliError(
        'No import addresses for this provider/config. Extend infrastructure-config.json (e.g. networking.domains, storage) or pass --mapping with Terraform resource addresses.'
      );
    }
    console.log(
      chalk.yellow(
        'No import addresses discovered. Use a supported provider, add resources to main.tf, or pass --mapping with Terraform addresses.'
      )
    );
    return;
  }

  if (discoverOnly) {
    if (options.saveDb && !skipDb && Object.keys(mapping).length > 0) {
      const entries = Object.entries(mapping).map(([addr, id]) => {
        let source: RemoteIdSource = 'manual';
        if (fileKeys.has(addr)) source = 'manual';
        else if (discoverApiKeys.has(addr)) source = 'api';
        return { terraformAddress: addr, remoteId: id, source };
      });
      await replaceTerraformRemoteIds(project, environment, resolvedProvider, entries);
      console.error(chalk.green(`💾 Saved ${entries.length} remote ID(s) to database`));
    } else if (options.saveDb && skipDb) {
      console.error(chalk.yellow('⚠️  SKIP_DB_INIT is set; --save-db skipped'));
    }
    console.log(JSON.stringify(mapping, null, 2));
    return;
  }

  if (options.writeTemplate) {
    const template: Record<string, string> = {};
    for (const t of targets) {
      template[t.address] = '';
    }
    const outPath = path.isAbsolute(options.writeTemplate)
      ? options.writeTemplate
      : path.resolve(projectRoot, options.writeTemplate);
    await fs.writeJson(outPath, template, { spaces: 2 });
    console.log(chalk.green(`Wrote mapping template: ${outPath}`));
    return;
  }

  console.log(chalk.blue.bold('📥 Terraform import-state'));
  console.log(`  ${chalk.cyan('Directory:')} ${deploymentDir}`);
  console.log(`  ${chalk.cyan('Provider:')} ${resolvedProvider}`);
  console.log(`  ${chalk.cyan('Resources:')} ${targets.length}`);

  if (options.list) {
    console.log(chalk.blue.bold('\nImport addresses (in recommended order):\n'));
    for (const t of targets) {
      const tag = t.optional ? chalk.gray(' (optional)') : '';
      console.log(`  ${chalk.green(t.address)}${tag}`);
      console.log(chalk.gray(`    → ${t.hint}`));
    }
    console.log(
      chalk.yellow(
        '\nUse --discover to fill IDs from APIs, --from-db to load from SQLite, or -m mapping.json'
      )
    );
    return;
  }

  if (options.interactive) {
    for (const t of targets) {
      const { id } = await inquirer.prompt<{ id: string }>([
        {
          type: 'input',
          name: 'id',
          message: `Import ID for ${t.address} (${t.hint})`,
          default: mapping[t.address] ?? ''
        }
      ]);
      if (id.trim()) {
        mapping[t.address] = id.trim();
      }
    }
  }

  normalizeCloudflareDnsImportMapping(mapping);
  normalizeHetznerVolumeAttachmentMapping(mapping, resolvedProvider);

  const toImport = targets.filter((t) => mapping[t.address]);
  const skipped = targets.filter((t) => !mapping[t.address]);
  if (skipped.length > 0) {
    console.log(chalk.yellow(`\nSkipping ${skipped.length} address(es) without an import ID:`));
    for (const t of skipped) {
      console.log(chalk.gray(`  - ${t.address}`));
    }
  }
  if (toImport.length === 0 && !options.dryRun) {
    if (options.saveDb && !skipDb && Object.keys(mapping).length > 0) {
      const entries = Object.entries(mapping).map(([addr, id]) => {
        let source: RemoteIdSource = 'manual';
        if (fileKeys.has(addr)) source = 'manual';
        else if (discoverApiKeys.has(addr)) source = 'api';
        return { terraformAddress: addr, remoteId: id, source };
      });
      await replaceTerraformRemoteIds(project, environment, resolvedProvider, entries);
      console.log(
        chalk.green(`\n💾 Saved ${entries.length} remote ID(s) to database (no imports; no matching targets).`)
      );
      return;
    }
    throw new ImportStateCliError(
      'No import IDs to apply. Use --discover, --from-db, --mapping <file>, --interactive, or --dry-run.'
    );
  }

  if (!options.skipInit && !options.dryRun && toImport.length > 0) {
    console.log(chalk.blue('\n  terraform init'));
    await runTerraform(deploymentDir, ['init', '-input=false']);
  } else if (options.dryRun && !options.skipInit && toImport.length > 0) {
    console.log(chalk.blue('\n  [dry-run] terraform init -input=false'));
  }

  let inState: Set<string> = new Set();
  if (!options.dryRun && toImport.length > 0) {
    const beforeList = await terraformStateListAddresses(deploymentDir);
    inState = beforeList.addresses;
    if (beforeList.exitCode !== 0) {
      console.log(
        chalk.yellow(
          `  ⚠️  terraform state list exited ${beforeList.exitCode} (treating as empty state for skip logic). Run from deployment dir with valid backend.`
        )
      );
    }
    if (inState.size > 0) {
      console.log(chalk.blue(`  terraform state list: ${inState.size} address(es) already in state`));
    }
  }

  const strictImports = Boolean(options.strictImports);
  let skippedMissingRemote = 0;

  for (const t of targets) {
    const id = mapping[t.address];
    if (!id) {
      if (options.dryRun) {
        console.log(chalk.gray(`  [skip] ${t.address} (no id in mapping)`));
      }
      continue;
    }
    if (inState.has(t.address)) {
      console.log(
        chalk.yellow(
          `  [skip] ${t.address} — already in Terraform state (use terraform state rm ${t.address} to re-import)`
        )
      );
      continue;
    }
    if (options.dryRun) {
      console.log(chalk.cyan(`  terraform import ${JSON.stringify(t.address)} ${JSON.stringify(id)}`));
    } else {
      console.log(chalk.blue(`\n  terraform import ${t.address} …`));
      const result = await runTerraformImport(deploymentDir, t.address, id);
      if (!result.ok && result.reason === 'missing_remote') {
        if (strictImports) {
          throw new Error(
            `Remote object does not exist for ${t.address}. Remove --strict-imports to skip, or create the resource first.`
          );
        }
        skippedMissingRemote += 1;
        console.log(
          chalk.yellow(`  [skip] ${t.address} — remote object does not exist yet (create it or run apply later)`)
        );
      }
    }
  }

  if (skippedMissingRemote > 0 && !options.dryRun) {
    console.log(
      chalk.yellow(
        `\n  ⚠️  Skipped ${skippedMissingRemote} import(s) — no matching remote object. Use --strict-imports to fail instead.`
      )
    );
  }

  if (options.saveDb && !skipDb && Object.keys(mapping).length > 0) {
    const entries = Object.entries(mapping).map(([addr, id]) => {
      let source: RemoteIdSource = 'manual';
      if (fileKeys.has(addr)) source = 'manual';
      else if (discoverApiKeys.has(addr)) source = 'api';
      return { terraformAddress: addr, remoteId: id, source };
    });
    await replaceTerraformRemoteIds(project, environment, resolvedProvider, entries);
    console.log(chalk.green(`\n💾 Saved ${entries.length} remote ID(s) to database`));
  } else if (options.saveDb && skipDb) {
    console.log(chalk.yellow('⚠️  SKIP_DB_INIT is set; --save-db skipped'));
  }

  if (!options.dryRun && toImport.length > 0) {
    await recordTerraformStateInLedger({ project, environment, provider: resolvedProvider }, deploymentDir);
  }

  if (options.dryRun) {
    console.log(chalk.yellow('\nDry run complete. Re-run without --dry-run after filling all IDs.'));
  } else if (toImport.length > 0) {
    console.log(chalk.green('\n✅ Import commands finished. Run `terraform plan` in the deployment directory to verify.'));
    console.log(chalk.gray(`   cd ${deploymentDir} && terraform plan`));
  }
}

export function importStateCommand(program: Command) {
  program
    .command('import-state')
    .description(
      'Import existing cloud resources into local Terraform state for a deployment (recover from lost/missing terraform.tfstate)'
    )
    .argument('<environment>', 'Environment name (e.g. dev)')
    .argument('[provider]', 'Provider or alias (default: vultr)')
    .option('-l, --list', 'List Terraform addresses and hints only (no terraform commands)')
    .option('-d, --dry-run', 'Print terraform import commands without executing')
    .option('-m, --mapping <file>', 'JSON file: { "resource_address": "remote_id", ... } (highest precedence)')
    .option('-i, --interactive', 'Prompt for each import ID (in order)')
    .option('--include-optional-ssh-key', 'Include optional SSH key resources (e.g. hcloud_ssh_key.main[0])')
    .option('--skip-init', 'Skip terraform init')
    .option('--write-template <file>', 'Write a JSON mapping template (empty values) and exit')
    .option('--discover', 'Resolve import IDs via Hetzner + Cloudflare APIs (uses .env TF_VAR_* creds)')
    .option(
      '--discover-only',
      'Print merged import map JSON to stdout (no .boundary/ or terraform). Implies --discover; status on stderr'
    )
    .option('--from-db', 'Preload mapping from SQLite terraform_remote_ids table')
    .option('--save-db', 'Persist merged mapping to terraform_remote_ids after a successful import run')
    .option(
      '--strict-imports',
      'Fail if any import fails (default: skip when remote object does not exist yet)'
    )
    .action(
      async (
        environment: string,
        providerArg: string | undefined,
        options: {
          list?: boolean;
          dryRun?: boolean;
          mapping?: string;
          interactive?: boolean;
          includeOptionalSshKey?: boolean;
          skipInit?: boolean;
          writeTemplate?: string;
          discover?: boolean;
          discoverOnly?: boolean;
          fromDb?: boolean;
          saveDb?: boolean;
          strictImports?: boolean;
        }
      ) => {
        try {
          const project = inferProjectName();
          const cliOpts: ImportStateCliOptions = {};
          if (options.list !== undefined) cliOpts.list = options.list;
          if (options.dryRun !== undefined) cliOpts.dryRun = options.dryRun;
          if (options.mapping !== undefined) cliOpts.mapping = options.mapping;
          if (options.interactive !== undefined) cliOpts.interactive = options.interactive;
          if (options.includeOptionalSshKey !== undefined) {
            cliOpts.includeOptionalSshKey = options.includeOptionalSshKey;
          }
          if (options.skipInit !== undefined) cliOpts.skipInit = options.skipInit;
          if (options.writeTemplate !== undefined) cliOpts.writeTemplate = options.writeTemplate;
          if (options.discover !== undefined) cliOpts.discover = options.discover;
          if (options.discoverOnly !== undefined) cliOpts.discoverOnly = options.discoverOnly;
          if (options.fromDb !== undefined) cliOpts.fromDb = options.fromDb;
          if (options.saveDb !== undefined) cliOpts.saveDb = options.saveDb;
          if (options.strictImports !== undefined) cliOpts.strictImports = options.strictImports;
          await runImportStateCli(project, environment, providerArg, cliOpts);
        } catch (error) {
          if (error instanceof ImportStateCliError) {
            console.error(chalk.red(`❌ ${error.message}`));
            process.exit(error.exitCode);
          }
          logger.error('import-state failed', {
            error: error instanceof Error ? error.message : String(error)
          });
          console.error(chalk.red('❌ import-state failed:'), error);
          process.exit(1);
        }
      }
    );
}
