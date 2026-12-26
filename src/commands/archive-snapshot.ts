/**
 * `boundary-cli archive <provider> --snapshot`: list a provider account's snapshots with what each
 * costs a month, boot the picked one on a temporary server behind a firewall that blocks outbound
 * traffic, archive it as `archive --host` does, delete the temporary resources on every exit, and
 * offer to delete the snapshot.
 */
import chalk from 'chalk';
import fs from 'fs';
import os from 'os';
import path from 'path';
import inquirer from 'inquirer';
import type { Provider } from '../types/index';
import { RunRefusal, COMPLETED, EXIT, type RunOutcome } from '../utils/phase-runner';
import { PROVIDER_NAMES } from '../providers/instances';
import {
  SNAPSHOT_PROVIDERS,
  snapshotSourceClientFor,
  type Leftover,
  type ServerPlan,
  type SnapshotSourceClient,
  type SnapshotSummary,
} from '../providers/snapshot-source';
import { emitJson, isJsonMode } from '../utils/json-output';
import { refusedHostPlan } from '../utils/archive-plan-json';
import { emitSnapshotRunEnd, leftoverJson, newSnapshotRunReport, type LeftoverJson, type SnapshotRunReport } from '../utils/snapshot-run-json';
import { errorMessage } from '../utils/migration-log';
import { resolveIdentity } from '../utils/ssh-target';
import { inferProjectName } from '../utils/paths';
import { installRunSignals } from '../utils/run-signals';
import { newRunId, resourceName, runIdOf, orphaned, writeRunFile, removeRunFile, runsDir } from '../utils/snapshot-runs';
import { hostArchivedFrom, hostArchivedSnapshots, keptSnapshots, listEnvironmentMigrations, type MigrationRecord } from '../db/migration-records';
import { loadCatalog } from '../cost/catalog';
import { openBillingStore } from '../cost/billing-store';
import { resolveKey } from '../cost/accounts';
import { recordSnapshot } from '../cost/ledger-hooks';
import { environmentNameFromLabel, snapshotConflict, SSH_WAIT_MS, defaultHostKeyDeps, waitForSsh } from './archive-pick';
// archive-host imports archive.ts, which imports archive-pick: use these inside functions only.
import { sshExec } from '../utils/ssh-remote';
import { runHostArchive, loadHostCredentials, formatBytes, type HostArchiveOptions, type HostArchiveDetails } from './archive-host';

const GB = 1024 ** 3;

export interface SnapshotPickOptions
  extends Omit<
    HostArchiveOptions,
    'host' | 'environment' | 'only' | 'provider' | 'destroy' | 'destroyVolumes' | 'skipSnapshot' | 'poweredOn' | 'sourceSnapshot' | 'onInterruptExit'
  > {
  provider: Provider;
  /** true: show the list. */
  snapshot?: string | true | undefined;
  name?: string | undefined;
  createInstance?: boolean | undefined;
  deleteSnapshot?: boolean | undefined;
  allowOutbound?: boolean | undefined;
}

export interface SnapshotRow {
  snapshot: SnapshotSummary;
  monthlyCost: number | null;
  disabled: string | null;
}

export interface SnapshotPickIo {
  /** Null when the provider's credentials aren't set. */
  client: SnapshotSourceClient | null;
  /** Monthly price of a GB of snapshot storage, or null when the catalog has none. */
  monthlyRate(provider: Provider, region: string | null): Promise<number | null>;
  /** Snapshot IDs this workspace's archive/migration records keep, to `<environment>`. */
  keptSnapshots(): Promise<Map<string, string>>;
  /** Source snapshot ID to archive id, for completed snapshot archives in this project. */
  archivedSnapshots(): Promise<Map<string, string>>;
  environmentArchived(name: string): Promise<string | null>;
  publicKey(): Promise<string>;
  runsDir: string;
  /** `hetzner_location` or `vultr_region` from the environment. */
  defaultRegion(): string | null;
  /** The next five are absent without a terminal. */
  choose?: ((rows: SnapshotRow[], totalMonthly: number | null) => Promise<SnapshotSummary>) | undefined;
  confirmCreate?: ((text: string) => Promise<boolean>) | undefined;
  confirmSweep?: ((leftovers: Leftover[]) => Promise<boolean>) | undefined;
  confirmDelete?: ((text: string) => Promise<boolean>) | undefined;
  /** Throws with the last SSH error once the wait is over. */
  waitForSsh(address: string, timeoutMs: number): Promise<void>;
  /** Whether the server can open a TCP connection to the internet; throws when SSH fails. */
  outboundOpen(address: string): Promise<boolean>;
  /** Waits between outbound checks; setTimeout by default. */
  pause?: ((ms: number) => Promise<void>) | undefined;
  runHost(options: HostArchiveOptions): Promise<RunOutcome>;
  /** The completed record runHost wrote, for its details. */
  latestRecord(environment: string): Promise<MigrationRecord | null>;
}

function refused(message: string): RunOutcome {
  return { status: 'refused', phase: null, message, resumable: false, appRestarted: false, exitCode: EXIT.refused };
}

