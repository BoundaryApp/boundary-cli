/**
 * `boundary-cli destroy <provider>`: pick an instance Boundary didn't deploy from the provider
 * account, snapshot it, and delete it through the provider's API.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import type { Provider } from '../types/index';
import type { InstanceClient, InstanceDetails, InstanceSummary } from '../providers/instances';
import { backupNote, bareInstanceId, instanceClientFor, PROVIDER_NAMES } from '../providers/instances';
import { findRecordsByAddress, deleteAddressRecord, type AddressRecord } from '../providers/cloudflare-records';
import { firstEnv, snapshotClientFor } from '../providers/snapshots';
import {
  ACTIVE_MIGRATION_STATUSES,
  createMigration,
  hostArchivedInstances,
  listDestroyRecords,
  saveMigration,
  type DeploymentKey,
  type MigrationRecord,
} from '../db/migration-records';
import { COMPLETED, EXIT, RunRefusal, endRun, outcomeFromError, runPhaseList, type RunOutcome } from '../utils/phase-runner';
import { RunEvents } from '../utils/run-events';
import { MigrationRunLog, errorMessage, secretValues } from '../utils/migration-log';
import { emitJson } from '../utils/json-output';
import { recordSnapshot } from '../cost/ledger-hooks';
import { getBoundaryDir, getBoundaryLogsDir, getInfrastructureWorkspaceRoot, inferProjectName } from '../utils/paths';
import { loggingFetch, takeSnapshot, type ServerContext } from '../utils/server-ops';
import { extractLifecycleMigrateFromConfig } from '../utils/lifecycle-update';
import { installRunSignals, handleInterrupt, forwardFor } from '../utils/run-signals';
import { isInterrupting, handOverToInterrupt } from '../utils/interrupt-state';
// archive-pick, archive-host and destroy.ts import each other through archive.ts and this
// module: use what comes from them inside functions only.
import { environmentNameFromLabel, findInstance, pickerChoiceLine, pickerRows, type PickerRow } from './archive-pick';
import { deleteVolumeWhenDetached, formatBytes, instanceLine, loadHostCredentials, terraformStatesMentioning } from './archive-host';
import { removeFromKnownHosts } from './destroy';

export type DestroyPhase = 'snapshot' | 'destroy';

/** What a destroy run needs to resume; stored as the record's `details`. */
export interface DestroyDetails {
  origin: 'pick';
  phases: DestroyPhase[];
  instance: InstanceDetails;
  /** Null with --skip-snapshot. */
  snapshotName: string | null;
  dnsRecords: AddressRecord[];
  /** Volume IDs --destroy-volumes deletes after the instance. */
  deleteVolumes: string[];
  /** `dns:<zone>/<id>`, `instance:<id>`, `volume:<id>` once deleted, so a resume skips them. */
  deleted?: string[];
  /** The archive a host archive left this instance archived as, or null. */
  archivedAs?: string | null;
}

export interface DestroyPlan {
  /** The record's environment: the label as archive names environments, or `instance-<id>`. */
  environment: string;
  details: DestroyDetails;
  /** What is deleted, as printed. */
  destroy: string[];
  stillBilling: string[];
  warnings: string[];
}

/** The record's environment name for an instance. */
export function destroyEnvironment(i: Pick<InstanceDetails, 'provider' | 'id' | 'label'>): string {
  return environmentNameFromLabel(i.label) || `instance-${bareInstanceId(i).slice(0, 8)}`;
}

/**
 * The plan: what is deleted, what keeps billing, and what wasn't checked. `dns` is null when no
 * Cloudflare token is set and `{ error }` when the lookup failed.
 */
