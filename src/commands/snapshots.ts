/**
 * `boundary-cli snapshots <provider>`: list the snapshots in a provider account, and with `--delete`
 * delete one of them outright. Snapshots a stopped run may still need are refused; a finished
 * run that kept the deleted snapshot stops listing it, so its `--cleanup` doesn't try again.
 */
import chalk from 'chalk';
import inquirer from 'inquirer';
import type { Command } from 'commander';
import type { Provider } from '../types/index';
import { PROVIDER_NAMES } from '../providers/instances';
import { snapshotClientFor, type SnapshotClient, type SnapshotSummary } from '../providers/snapshots';
import { ACTIVE_MIGRATION_STATUSES, listSnapshotHolders, saveMigration, type MigrationRecord } from '../db/migration-records';
import { recordSnapshot } from '../cost/ledger-hooks';
import { EXIT } from '../utils/phase-runner';
import { errorMessage } from '../utils/migration-log';
import { emitJson } from '../utils/json-output';
import { inferProjectName } from '../utils/paths';
import { resolveProvider } from '../utils/provider-aliases';
import { PICK_PROVIDERS } from './archive-pick';
import { loadHostCredentials } from './archive-host';

export interface SnapshotsOptions {
  provider: Provider;
  /** `--delete`: true to pick from the list, or the snapshot's name or ID. */
  delete?: string | boolean | undefined;
  /** The snapshot's confirmation text instead of the prompt. */
  confirm?: string | undefined;
  json?: boolean | undefined;
}

/** A listed snapshot and the run that kept it, if one did. */
export interface SnapshotRow {
  snapshot: SnapshotSummary;
  keptBy: MigrationRecord | null;
}

/** Side effects, so tests can stand in for the provider and boundary.db. */
export interface SnapshotsIo {
  project: string;
  /** Null when the provider's credentials aren't set, or `clientError` says why there is none. */
  client: SnapshotClient | null;
  clientError?: string | undefined;
  /** Runs at this provider that hold a snapshot ID. */
  records(): Promise<MigrationRecord[]>;
  save(record: MigrationRecord): Promise<void>;
  /** Close the snapshot in the cost ledger, if it is open there. */
  closeInLedger(record: MigrationRecord | null, snapshotId: string): Promise<void>;
  /** Absent without a terminal. */
  choose?: ((rows: SnapshotRow[]) => Promise<SnapshotSummary>) | undefined;
  /** Absent without a terminal. */
  typed?: ((message: string) => Promise<string>) | undefined;
}

class Refusal extends Error {}

/** A DigitalOcean snapshot still pending in a run is held as `action:<action>:<droplet>:<name>`. */
function heldId(record: MigrationRecord, s: SnapshotSummary): string | undefined {
  return record.snapshotIds.find((id) => {
    if (id === s.id) return true;
    const pending = /^action:\d+:\d+:(.+)$/.exec(id);
    return pending !== null && s.name !== '' && pending[1] === s.name;
  });
}

export function snapshotRows(snapshots: SnapshotSummary[], records: MigrationRecord[]): SnapshotRow[] {
  return snapshots.map((snapshot) => ({ snapshot, keptBy: records.find((r) => heldId(r, snapshot) !== undefined) ?? null }));
}

function runLabel(r: MigrationRecord): string {
  return `${r.kind} run of ${r.environment} (${r.status})`;
}

/** Why the snapshot can't be deleted here, or null. */
export function deleteRefusal(row: SnapshotRow, provider: Provider): string | null {
  const r = row.keptBy;
  if (!r || !ACTIVE_MIGRATION_STATUSES.has(r.status)) return null;
  const resume = r.kind === 'destroy' ? `boundary-cli destroy ${provider} --resume` : r.kind === 'archive' ? 'boundary-cli archive --resume' : r.kind === 'restore' ? 'boundary-cli restore --resume' : 'boundary-cli migrate --resume';
  return `the ${runLabel(r)} still needs it; finish it with \`${resume}\` or roll it back first`;
}

function shortDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '-';
}

export function snapshotLine(row: SnapshotRow): string {
  const s = row.snapshot;
  const parts = [
    s.id,
    s.name || '(no name)',
    shortDate(s.createdAt),
    s.sizeGb === null ? '-' : `${s.sizeGb} GB`,
    ...(s.region ? [s.region] : []),
    ...(s.status ? [s.status] : []),
    ...(s.source ? [`of ${s.source}`] : []),
  ];
  return parts.join('  ') + (row.keptBy ? chalk.gray(`  kept by the ${runLabel(row.keptBy)}`) : '');
}

/** The text to type: the name when it names this snapshot alone, else the ID. */
export function confirmationText(s: SnapshotSummary, all: SnapshotSummary[]): string {
  return s.name && all.filter((o) => o.name === s.name).length === 1 ? s.name : s.id;
}