function failed(message: string): RunOutcome {
  return { status: 'failed', phase: null, message, resumable: false, appRestarted: false, exitCode: EXIT.failed };
}

const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** Rows sorted by monthly cost, highest first and unknown last, each with why it can't be picked. */
export function snapshotRows(
  list: SnapshotSummary[],
  ctx: { kept: Map<string, string>; archived: Map<string, string>; rate: (s: SnapshotSummary) => number | null }
): SnapshotRow[] {
  const rows = list.map((snapshot): SnapshotRow => {
    const keptBy = ctx.kept.get(snapshot.id);
    let disabled: string | null = null;
    if (keptBy) disabled = `kept by an archive of ${keptBy}; use \`boundary-cli archive ${keptBy} --cleanup\``;
    else if (ctx.archived.has(snapshot.id)) disabled = `archived as ${ctx.archived.get(snapshot.id)}`;
    else if (!snapshot.available) disabled = snapshot.providerState;
    return { snapshot, monthlyCost: ctx.rate(snapshot), disabled };
  });
  return rows.sort((a, b) => (b.monthlyCost ?? -1) - (a.monthlyCost ?? -1));
}

function rowLine(r: SnapshotRow): string {
  const s = r.snapshot;
  const cost = r.monthlyCost === null ? 'unknown' : `${dollars(r.monthlyCost)}/month`;
  const line = [s.name, s.id, s.regions.join(',') || 'any region', formatBytes(s.bytes), cost, s.createdAt?.slice(0, 10) ?? '-'].join('  ');
  return r.disabled ? `${line}  ${chalk.gray(`(${r.disabled})`)}` : line;
}

/** What the archive holds and what it doesn't, then the question. The last line is the question. */
export function deletePromptText(d: HostArchiveDetails, s: SnapshotSummary, monthly: number | null): string {
  const lines: string[] = ['The archive holds:'];
  for (const e of d.entries) {
    lines.push(e.wholeFilesystem ? `  the whole filesystem (${formatBytes(e.bytes)}), without other mounts, swap files and /tmp` : `  ${e.source} (${formatBytes(e.bytes)})`);
  }
  if (d.notArchived.length > 0) {
    lines.push("It doesn't hold:");
    for (const n of d.notArchived) lines.push(`  ${n.source} (${formatBytes(n.bytes)}): ${n.reason}`);
  }
  const cost = monthly === null ? 'It bills every month' : `It costs ${dollars(monthly)} a month`;
  lines.push(`Delete snapshot ${s.name}? ${cost} and can't be undone. The archive is in ${d.storePath}.`);
  return lines.join('\n');
}

const DELETE_COMMANDS: Record<string, Record<Leftover['kind'] | 'snapshot', string>> = {
  digitalocean: {
    server: 'doctl compute droplet delete',
    firewall: 'doctl compute firewall delete',
    sshKey: 'doctl compute ssh-key delete',
    snapshot: 'doctl compute snapshot delete',
  },
  hetzner: { server: 'hcloud server delete', firewall: 'hcloud firewall delete', sshKey: 'hcloud ssh-key delete', snapshot: 'hcloud image delete' },
};
const VULTR_PATHS: Record<Leftover['kind'] | 'snapshot', string> = { server: 'instances', firewall: 'firewalls', sshKey: 'ssh-keys', snapshot: 'snapshots' };

/** The command that deletes a resource by hand. */
export function deleteCommand(provider: Provider, kind: Leftover['kind'] | 'snapshot', id: string): string {
  if (provider === 'vultr') return `curl -X DELETE -H "Authorization: Bearer $VULTR_API_KEY" https://api.vultr.com/v2/${VULTR_PATHS[kind]}/${id}`;
  return `${DELETE_COMMANDS[provider]?.[kind] ?? `delete ${kind}`} ${id}`;
}

const KIND_LABEL: Record<Leftover['kind'], string> = { server: 'server', firewall: 'firewall', sshKey: 'SSH key' };

function deleteOne(client: SnapshotSourceClient, l: Leftover): Promise<void> {
  return l.kind === 'server' ? client.deleteServer(l.id) : l.kind === 'firewall' ? client.deleteFirewall(l.id) : client.deleteSshKey(l.id);
}

/** Delete in server, firewall, key order, each attempted even when an earlier one failed. Returns what is left. */
async function deleteAll(client: SnapshotSourceClient, resources: Leftover[]): Promise<Leftover[]> {
  const left: Leftover[] = [];
  for (const kind of ['server', 'firewall', 'sshKey'] as const) {
    for (const r of resources.filter((x) => x.kind === kind)) {
      try {
        await deleteOne(client, r);
      } catch (err) {
        console.error(chalk.red(`  Couldn't delete the ${KIND_LABEL[kind]} ${r.name} (${r.id}): ${errorMessage(err)}`));
        left.push(r);
      }
    }
  }
  return left;
}