export function planPickedDestroy(params: {
  instance: InstanceDetails;
  dns: AddressRecord[] | null | { error: string };
  skipSnapshot: boolean;
  destroyVolumes: boolean;
  archivedAs: string | null;
  today: string;
}): DestroyPlan {
  const { instance: i, dns } = params;
  const environment = destroyEnvironment(i);
  const snapshotName = params.skipSnapshot ? null : `boundary-destroy-${environment}-${params.today}`;
  const records = Array.isArray(dns) ? dns : [];
  const warnings: string[] = [];
  if (i.addresses.length === 0) {
    warnings.push(`${i.label} has no public address, so no DNS records were looked up.`);
  } else if (dns === null) {
    warnings.push('TF_VAR_cloudflare_api_token is not set, so no DNS records were looked up; records at other DNS providers are never checked.');
  } else if (!Array.isArray(dns)) {
    warnings.push(`Couldn't list Cloudflare records (${dns.error}), so DNS records pointing at ${i.addresses.join(', ')} weren't checked.`);
  } else {
    warnings.push('Only Cloudflare was checked for DNS records pointing at the instance.');
  }
  if (params.skipSnapshot) {
    warnings.push(`With --skip-snapshot no snapshot is taken, so the delete can't be undone.${i.backups ? ` ${backupNote(i.provider)}` : ''}`);
  }
  const destroy = [
    ...records.map((r) => `Cloudflare ${r.type} ${r.name} -> ${r.content} (zone ${r.zoneName})`),
    `instance ${instanceLine(i)}`,
    ...(params.destroyVolumes ? i.volumes.map((v) => `volume ${v.name} (${v.id})`) : []),
  ];
  const stillBilling = [
    ...(params.destroyVolumes ? [] : i.volumes.map((v) => `volume ${v.name} (${v.id}, ${formatBytes(v.bytes)})`)),
    ...i.reservedIps.map((ip) => `reserved IP ${ip}`),
    ...(snapshotName ? [`the snapshot ${snapshotName}, until \`boundary-cli destroy ${i.provider} --cleanup\``] : []),
    ...(i.backups ? [backupNote(i.provider)] : []),
  ];
  return {
    environment,
    details: {
      origin: 'pick',
      phases: snapshotName ? ['snapshot', 'destroy'] : ['destroy'],
      instance: i,
      snapshotName,
      dnsRecords: records,
      deleteVolumes: params.destroyVolumes ? i.volumes.map((v) => v.id) : [],
      archivedAs: params.archivedAs,
    },
    destroy,
    stillBilling,
    warnings,
  };
}

export function printDestroyPlan(plan: DestroyPlan): void {
  const d = plan.details;
  console.log(chalk.blue.bold(`\nDestroy ${d.instance.label}`));
  console.log(`  Instance: ${instanceLine(d.instance)}`);
  console.log(`  Addresses: ${d.instance.addresses.join(', ') || 'none'}`);
  if (d.archivedAs) console.log(`  Archived as ${d.archivedAs}`);
  console.log(`  Snapshot: ${d.snapshotName ?? 'none (--skip-snapshot)'}`);
  console.log('  Deleted:');
  for (const a of plan.destroy) console.log(`    ${a}`);
  if (plan.stillBilling.length > 0) {
    console.log(chalk.yellow('  Still billing afterwards:'));
    for (const a of plan.stillBilling) console.log(chalk.yellow(`    ${a}`));
  }
  for (const w of plan.warnings) console.log(chalk.yellow(`  Warning: ${w}`));
}

/** The plan as printed by `destroy <provider> --dry-run --json`. */
export function destroyPlanDocument(project: string, plan: DestroyPlan) {
  const d = plan.details;
  const i = d.instance;
  return {
    schemaVersion: 1 as const,
    command: 'destroy' as const,
    project,
    provider: i.provider,
    environment: plan.environment,
    instance: {
      provider: i.provider,
      id: i.id,
      label: i.label,
      region: i.region,
      plan: i.plan,
      createdAt: i.createdAt,
      addresses: i.addresses,
      backups: i.backups,
      volumes: i.volumes,
      reservedIps: i.reservedIps,
    },
    archivedAs: d.archivedAs ?? null,
    snapshot: d.snapshotName,
    dnsRecords: d.dnsRecords.map((r) => ({ zone: r.zoneName, type: r.type, name: r.name, content: r.content, proxied: r.proxied })),
    destroy: plan.destroy,
    stillBilling: plan.stillBilling,
    warnings: plan.warnings,
    refusals: [] as string[],
  };
}