/** A snapshot by ID, else by name when one snapshot has it. */
export function findSnapshot(all: SnapshotSummary[], nameOrId: string, provider: string): SnapshotSummary {
  const byId = all.find((s) => s.id === nameOrId);
  if (byId) return byId;
  const named = all.filter((s) => s.name === nameOrId);
  if (named.length === 1) return named[0]!;
  if (named.length > 1) throw new Refusal(`${named.length} snapshots are named ${nameOrId} (${named.map((s) => s.id).join(', ')}); pass the ID.`);
  throw new Refusal(`No snapshot ${nameOrId} at ${provider}.`);
}

export function snapshotsDocument(project: string, provider: Provider, rows: SnapshotRow[]) {
  return {
    schemaVersion: 1 as const,
    command: 'snapshots' as const,
    project,
    provider,
    snapshots: rows.map((r) => ({
      ...r.snapshot,
      keptBy: r.keptBy ? { id: r.keptBy.id, kind: r.keptBy.kind, environment: r.keptBy.environment, status: r.keptBy.status } : null,
      refusal: deleteRefusal(r, provider),
    })),
  };
}

/** `snapshots --delete --json`: what was deleted and what changed in the run that kept it. */
export interface DeleteResult {
  schemaVersion: 1;
  command: 'snapshots';
  action: 'delete';
  project: string;
  provider: Provider;
  /** Null when the command was refused before a snapshot was found. */
  snapshot: SnapshotSummary | null;
  deleted: boolean;
  keptBy: { id: string; kind: string; environment: string; statusBefore: string; statusAfter: string; snapshotIdsLeft: number } | null;
  /** Why it was refused (exit 3). */
  refusal: string | null;
  /** Why the provider call failed (exit 1). */
  error: string | null;
  warnings: string[];
}

export function deleteResultDocument(p: {
  project: string;
  provider: Provider;
  snapshot: SnapshotSummary | null;
  deleted: boolean;
  keptBy: MigrationRecord | null;
  statusBefore: string | null;
  refusal: string | null;
  error: string | null;
  warnings: string[];
}): DeleteResult {
  const r = p.keptBy;
  return {
    schemaVersion: 1,
    command: 'snapshots',
    action: 'delete',
    project: p.project,
    provider: p.provider,
    snapshot: p.snapshot,
    deleted: p.deleted,
    keptBy: r
      ? { id: r.id, kind: r.kind, environment: r.environment, statusBefore: p.statusBefore ?? r.status, statusAfter: r.status, snapshotIdsLeft: r.snapshotIds.length }
      : null,
    refusal: p.refusal,
    error: p.error,
    warnings: p.warnings,
  };
}

/** List the provider's snapshots, or with `--delete` delete one after the typed confirmation. Returns the exit code. */
export async function runSnapshots(options: SnapshotsOptions, io: SnapshotsIo): Promise<number> {
  const name = PROVIDER_NAMES[options.provider] ?? options.provider;
  let chosen: SnapshotSummary | null = null;
  let row: SnapshotRow | null = null;
  let statusBefore: string | null = null;
  let deleted = false;
  const warnings: string[] = [];
  const result = (refusal: string | null, error: string | null): void => {
    if (!options.json || options.delete === undefined) return;
    emitJson(
      deleteResultDocument({ project: io.project, provider: options.provider, snapshot: chosen, deleted, keptBy: row?.keptBy ?? null, statusBefore, refusal, error, warnings }),
      { pretty: true }
    );
  };
  try {
    if (options.confirm !== undefined && options.delete === undefined) throw new Refusal('--confirm applies only with --delete.');
    if (!io.client) throw new Refusal(io.clientError ?? `No ${name} credentials were found (.env.${options.provider} or the shell).`);
    const all = await io.client.list();
    const rows = snapshotRows(all, await io.records());

    if (options.delete === undefined) {
      if (options.json) {
        emitJson(snapshotsDocument(io.project, options.provider, rows), { pretty: true });
      } else if (rows.length === 0) {
        console.log(`No snapshots at ${name}.`);
      } else {
        console.log(chalk.blue.bold(`${rows.length} snapshot${rows.length === 1 ? '' : 's'} at ${name}`));
        for (const r of rows) console.log(`  ${snapshotLine(r)}`);
        console.log(chalk.gray(`\nDelete one with \`boundary-cli snapshots ${options.provider} --delete [name or id]\`.`));
      }
      return EXIT.completed;
    }

    if (rows.length === 0) throw new Refusal(`No snapshots at ${name}.`);
    let picked: SnapshotSummary;
    if (typeof options.delete === 'string') picked = findSnapshot(all, options.delete, name);
    else if (io.choose) picked = await io.choose(rows);
    else throw new Refusal('Pass --delete <name or id> to delete without a terminal.');
    chosen = picked;
    row = rows.find((r) => r.snapshot.id === picked.id)!;
    statusBefore = row.keptBy?.status ?? null;
    const refusal = deleteRefusal(row, options.provider);
    if (refusal) throw new Refusal(`${picked.name || picked.id} can't be deleted: ${refusal}.`);

    console.log(chalk.blue.bold(`\nDelete snapshot at ${name}`));
    console.log(`  ${snapshotLine(row)}`);
    console.log(chalk.yellow('  It is deleted outright, with no copy kept, and cannot be restored from afterwards.'));
    if (row.keptBy) console.log(chalk.gray(`  The ${runLabel(row.keptBy)} kept it; that run stops listing it.`));
    const expected = confirmationText(picked, all);
    if (options.confirm !== undefined) {
      if (options.confirm !== expected) throw new Refusal(`--confirm ${options.confirm} does not match ${expected}; type ${expected} to delete it.`);
    } else {
      if (!io.typed) throw new Refusal(`Pass --confirm ${expected} to delete it without a terminal.`);
      if ((await io.typed(`Type ${expected} to delete it:`)).trim() !== expected) throw new Refusal('Cancelled; nothing was changed.');
    }

    await io.client.delete(picked.id);
    deleted = true;
    if (row.keptBy) {
      const r = row.keptBy;
      const held = heldId(r, picked);
      r.snapshotIds = r.snapshotIds.filter((id) => id !== held);
      // A finished destroy run has nothing else for --cleanup to do. Migrate and archive runs keep
      // their status: their --cleanup still has originals to delete, or the environment stays archived.
      if (r.kind === 'destroy' && r.status === 'completed' && r.snapshotIds.length === 0) r.status = 'cleaned_up';
      await io.save(r);
    }
    // The snapshot is gone and the record says so; a ledger that can't be updated is only reported.
    try {
      await io.closeInLedger(row.keptBy, picked.id);
    } catch (err) {
      const warning = `The snapshot was deleted, but the cost ledger wasn't updated: ${errorMessage(err)}.`;
      warnings.push(warning);
      console.error(chalk.yellow(warning));
    }
    console.log(chalk.green(`Deleted snapshot ${picked.name || picked.id} (${picked.id}).`));
    result(null, null);
    return EXIT.completed;
  } catch (err) {
    console.error(chalk.red(errorMessage(err)));
    const refused = err instanceof Refusal;
    result(refused ? errorMessage(err) : null, refused ? null : errorMessage(err));
    return refused ? EXIT.refused : EXIT.failed;
  }
}