/** Only a server bills; a firewall or an SSH key just stays in the account. */
function printLeft(provider: Provider, left: Leftover[]): void {
  for (const r of left) {
    const state = r.kind === 'server' ? 'is still billing' : 'is still there';
    console.error(chalk.red(`  The ${KIND_LABEL[r.kind]} ${r.name} (${r.id}) ${state}. Delete it with: ${deleteCommand(provider, r.kind, r.id)}`));
  }
}

const REGION_VARIABLE: Partial<Record<Provider, string>> = { hetzner: 'hetzner_location', vultr: 'vultr_region' };

/** Regions to try, the default first when the snapshot allows it. An empty list for a snapshot usable anywhere is the default alone. */
function regionCandidates(s: SnapshotSummary, def: string | null): string[] {
  if (s.regions.length === 0) return def ? [def] : [];
  return def && s.regions.includes(def) ? [def, ...s.regions.filter((r) => r !== def)] : s.regions;
}

/**
 * A script for images that run cloud-init: it appends the key to root's authorized_keys and turns
 * on root login with a key, which some images turn off (a 2015 Ubuntu 14.04 snapshot had
 * `PermitRootLogin no`). The server is deleted after the run, so its sshd config doesn't matter.
 * Every `PermitRootLogin` line is rewritten, drop-ins included; with none, one goes first in
 * sshd_config, where a `Match` block can't capture it. `without-password` is the spelling every
 * OpenSSH version accepts.
 */
export function userData(publicKey: string): string {
  const key = publicKey.trim().replace(/'/g, "'\\''");
  return [
    '#!/bin/sh',
    'mkdir -p /root/.ssh',
    'chmod 700 /root/.ssh',
    `echo '${key}' >> /root/.ssh/authorized_keys`,
    'chmod 600 /root/.ssh/authorized_keys',
    'c=/etc/ssh/sshd_config',
    'for f in "$c" /etc/ssh/sshd_config.d/*.conf; do',
    '  [ -f "$f" ] && sed -i -E \'s/^[[:space:]]*[Pp][Ee][Rr][Mm][Ii][Tt][Rr][Oo][Oo][Tt][Ll][Oo][Gg][Ii][Nn][[:space:]].*/PermitRootLogin without-password/\' "$f"',
    'done',
    'if [ -f "$c" ] && ! grep -qiE \'^[[:space:]]*PermitRootLogin[[:space:]]\' "$c"; then',
    '  { echo \'PermitRootLogin without-password\'; cat "$c"; } > "$c.boundary" && cat "$c.boundary" > "$c" && rm -f "$c.boundary"',
    'fi',
    '{ service ssh restart || systemctl restart ssh || systemctl restart sshd || service sshd restart || rc-service sshd restart; } >/dev/null 2>&1',
    '',
  ].join('\n');
}

function findSnapshot(list: SnapshotSummary[], nameOrId: string): SnapshotSummary {
  const byId = list.find((s) => s.id === nameOrId);
  if (byId) return byId;
  const byName = list.filter((s) => s.name === nameOrId);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new RunRefusal(`${nameOrId} matches ${byName.length} snapshots: ${byName.map((s) => s.id).join(', ')}. Pass --snapshot <id>.`);
  }
  throw new RunRefusal(`No snapshot has the ID or name ${nameOrId}. Run without a value to list them.`);
}

/**
 * Pick a snapshot, boot it on a temporary server, archive it through `runHostArchive`, delete what
 * the run created, and offer to delete the snapshot.
 */
export async function runSnapshotArchive(options: SnapshotPickOptions, io?: SnapshotPickIo): Promise<RunOutcome> {
  const report = newSnapshotRunReport();
  let ended = false;
  /**
   * Print the run's last JSON once: a refused plan for a dry run, else the run.end. A process exit can
   * come first. Null marks it printed without printing, once the host archive has printed a dry run's plan.
   */
  const end = (outcome: RunOutcome | null): void => {
    if (ended) return;
    ended = true;
    if (!outcome) return;
    if (!options.dryRun) emitSnapshotRunEnd(outcome, report);
    else if (outcome.status !== 'completed' && isJsonMode()) {
      emitJson(options.snapshot === true ? snapshotListDocument(options.provider, [], [], [outcome.message]) : refusedSnapshotPlan(options, report, outcome.message), { pretty: true });
    }
  };
  let outcome: RunOutcome;
  try {
    outcome = await archiveSnapshot(options, io ?? defaultSnapshotPickIo(options), report, end);
  } catch (err) {
    // An error before anything was created is a refusal, as an error while planning is for other archive runs.
    outcome = err instanceof RunRefusal || !report.temporaryServer ? refused(errorMessage(err)) : failed(errorMessage(err));
  }
  end(outcome);
  return outcome;
}