export interface PickDestroyOptions {
  provider: Provider;
  /** Label or ID; without it the list is shown (or, with --resume and --cleanup, every run). */
  instance?: string | undefined;
  skipSnapshot?: boolean | undefined;
  /** Minutes to wait for the snapshot before stopping (`--snapshot-timeout`). */
  snapshotTimeout?: number | undefined;
  destroyVolumes?: boolean | undefined;
  /** The label (with --cleanup and no --instance, the provider name) instead of the prompt. */
  confirm?: string | undefined;
  dryRun?: boolean | undefined;
  json?: boolean | undefined;
  resume?: boolean | undefined;
  cleanup?: boolean | undefined;
}

/** Side effects, so tests can stand in for the provider, Cloudflare and boundary.db. */
export interface DestroyIo {
  project: string;
  /** Null when the provider's credentials aren't set. */
  client: InstanceClient | null;
  /** `<environment>/<provider>` for each Terraform state in the workspace naming this ID. */
  terraformMentions(bareId: string): Promise<string[]>;
  /** Instance ID to archive id, for instances host archives in this project left archived. */
  archived(): Promise<Map<string, string>>;
  /** Destroy records of this project at this provider, newest first. */
  records(): Promise<MigrationRecord[]>;
  /** Null when no Cloudflare token is set; throws when the lookup fails. */
  findDnsRecords(addresses: string[]): Promise<AddressRecord[] | null>;
  /** Absent without a terminal. */
  choose?: ((rows: PickerRow[]) => Promise<InstanceSummary>) | undefined;
  /** Ask for typed text; absent without a terminal. */
  typed?: ((message: string) => Promise<string>) | undefined;
  create(key: DeploymentKey, details: DestroyDetails): Promise<MigrationRecord>;
  save(record: MigrationRecord): Promise<void>;
  /** Take (or wait for) the snapshot, keeping its ID in `record.snapshotIds`. */
  snapshot(record: MigrationRecord, d: DestroyDetails): Promise<void>;
  deleteDnsRecord(r: AddressRecord): Promise<'deleted' | 'gone' | 'changed'>;
  deleteSnapshot(provider: Provider, id: string): Promise<void>;
  forgetHost(address: string): Promise<void>;
  /** Install the SIGINT/SIGTERM handlers for a run; returns their remover. */
  installSignals(current: () => MigrationRecord | undefined): () => void;
  log: MigrationRunLog;
  events: RunEvents;
  /** YYYY-MM-DD. */
  today(): string;
}

function refused(message: string): RunOutcome {
  return { status: 'refused', phase: null, message, resumable: false, appRestarted: false, exitCode: EXIT.refused };
}

function details(r: MigrationRecord): DestroyDetails {
  return r.details as unknown as DestroyDetails;
}

/** Whether a record's instance is the one named by label or ID. */
function recordNames(r: MigrationRecord, labelOrId: string): boolean {
  const i = details(r).instance;
  return i.id === labelOrId || bareInstanceId(i) === labelOrId || i.label === labelOrId;
}

function resumeCommand(provider: string, label: string): string {
  return `boundary-cli destroy ${provider} --resume --instance ${label}`;
}

/** The typed confirmation: `--confirm` must equal `expected`; the prompt's answer is trimmed. */
async function confirmTyped(options: PickDestroyOptions, io: DestroyIo, expected: string, action: string): Promise<void> {
  if (options.confirm !== undefined) {
    if (options.confirm !== expected) throw new RunRefusal(`--confirm ${options.confirm} does not match ${expected}; type ${expected} to ${action}.`);
    return;
  }
  if (!io.typed) throw new RunRefusal(`Pass --confirm ${expected} to ${action} without a terminal.`);
  const answer = await io.typed(`Type ${expected} to ${action}:`);
  if (answer.trim() !== expected) throw new RunRefusal('Cancelled; nothing was changed.');
}