async function chooseSnapshot(rows: SnapshotRow[], provider: Provider): Promise<SnapshotSummary> {
  const { picked } = await inquirer.prompt([
    {
      type: 'list',
      name: 'picked',
      message: 'Which snapshot do you want to delete?',
      pageSize: 20,
      choices: rows.map((r) => {
        const refusal = deleteRefusal(r, provider);
        return { name: snapshotLine(r), value: r.snapshot, disabled: refusal ?? false };
      }),
    },
  ]);
  return picked as SnapshotSummary;
}

export function defaultSnapshotsIo(options: SnapshotsOptions): SnapshotsIo {
  const project = inferProjectName();
  loadHostCredentials(project, options.provider);
  let client: SnapshotClient | null = null;
  let clientError: string | undefined;
  try {
    client = snapshotClientFor(options.provider);
  } catch (err) {
    clientError = errorMessage(err);
  }
  const tty = process.stdin.isTTY && !options.json;
  return {
    project,
    client,
    clientError,
    records: () => listSnapshotHolders(options.provider),
    save: saveMigration,
    closeInLedger: (r, id) =>
      recordSnapshot(
        { project: r?.project ?? project, environment: r?.environment ?? '', provider: options.provider },
        { remoteId: id, region: null, sizeGb: null },
        'deleted'
      ),
    ...(tty
      ? {
          choose: (rows: SnapshotRow[]) => chooseSnapshot(rows, options.provider),
          typed: async (message: string) => {
            const { answer } = await inquirer.prompt([{ type: 'input', name: 'answer', message }]);
            return typeof answer === 'string' ? answer : '';
          },
        }
      : {}),
  };
}

export function snapshotsCommand(program: Command): void {
  program
    .command('snapshots')
    .description('List the snapshots in a provider account, or delete one with --delete')
    .argument('<provider>', `Cloud provider: ${PICK_PROVIDERS.join(', ')}`)
    .option('--delete [name or id]', 'Delete a snapshot, picked from the list or named here; no copy is kept')
    .option('--confirm <name>', 'With --delete: the snapshot name (or ID) instead of the prompt')
    .option('--json', 'Print the list, or with --delete the result, as JSON on stdout')
    .action(async (providerArg: string, options: { delete?: string | boolean; confirm?: string; json?: boolean }) => {
      let provider: Provider;
      try {
        provider = resolveProvider(providerArg);
      } catch (err) {
        console.error(chalk.red(errorMessage(err)));
        process.exit(EXIT.refused);
      }
      if (!PICK_PROVIDERS.includes(provider)) {
        console.error(chalk.red(`Snapshots can be listed on ${PICK_PROVIDERS.join(', ')}.`));
        process.exit(EXIT.refused);
      }
      const opts: SnapshotsOptions = { provider, delete: options.delete, confirm: options.confirm, json: Boolean(options.json) };
      const code = await runSnapshots(opts, defaultSnapshotsIo(opts));
      if (code !== 0) process.exit(code);
    });
}