/** `--snapshot --json --dry-run` without a value: the account's snapshots and what earlier killed runs left. */
function snapshotListDocument(provider: Provider, rows: SnapshotRow[], earlierRunLeftovers: LeftoverJson[], refusals: string[]) {
  return {
    schemaVersion: 1 as const,
    command: 'archive' as const,
    provider,
    snapshots: rows.map((r) => ({
      id: r.snapshot.id,
      name: r.snapshot.name,
      regions: r.snapshot.regions,
      bytes: r.snapshot.bytes,
      minDiskGb: r.snapshot.minDiskGb,
      monthlyCost: r.monthlyCost,
      createdAt: r.snapshot.createdAt,
      disabled: r.disabled,
    })),
    earlierRunLeftovers,
    refusals,
  };
}

/** A dry run refused before the host archive planned: the plan document with only the refusal and what the run knew. */
function refusedSnapshotPlan(options: SnapshotPickOptions, report: SnapshotRunReport, message: string) {
  const s = report.sourceSnapshot;
  return refusedHostPlan({ project: inferProjectName(), environment: options.name ?? '', provider: options.provider }, message, {
    sourceSnapshot: s ? { provider: s.provider, id: s.id, name: s.name } : null,
    temporaryServer: report.temporaryServer,
    earlierRunLeftovers: report.earlierRunLeftovers,
  });
}

async function archiveSnapshot(
  options: SnapshotPickOptions,
  io: SnapshotPickIo,
  report: SnapshotRunReport,
  end: (outcome: RunOutcome | null) => void
): Promise<RunOutcome> {
  const provider = options.provider;
  const providerName = PROVIDER_NAMES[provider] ?? provider;
  const terminal = Boolean(io.choose || io.confirmCreate || io.confirmDelete || io.confirmSweep);
  const explicitPaths = (options.paths?.length ?? 0) > 0 || (options.extraPaths?.length ?? 0) > 0;

  const conflict = snapshotConflict({ ...options, delete: options.deleteArchive });
  if (conflict) return refused(conflict);
  if (!SNAPSHOT_PROVIDERS.includes(provider)) return refused('Archiving a snapshot works on DigitalOcean, Hetzner and Vultr so far.');
  if (provider === 'vultr' && !options.allowOutbound) {
    return refused(
      "Vultr's firewall groups filter inbound traffic only, so the snapshot's software can reach the internet during the run " +
        '(it could send mail, alerts or webhooks). Add --allow-outbound to boot it anyway.'
    );
  }
  if (options.wholeFilesystem === true && explicitPaths) return refused("--whole-filesystem can't be combined with --path or --extra-path.");
  if (options.deleteSnapshot && !terminal && options.acceptProposed && options.wholeFilesystem !== true && !explicitPaths) {
    return refused("--delete-snapshot needs --whole-filesystem or paths named with --path: a proposal can miss data, and deleting the snapshot can't be undone.");
  }
  if (!options.dryRun && !terminal && options.wholeFilesystem !== true && !explicitPaths && !options.acceptProposed) {
    return refused('Pass --whole-filesystem, --path or --accept-proposed to choose what to archive without a terminal.');
  }
  if (!io.client) return refused(`No ${providerName} credentials were found (.env.${provider} or the shell).`);
  const client = io.client;

  const earlierRunLeftovers = (await sweep(client, provider, io, terminal)).map(leftoverJson);
  report.earlierRunLeftovers = earlierRunLeftovers;

  const list = await client.listSnapshots();
  const regionOf = (s: SnapshotSummary): string | null => s.regions[0] ?? io.defaultRegion();
  const rates = new Map<string, number | null>();
  for (const s of list) {
    const region = regionOf(s);
    const key = region ?? '';
    if (!rates.has(key)) rates.set(key, await io.monthlyRate(provider, region));
  }
  const rate = (s: SnapshotSummary): number | null => {
    const perGb = rates.get(regionOf(s) ?? '');
    return perGb === null || perGb === undefined ? null : perGb * (s.bytes / GB);
  };
  const rows = snapshotRows(list, { kept: await io.keptSnapshots(), archived: await io.archivedSnapshots(), rate });

  const wanted = options.snapshot === true ? undefined : options.snapshot;
  let chosen: SnapshotSummary;
  if (wanted) {
    chosen = findSnapshot(list, wanted);
  } else if (options.json && options.dryRun) {
    emitJson(snapshotListDocument(provider, rows, earlierRunLeftovers, []), { pretty: true });
    return COMPLETED;
  } else if (io.choose) {
    if (rows.every((r) => r.disabled)) return refused(`No ${providerName} snapshot can be picked here.`);
    const known = rows.filter((r) => r.monthlyCost !== null);
    chosen = await io.choose(rows, known.length > 0 ? known.reduce((sum, r) => sum + r.monthlyCost!, 0) : null);
  } else {
    return refused('Pass --snapshot <name or id> to pick without a terminal.');
  }
  report.sourceSnapshot = { provider, id: chosen.id, name: chosen.name, archiveId: null, deleted: false, error: null };
  const row = rows.find((r) => r.snapshot.id === chosen.id)!;
  if (row.disabled) return refused(`${chosen.name} can't be picked: ${row.disabled}.`);
  const monthly = row.monthlyCost;

  if (options.confirm === undefined && !terminal && !options.dryRun) {
    return refused(`Pass --confirm ${chosen.name} to archive it, and then delete its temporary server, without a terminal.`);
  }
  if (options.confirm !== undefined && options.confirm !== chosen.name) {
    return refused(`--confirm ${options.confirm} does not match ${chosen.name}; type ${chosen.name} to archive it.`);
  }
  const environment = options.name ?? (environmentNameFromLabel(chosen.name) || `snapshot-${chosen.id.slice(0, 8)}`);
  const already = await io.environmentArchived(environment);
  if (already) return refused(`\`${environment}\` is already archived as ${already}. Pick another name with --name.`);

  let region: string | null = null;
  let plan: ServerPlan | null = null;
  let def = io.defaultRegion();
  if (!def && chosen.regions.length === 0 && client.firstRegion) {
    try {
      def = await client.firstRegion();
    } catch (err) {
      const variable = REGION_VARIABLE[provider] ?? 'a region variable';
      return refused(`Couldn't read the ${providerName} region list: ${errorMessage(err)}. Set ${variable} in .env.${provider} to choose a region.`);
    }
  }
  const candidates = regionCandidates(chosen, def);
  if (candidates.length === 0) {
    const variable = REGION_VARIABLE[provider];
    return refused(
      variable
        ? `${chosen.name} can boot in any ${providerName} region. Set ${variable} in .env.${provider} to choose one.`
        : `${providerName} lists no region for ${chosen.name}.`
    );
  }
  for (const candidate of candidates) {
    plan = await client.cheapestPlan(chosen, candidate);
    if (plan) {
      region = candidate;
      break;
    }
  }
  if (!plan || !region) {
    return refused(`No ${providerName} server plan has a disk of at least ${chosen.minDiskGb} GB in ${candidates.join(', ')}, which ${chosen.name} needs.`);
  }

  const price = plan.hourly === null ? '' : ` ($${plan.hourly} an hour)`;
  const question =
    `Create a temporary ${plan.slug} server in ${plan.region} from ${chosen.name}${price}? It is deleted when the run ends.` +
    (options.dryRun ? ' The dry run creates it too, to read sizes, and deletes it after the plan: a few cents.' : '');
  if (io.confirmCreate && !options.createInstance) {
    if (!(await io.confirmCreate(question))) return refused('Nothing was created.');
  } else if (options.createInstance) {
    console.error(chalk.gray(`  ${question}`));
  } else {
    return refused(`${question} Add --create-instance to create it without a terminal.`);
  }

  const publicKey = await io.publicKey();
  return await runOnTemporaryServer({ options, io, client, chosen, plan, environment, publicKey, monthly, terminal, report, end, earlierRunLeftovers });
}