/**
 * Pick an instance, print the plan, and after the typed label snapshot and delete it. `--resume`
 * continues a stopped run and `--cleanup` deletes the snapshots finished runs kept.
 */
export async function runPickDestroy(options: PickDestroyOptions, io?: DestroyIo): Promise<RunOutcome> {
  const run = io ?? defaultDestroyIo(options);
  let running: MigrationRecord | undefined;
  let entered = false;
  const removeSignals = run.installSignals(() => running);
  try {
    if (options.resume && options.cleanup) throw new RunRefusal('Use only one of --resume and --cleanup.');
    if (options.dryRun && (options.resume || options.cleanup)) throw new RunRefusal("--dry-run doesn't apply with --resume or --cleanup.");
    if (options.cleanup) {
      entered = await cleanupSnapshots(options, run);
      return COMPLETED;
    }
    if (options.resume) {
      const record = await resumable(options, run);
      if (!run.client) throw new RunRefusal(`No ${providerName(options.provider)} credentials were found (.env.${options.provider} or the shell).`);
      record.status = 'running';
      entered = true;
      running = record;
      await run.save(record);
      return await runDestroyPhases(record, run, run.client, 'resume');
    }
    const created = await planAndConfirm(options, run);
    if (!created) return COMPLETED;
    entered = true;
    running = created.record;
    return await runDestroyPhases(created.record, run, created.client, 'run');
  } catch (err) {
    if (isInterrupting()) await handOverToInterrupt();
    run.log.event('error', { message: errorMessage(err) });
    const outcome = outcomeFromError(err, entered, Boolean(running));
    if (options.dryRun && options.json) {
      emitJson({ schemaVersion: 1, command: 'destroy', project: run.project, provider: options.provider, refusals: [outcome.message] }, { pretty: true });
    } else {
      endRun(run.events, outcome, run.log.dir);
    }
    return outcome;
  } finally {
    removeSignals();
  }
}

function providerName(p: Provider): string {
  return PROVIDER_NAMES[p] ?? p;
}

/** The one stopped run to resume, by --instance when there are several. */
async function resumable(options: PickDestroyOptions, io: DestroyIo): Promise<MigrationRecord> {
  let active = (await io.records()).filter((r) => ACTIVE_MIGRATION_STATUSES.has(r.status));
  if (options.instance) active = active.filter((r) => recordNames(r, options.instance!));
  const of = options.instance ? ` of ${options.instance}` : '';
  if (active.length === 0) throw new RunRefusal(`No failed, running or interrupted destroy run${of} at ${providerName(options.provider)} to resume.`);
  if (active.length > 1) {
    const labels = active.map((r) => details(r).instance.label).join(', ');
    throw new RunRefusal(`${active.length} destroy runs can be resumed (${labels}). Pass --resume --instance <label>.`);
  }
  return active[0]!;
}

/** List, pick, plan and confirm; returns the new record, or null after a dry run. */
async function planAndConfirm(options: PickDestroyOptions, io: DestroyIo): Promise<{ record: MigrationRecord; client: InstanceClient } | null> {
  const name = providerName(options.provider);
  if (!io.client) throw new RunRefusal(`No ${name} credentials were found (.env.${options.provider} or the shell).`);
  const client = io.client;
  const list = await client.listInstances();
  const archived = await io.archived();
  const mentions = new Map<string, string[]>();
  for (const i of list) mentions.set(bareInstanceId(i), await io.terraformMentions(bareInstanceId(i)));
  const rows = pickerRows(list, { terraformMentions: (id) => mentions.get(id) ?? [], archived, command: 'destroy' });

  let chosen: InstanceSummary;
  if (options.instance) {
    chosen = findInstance(list, options.instance);
  } else if (options.json && options.dryRun) {
    emitJson(
      {
        instances: rows.map((r) => ({
          id: r.instance.id,
          label: r.instance.label,
          region: r.instance.region,
          plan: r.instance.plan,
          state: r.instance.state,
          providerState: r.instance.providerState,
          addresses: r.instance.addresses,
          createdAt: r.instance.createdAt,
          disabled: r.disabled,
        })),
      },
      { pretty: true }
    );
    return null;
  } else if (io.choose) {
    if (rows.every((r) => r.disabled)) throw new RunRefusal(`No ${name} instance can be picked here.`);
    chosen = await io.choose(rows);
  } else {
    throw new RunRefusal('Pass --instance <label or id> to pick without a terminal.');
  }
  const row = rows.find((r) => r.instance.id === chosen.id)!;
  if (row.disabled) throw new RunRefusal(`${chosen.label} can't be picked: ${row.disabled}.`);

  const stopped = (await io.records()).find((r) => ACTIVE_MIGRATION_STATUSES.has(r.status) && details(r).instance.id === chosen.id);
  if (stopped) {
    const at = (stopped.details['inProgressPhase'] as string | undefined) ?? stopped.status;
    const abandon = stoppedUntouched(stopped)
      ? `, or keep the instance and delete the run's snapshot with \`boundary-cli destroy ${options.provider} --cleanup --instance ${chosen.label}\``
      : '';
    throw new RunRefusal(`A destroy run of ${chosen.label} stopped (${at}). Continue it with \`${resumeCommand(options.provider, chosen.label)}\`${abandon}.`);
  }

  const instance = await client.instanceDetails(chosen.id);
  if (!instance) throw new RunRefusal(`${chosen.label} no longer exists at ${name}.`);
  let dns: AddressRecord[] | null | { error: string } = [];
  if (instance.addresses.length > 0) {
    try {
      dns = await io.findDnsRecords(instance.addresses);
    } catch (err) {
      dns = { error: errorMessage(err) };
    }
  }
  const plan = planPickedDestroy({
    instance,
    dns,
    skipSnapshot: Boolean(options.skipSnapshot),
    destroyVolumes: Boolean(options.destroyVolumes),
    archivedAs: archived.get(instance.id) ?? null,
    today: io.today(),
  });
  if (options.dryRun && options.json) emitJson(destroyPlanDocument(io.project, plan), { pretty: true });
  printDestroyPlan(plan);
  for (const message of plan.warnings) io.events.emit({ type: 'warning', message });
  if (options.dryRun) {
    console.log(chalk.yellow('\nDry run: nothing was changed in the cloud account.'));
    return null;
  }
  await confirmTyped(options, io, instance.label, `delete ${instanceLine(instance)}`);
  const record = await io.create({ project: io.project, environment: plan.environment, provider: instance.provider }, plan.details);
  io.log.event('destroy.created', { id: record.id, instance: instance.id });
  return { record, client };
}

async function runDestroyPhases(record: MigrationRecord, io: DestroyIo, client: InstanceClient, mode: 'run' | 'resume'): Promise<RunOutcome> {
  const d = details(record);
  const save = () => io.save(record);
  const outcome = await runPhaseList({
    record,
    phases: d.phases,
    events: io.events,
    mode,
    logDir: io.log.dir,
    ids: {},
    run: async (phase) => {
      if (phase === 'snapshot') return io.snapshot(record, d);
      return destroyPicked(d, io, client, save);
    },
    span: (phase, fn) => io.log.span(phase, fn),
    save,
    resumeCommand: resumeCommand(record.provider, d.instance.label),
  });
  if (outcome.status !== 'completed') return outcome;
  console.log(chalk.green.bold(`\n✅ Deleted ${instanceLine(d.instance)}`));
  if (record.snapshotIds.length > 0) {
    console.log(chalk.gray(`  Snapshot ${record.snapshotIds.join(', ')} is kept, and billed, until \`boundary-cli destroy ${record.provider} --cleanup\`.`));
  }
  return outcome;
}