/** Offer to delete what an earlier run that was killed left behind, or print it without a terminal. Returns what is still there. */
async function sweep(client: SnapshotSourceClient, provider: Provider, io: SnapshotPickIo, terminal: boolean): Promise<Leftover[]> {
  const orphans = orphaned(await client.listLeftovers(), io.runsDir);
  if (orphans.length === 0) return [];
  console.error(chalk.yellow('An earlier snapshot run left these resources, which bill until deleted:'));
  for (const l of orphans) console.error(`  ${KIND_LABEL[l.kind]} ${l.name} (${l.id}): ${deleteCommand(provider, l.kind, l.id)}`);
  if (!terminal || !io.confirmSweep) return orphans;
  if (!(await io.confirmSweep(orphans))) return orphans;
  const left = await deleteAll(client, orphans);
  printLeft(provider, left);
  // A run file is only worth keeping while some resource of its run is left.
  for (const runId of new Set(orphans.map((l) => runIdOf(l.name)))) {
    if (runId && !left.some((l) => runIdOf(l.name) === runId)) removeRunFile(io.runsDir, runId);
  }
  return left;
}

async function runOnTemporaryServer(p: {
  options: SnapshotPickOptions;
  io: SnapshotPickIo;
  client: SnapshotSourceClient;
  chosen: SnapshotSummary;
  plan: ServerPlan;
  environment: string;
  publicKey: string;
  monthly: number | null;
  terminal: boolean;
  report: SnapshotRunReport;
  end: (outcome: RunOutcome | null) => void;
  earlierRunLeftovers: LeftoverJson[];
}): Promise<RunOutcome> {
  const { options, io, client, chosen, plan, environment, report, end } = p;
  const provider = options.provider;
  const runId = newRunId();
  const name = resourceName(runId);
  const resources: Leftover[] = [];
  const startedAt = new Date().toISOString();
  const saveRun = (): void => writeRunFile(io.runsDir, { runId, pid: process.pid, provider, startedAt, resources });

  let closing = false;
  let pending: Promise<unknown> = Promise.resolve();
  /** One create call at a time, so a cleanup that starts mid-call waits for it and sees what it made. */
  const step = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (closing) throw new Error('interrupted');
    const call = fn();
    pending = call.then(() => undefined, () => undefined);
    return call;
  };
  const add = (kind: Leftover['kind'], id: string): void => {
    // The run reports a temporary server from the first resource it creates for it.
    report.temporaryServer ??= { provider, id: null, name, plan: plan.slug, region: plan.region, hourly: plan.hourly };
    if (!resources.some((r) => r.kind === kind && r.id === id)) resources.push({ kind, id, name });
    // After cleanup has started the run file is cleanup's to remove; the resource is still deleted.
    if (!closing) saveRun();
  };

  let cleanupRun: Promise<Leftover[]> | null = null;
  /** Deletes what this run created, once. Resolves to what is still there. */
  const cleanup = (): Promise<Leftover[]> => (cleanupRun ??= (async () => {
    closing = true;
    await pending;
    // The create call's own continuation (add) runs a few microtasks after it settles.
    await new Promise<void>((r) => setImmediate(r));
    try {
      // A create call that failed after the provider made the resource leaves no id; its name finds it.
      for (const l of await client.listLeftovers()) {
        if (l.name === name && !resources.some((r) => r.kind === l.kind && r.id === l.id)) resources.push(l);
      }
    } catch {
      // The sweep on the next run still finds it by the name prefix.
    }
    const left = await deleteAll(client, resources);
    report.leftovers = left;
    if (left.length === 0) {
      removeRunFile(io.runsDir, runId);
      const kinds = (['server', 'firewall', 'sshKey'] as const).filter((k) => resources.some((r) => r.kind === k)).map((k) => KIND_LABEL[k]);
      if (kinds.length > 0) console.log(chalk.gray(`  Deleted the temporary ${kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : kinds[0]}.`));
    }
    else printLeft(provider, left);
    return left;
  })());

  let removeSignals: (() => void) | null = null;
  const startSignals = (): void => {
    if (removeSignals) return;
    removeSignals = installRunSignals({
      onInterrupt: async (signal) => {
        console.error(chalk.yellow('\nInterrupted. Deleting the temporary server, firewall and SSH key.'));
        try {
          await cleanup();
        } catch (err) {
          console.error(chalk.red(`  Cleanup failed: ${errorMessage(err)}`));
        }
        const exitCode = signal === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM;
        const message = `Interrupted by ${signal}`;
        end(options.dryRun ? refused(message) : { status: 'interrupted', phase: null, message, resumable: false, appRestarted: false, exitCode });
        process.exit(exitCode);
      },
    });
  };
  const stopSignals = (): void => {
    removeSignals?.();
    removeSignals = null;
  };
  // Held from before the first create to the end, except while the host run has its own handler.
  startSignals();
  try {
    // The run file exists before anything does, so another session's sweep never takes a live run for an orphan.
    saveRun();
  } catch (err) {
    stopSignals();
    return failed(`Couldn't write the run file in ${io.runsDir}: ${errorMessage(err)}. Nothing was created.`);
  }

  let outcome: RunOutcome;
  try {
    outcome = await createAndArchive();
  } catch (err) {
    outcome = err instanceof RunRefusal ? refused(err.message) : failed(errorMessage(err));
  } finally {
    startSignals();
  }
  try {
    let left: Leftover[] = [];
    try {
      left = await cleanup();
    } catch (err) {
      outcome = failed(`${outcome.message} Deleting the temporary resources failed: ${errorMessage(err)}.`);
    }
    const archived = outcome.status === 'completed';
    if (left.length > 0) {
      const names = left.map((r) => `${KIND_LABEL[r.kind]} ${r.id}`).join(', ');
      const billing = left.some((r) => r.kind === 'server');
      const tail = `the ${names} couldn't be deleted${billing ? ' and still bills' : ''}.`;
      // A host failure is already on screen; repeating it here would print it twice.
      const head = archived ? 'The archive completed, but' : outcome.reported ? 'The archive failed, and' : `${outcome.message} Also,`;
      outcome = failed(`${head} ${tail}`);
    }
    // A firewall or SSH key left behind doesn't bill, so it doesn't keep the snapshot from being offered for deletion.
    // The outcome stays failed, so the exit status reports the leftover.
    if (!archived || options.dryRun || left.some((r) => r.kind === 'server')) return outcome;
    return await offerSnapshotDelete(p, outcome);
  } finally {
    stopSignals();
  }

  async function createAndArchive(): Promise<RunOutcome> {
    const sshKeyId = await step(() => client.createSshKey(name, p.publicKey));
    // A key the account already had isn't this run's: it is never put in the resource list, so it is never deleted.
    if (!client.reusedSshKeyIds?.has(sshKeyId)) add('sshKey', sshKeyId);
    const firewallId = await step(() => client.createFirewall(name));
    if (firewallId) add('firewall', firewallId);
    const server = await step(() => client.createServer({ name, snapshot: chosen, plan, sshKeyId, firewallId, userData: userData(p.publicKey) }));
    add('server', server.id);
    report.temporaryServer = { ...report.temporaryServer!, id: server.id };
    const address = server.addresses[0] ?? (await step(() => client.serverAddress(server.id)));
    if (!address) return failed(`${name} has no public address.`);
    try {
      await io.waitForSsh(address, SSH_WAIT_MS);
    } catch (err) {
      return failed(`SSH as root to ${address} failed: ${errorMessage(err)}. The image may not run cloud-init, or may not allow root login.`);
    }
    if (!options.allowOutbound) {
      const blocked = await waitForOutboundBlocked(io, address);
      if (blocked !== true) return failed(blocked);
    }
    // A signal that arrived during the checks has started cleanup; the host run must not start on that server.
    if (closing) throw new Error('interrupted');
    // The host run installs its own handler.
    stopSignals();
    const { snapshot: _s, name: _n, createInstance: _c, deleteSnapshot: _d, allowOutbound: _a, provider: _p, ...rest } = options;
    const ask = p.terminal && options.wholeFilesystem !== true;
    const hostOutcome = await io.runHost({
      ...rest,
      host: `root@${address}`,
      environment,
      provider,
      only: provider,
      destroy: true,
      skipSnapshot: true,
      // The temporary server exists only to be copied, so stopping its databases costs nothing.
      stopServices: true,
      ...(options.wholeFilesystem === true ? { wholeFilesystem: true } : ask ? { wholeFilesystem: 'ask' as const } : {}),
      sourceSnapshot: { provider, id: chosen.id, name: chosen.name },
      temporaryServer: report.temporaryServer!,
      earlierRunLeftovers: p.earlierRunLeftovers,
      // Its handlers are gone before it releases the lock; this run's own take over from there.
      onSignalsReleased: startSignals,
      onInterruptExit: async (interrupted) => {
        report.logDir = interrupted.logDir ?? null;
        try {
          await cleanup();
        } catch (err) {
          console.error(chalk.red(`  Cleanup failed: ${errorMessage(err)}`));
        }
        end(interrupted);
      },
    });
    report.logDir = hostOutcome.logDir ?? null;
    // A dry run's host archive printed the plan, or its refusal; nothing more goes to stdout.
    if (options.dryRun) end(null);
    if (hostOutcome.archiveId && report.sourceSnapshot) report.sourceSnapshot.archiveId = hostOutcome.archiveId;
    // The host run prints its own failure; the command shouldn't print it again.
    return hostOutcome.exitCode === 0 ? hostOutcome : { ...hostOutcome, reported: true };
  }
}