/** Delete the DNS records, then the instance, then the volumes; each is skipped once done, so a resume finishes the rest. */
async function destroyPicked(d: DestroyDetails, io: DestroyIo, client: InstanceClient, save: () => Promise<void>): Promise<void> {
  d.deleted ??= [];
  const done = async (key: string, label: string, fn: () => Promise<void>) => {
    if (d.deleted!.includes(key)) {
      console.log(chalk.gray(`  ${label}: deleted earlier`));
      return;
    }
    await io.log.span(`delete ${label}`, fn);
    d.deleted!.push(key);
    await save();
    console.log(chalk.gray(`  Deleted ${label}`));
  };
  for (const r of d.dnsRecords) {
    await done(`dns:${r.zoneId}/${r.id}`, `${r.type} ${r.name}`, async () => {
      if ((await io.deleteDnsRecord(r)) === 'changed') console.log(chalk.yellow(`  ${r.type} ${r.name} no longer points at ${r.content}; left as it is`));
    });
  }
  await done(`instance:${d.instance.id}`, `instance ${d.instance.label}`, () => client.deleteInstance(d.instance.id));
  for (const v of d.deleteVolumes) await done(`volume:${v}`, `volume ${v}`, () => deleteVolumeWhenDetached(client, v));
  for (const a of d.instance.addresses) await io.forgetHost(a);
}

/** A run that stopped before deleting anything: `--cleanup` may abandon it and keep the instance. */
function stoppedUntouched(r: MigrationRecord): boolean {
  return ACTIVE_MIGRATION_STATUSES.has(r.status) && (details(r).deleted ?? []).length === 0;
}

/**
 * `--cleanup`: delete the snapshots finished destroy runs kept, and abandon runs that stopped
 * before deleting anything (deleting their snapshot), so the instance can be kept. Returns
 * whether anything was attempted.
 */
async function cleanupSnapshots(options: PickDestroyOptions, io: DestroyIo): Promise<boolean> {
  let runs = (await io.records()).filter((r) => (r.status === 'completed' && r.snapshotIds.length > 0) || stoppedUntouched(r));
  if (options.instance) runs = runs.filter((r) => recordNames(r, options.instance!));
  if (runs.length === 0) {
    console.log('No destroy snapshots to delete.');
    return false;
  }
  for (const r of runs) {
    const label = details(r).instance.label;
    if (r.status !== 'completed') console.log(`  abandon the ${r.status} delete of ${label}, which deleted nothing; the instance is kept`);
    for (const s of r.snapshotIds) console.log(`  delete ${r.provider} snapshot ${s} (${label})`);
  }
  const expected = options.instance ? details(runs[0]!).instance.label : options.provider;
  await confirmTyped(options, io, expected, 'go ahead');
  for (const r of runs) {
    const left: string[] = [];
    for (const s of r.snapshotIds) {
      try {
        await io.log.span(`delete snapshot ${s}`, () => io.deleteSnapshot(r.provider as Provider, s));
        await recordSnapshot({ project: r.project, environment: r.environment, provider: r.provider }, { remoteId: s, region: null, sizeGb: null }, 'deleted');
        console.log(chalk.gray(`  Deleted snapshot ${s}`));
      } catch (err) {
        left.push(s);
        console.error(chalk.red(`  Could not delete snapshot ${s}: ${errorMessage(err)}`));
      }
    }
    r.snapshotIds = left;
    if (left.length === 0) r.status = r.status === 'completed' ? 'cleaned_up' : 'rolled_back';
    await io.save(r);
  }
  return true;
}

/** A context for `takeSnapshot`: no server, no Terraform, only the provider and the run log. */
function snapshotContext(project: string, record: MigrationRecord, log: MigrationRunLog, snapshotTimeout: number | undefined): ServerContext {
  const workspaceRoot = getInfrastructureWorkspaceRoot();
  return {
    options: { environment: record.environment, provider: record.provider as Provider, snapshotTimeout },
    command: 'destroy',
    project,
    workspaceRoot,
    workingDir: getBoundaryDir(),
    config: {},
    migrate: extractLifecycleMigrateFromConfig({}),
    host: '',
    identity: undefined,
    sshOpts: {},
    envVars: {},
    secretSources: [],
    workdir: undefined,
    log,
  };
}

async function chooseInstance(rows: PickerRow[]): Promise<InstanceSummary> {
  const { picked } = await inquirer.prompt([
    {
      type: 'list',
      name: 'picked',
      message: 'Which instance do you want to delete?',
      pageSize: 20,
      choices: rows.map((r) => ({ name: pickerChoiceLine({ ...r, disabled: null }), value: r.instance, disabled: r.disabled ?? false })),
    },
  ]);
  return picked as InstanceSummary;
}

export function defaultDestroyIo(options: PickDestroyOptions): DestroyIo {
  const project = inferProjectName();
  loadHostCredentials(project, options.provider);
  const mode = options.cleanup ? 'cleanup' : options.resume ? 'resume' : options.dryRun ? 'dry-run' : 'run';
  const log = MigrationRunLog.create(getBoundaryLogsDir(), `${options.instance ? environmentNameFromLabel(options.instance) || 'instance' : options.provider}-destroy-${mode}`, secretValues(process.env));
  const fetchFn = loggingFetch({ log } as ServerContext);
  const events = new RunEvents(log, 'destroy', { stdout: !options.dryRun });
  const tty = process.stdin.isTTY && !options.json;
  const cloudflareToken = () => firstEnv(['TF_VAR_cloudflare_api_token', 'CLOUDFLARE_API_TOKEN']);
  return {
    project,
    client: instanceClientFor(options.provider, fetchFn),
    terraformMentions: terraformStatesMentioning,
    archived: () => hostArchivedInstances(project),
    records: () => listDestroyRecords(project, options.provider),
    findDnsRecords: async (addresses) => {
      const token = cloudflareToken();
      return token ? findRecordsByAddress(token, addresses, fetchFn) : null;
    },
    ...(tty
      ? {
          choose: chooseInstance,
          typed: async (message: string) => {
            const { answer } = await inquirer.prompt([{ type: 'input', name: 'answer', message }]);
            return typeof answer === 'string' ? answer : '';
          },
        }
      : {}),
    create: (key, d) => createMigration({ ...key, kind: 'destroy', configSha256: '', details: d as unknown as Record<string, unknown> }),
    save: (record) => saveMigration(record),
    snapshot: async (record, d) => {
      const ctx = snapshotContext(project, record, log, options.snapshotTimeout);
      await takeSnapshot(ctx, d.instance.id, d.snapshotName!, record.snapshotIds[0], async (id) => {
        record.snapshotIds = [id];
        await saveMigration(record);
      });
    },
    deleteDnsRecord: async (r) => {
      const token = cloudflareToken();
      if (!token) throw new Error("TF_VAR_cloudflare_api_token is no longer set, so the DNS records can't be deleted. Set it and run --resume.");
      return deleteAddressRecord(token, r, fetchFn);
    },
    deleteSnapshot: (provider, id) => snapshotClientFor(provider, fetchFn).delete(id),
    forgetHost: (address) => removeFromKnownHosts(address),
    installSignals: (current) =>
      installRunSignals({
        onInterrupt: async (signal) => {
          log.event('interrupted', { signal });
          const record = current();
          console.error(chalk.yellow('\nInterrupted.'));
          if (record) console.error(chalk.yellow(`\`${resumeCommand(record.provider, details(record).instance.label)}\` continues from the interrupted phase.`));
          const outcome = await handleInterrupt({
            signal,
            record,
            save: saveMigration,
            release: async () => undefined,
            events,
            logDir: log.dir,
            forward: forwardFor(signal),
            timeoutMs: 60_000,
          });
          log.event('finish', { result: 'interrupted' });
          process.exit(outcome.exitCode);
        },
      }),
    log,
    events,
    today: () => new Date().toISOString().slice(0, 10),
  };
}