const OUTBOUND_WAIT_MS = 5 * 60_000;
const OUTBOUND_POLL_MS = 10_000;

/**
 * A provider can apply the firewall after the server is up: DigitalOcean applied it during the copy in a
 * smoke run, which let traffic out and then dropped the copy's connection. So the archive starts only once
 * the server itself can't reach the internet. True when blocked, else why not.
 */
export async function waitForOutboundBlocked(io: Pick<SnapshotPickIo, 'outboundOpen' | 'pause'>, address: string): Promise<true | string> {
  const pause = io.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last = 'outbound traffic was still open';
  let said = false;
  for (let waited = 0; ; waited += OUTBOUND_POLL_MS) {
    try {
      if (!(await io.outboundOpen(address))) return true;
      last = 'outbound traffic was still open';
    } catch (err) {
      last = `the check over SSH failed: ${errorMessage(err)}`;
    }
    if (waited >= OUTBOUND_WAIT_MS) break;
    if (!said) console.log(chalk.gray(`  Waiting for the firewall to block outbound traffic from ${address}.`));
    said = true;
    await pause(OUTBOUND_POLL_MS);
  }
  return `The firewall didn't block outbound traffic from ${address} within 5 minutes (${last}). Nothing was archived.`;
}

/** After a completed archive: say what it holds, then delete the snapshot on a yes or `--delete-snapshot`. */
async function offerSnapshotDelete(
  p: { options: SnapshotPickOptions; io: SnapshotPickIo; client: SnapshotSourceClient; chosen: SnapshotSummary; plan: ServerPlan; environment: string; monthly: number | null; terminal: boolean; report: SnapshotRunReport },
  outcome: RunOutcome
): Promise<RunOutcome> {
  const { options, io, client, chosen, environment, monthly } = p;
  const provider = options.provider;
  const keep = (): void => {
    const cost = monthly === null ? '' : ` It costs ${dollars(monthly)} a month.`;
    console.log(`Snapshot ${chosen.name} is kept.${cost} Delete it later with: ${deleteCommand(provider, 'snapshot', chosen.id)}`);
  };
  const record = await io.latestRecord(environment);
  if (!record) {
    console.error(chalk.yellow(`Couldn't read the archive record for ${environment}, so ${chosen.name} is kept.`));
    keep();
    return outcome;
  }
  const lines = deletePromptText(record.details as unknown as HostArchiveDetails, chosen, monthly).split('\n');
  const question = lines.pop()!;
  for (const line of lines) console.log(line);
  let yes = Boolean(options.deleteSnapshot);
  if (yes || !io.confirmDelete) console.log(question);
  if (!yes && io.confirmDelete) yes = await io.confirmDelete(question);
  if (!yes) {
    keep();
    return outcome;
  }
  try {
    await client.deleteSnapshot(chosen.id);
  } catch (err) {
    keep();
    if (p.report.sourceSnapshot) p.report.sourceSnapshot.error = errorMessage(err);
    return failed(`The archive completed, but deleting snapshot ${chosen.name} failed: ${errorMessage(err)}. It is kept.`);
  }
  if (p.report.sourceSnapshot) p.report.sourceSnapshot.deleted = true;
  console.log(chalk.green(`Deleted snapshot ${chosen.name}.`));
  try {
    await recordSnapshot(
      { project: inferProjectName(), environment, provider },
      { remoteId: chosen.id, region: chosen.regions[0] ?? p.plan.region, sizeGb: Math.ceil(chosen.bytes / GB) },
      'deleted'
    );
  } catch (err) {
    console.error(chalk.yellow(`The snapshot was deleted, but the cost ledger wasn't updated: ${errorMessage(err)}.`));
  }
  return outcome;
}

async function chooseSnapshot(rows: SnapshotRow[], total: number | null): Promise<SnapshotSummary> {
  const totalLine = total === null ? '' : ` All of them cost ${dollars(total)} a month.`;
  const { picked } = await inquirer.prompt([
    {
      type: 'list',
      name: 'picked',
      message: `Which snapshot do you want to archive?${totalLine}`,
      pageSize: 20,
      choices: rows.map((r) => ({ name: rowLine({ ...r, disabled: null }), value: r.snapshot, disabled: r.disabled ?? false })),
    },
  ]);
  return picked as SnapshotSummary;
}

async function confirmYes(message: string): Promise<boolean> {
  const { yes } = await inquirer.prompt([{ type: 'confirm', name: 'yes', default: false, message }]);
  return Boolean(yes);
}

/** The public key of the identity the run uses, else the first default key in ~/.ssh. */
function readPublicKey(identity: string | undefined): string {
  const candidates = identity
    ? [`${identity}.pub`]
    : ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub'].map((f) => path.join(os.homedir(), '.ssh', f));
  for (const file of candidates) if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  throw new RunRefusal(`No SSH public key found (${candidates.join(', ')}). Pass --identity <private key> with a .pub next to it.`);
}

async function monthlyRateFromCatalog(provider: Provider, region: string | null, workspaceRoot: string): Promise<number | null> {
  if (provider !== 'digitalocean' && provider !== 'vultr' && provider !== 'hetzner') return null;
  const store = openBillingStore();
  try {
    const { table } = await loadCatalog(provider, store, resolveKey(workspaceRoot, provider, provider, { prefer: 'deploy' }), fetch, new Date(), false);
    if (!table) return null;
    const exact = region ? table[`${provider}:snapshot:gb:${region}`] : undefined;
    const any = exact ?? Object.entries(table).find(([k]) => k.startsWith(`${provider}:snapshot:gb:`))?.[1];
    return any?.monthly ?? null;
  } catch {
    return null;
  } finally {
    store.close();
  }
}

export function defaultSnapshotPickIo(options: SnapshotPickOptions): SnapshotPickIo {
  const project = inferProjectName();
  loadHostCredentials(project, options.name ?? options.provider);
  const tty = Boolean(process.stdin.isTTY) && !options.json;
  const identity = resolveIdentity(options.identity);
  return {
    client: snapshotSourceClientFor(options.provider),
    monthlyRate: (provider, region) => monthlyRateFromCatalog(provider, region, process.cwd()),
    keptSnapshots: () => keptSnapshots(project),
    archivedSnapshots: () => hostArchivedSnapshots(project),
    environmentArchived: async (environment) => hostArchivedFrom(await listEnvironmentMigrations(project, environment))?.archiveId ?? null,
    publicKey: async () => readPublicKey(identity),
    runsDir: runsDir(),
    defaultRegion: () => {
      const variable = REGION_VARIABLE[options.provider];
      return (variable && (process.env[variable] ?? process.env[`TF_VAR_${variable}`])?.trim()) || null;
    },
    ...(tty
      ? {
          choose: chooseSnapshot,
          confirmCreate: confirmYes,
          confirmSweep: async (l: Leftover[]) =>
            confirmYes(`Delete these ${l.length} leftover resources? Make sure no other machine is archiving a snapshot on this account.`),
          confirmDelete: confirmYes,
        }
      : {}),
    // Root is refused until user_data has turned root login on, so a refusal is retried until the timeout.
    waitForSsh: (address, timeoutMs) => waitForSsh(address, timeoutMs, identity, defaultHostKeyDeps(tty), { retryDenied: true }),
    outboundOpen: async (address) => {
      // A TCP connect to an address, so a DNS failure alone doesn't read as blocked.
      const out = await sshExec(address, 'root', "timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' >/dev/null 2>&1 && echo open || echo blocked", { identity, connectTimeout: 10 });
      return out.trim() === 'open';
    },
    runHost: runHostArchive,
    latestRecord: async (environment) =>
      (await listEnvironmentMigrations(project, environment)).find((r) => r.kind === 'archive' && r.status === 'completed') ?? null,
  };
}
