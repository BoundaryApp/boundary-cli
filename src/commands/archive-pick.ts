/**
 * `boundary-cli archive <provider>`: pick an instance on the provider account, power it on if it's
 * stopped, and archive it as `archive --host` does.
 */
import chalk from 'chalk';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import inquirer from 'inquirer';
import type { Provider } from '../types/index';
import { RunRefusal, COMPLETED, EXIT, type RunOutcome } from '../utils/phase-runner';
import { PROVIDER_ALIASES, resolveProvider } from '../utils/provider-aliases';
import { bareInstanceId, instanceClientFor, PROVIDER_NAMES, type InstanceClient, type InstanceSummary } from '../providers/instances';
import { emitJson } from '../utils/json-output';
import { errorMessage } from '../utils/migration-log';
import { probeSsh } from '../utils/ssh-remote';
import { resolveIdentity } from '../utils/ssh-target';
import { inferProjectName } from '../utils/paths';
import { hostArchivedFrom, hostArchivedInstances, listEnvironmentMigrations } from '../db/migration-records';
// archive-host imports archive.ts, which imports this module: use these inside functions only.
import { runHostArchive, loadHostCredentials, terraformStatesMentioning, type HostArchiveOptions } from './archive-host';

/**
 * Providers the picker lists and powers instances at: the ones host archive can match and delete
 * (HOST_PROVIDERS, kept equal by a test). Not imported from archive-host, which imports
 * archive.ts, which imports this module.
 */
export const PICK_PROVIDERS: Provider[] = ['vultr', 'hetzner', 'digitalocean', 'scaleway'];

export type ArchiveMode = { kind: 'pick'; provider: Provider } | { kind: 'environment' } | { kind: 'refuse'; message: string };

export type PickCommand = 'archive' | 'destroy';

/** How `archive <first> [second]` reads; see `pickMode`. */
export function archiveMode(args: {
  first: string;
  second: string | undefined;
  host: boolean;
  pick: boolean;
  environmentExists: (name: string) => boolean;
}): ArchiveMode {
  return pickMode({ ...args, command: 'archive' });
}

/**
 * How `<command> <first> [second]` reads for archive and destroy. A provider name alone means
 * picking, unless an environment has that name too; `--pick` settles it, and `--host` always
 * means an environment.
 */
export function pickMode(args: {
  command: PickCommand;
  first: string;
  second: string | undefined;
  host: boolean;
  pick: boolean;
  environmentExists: (name: string) => boolean;
}): ArchiveMode {
  if (args.host) return { kind: 'environment' };
  const isProvider = Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, args.first.toLowerCase());
  if (!args.pick && (!isProvider || args.second !== undefined)) return { kind: 'environment' };
  const provider = resolveProvider(args.first);
  if (!PICK_PROVIDERS.includes(provider)) {
    return { kind: 'refuse', message: `Picking an instance works on ${PICK_PROVIDERS.join(', ')}.` };
  }
  if (!args.pick && args.environmentExists(args.first)) {
    return {
      kind: 'refuse',
      message:
        `\`${args.first}\` is both a provider and an environment here. Use \`boundary-cli ${args.command} ${args.first} <provider>\` ` +
        `for the environment or \`boundary-cli ${args.command} ${args.first} --pick\` for the picker.`,
    };
  }
  return { kind: 'pick', provider };
}

/** `.boundary/<name>/<provider>/terraform.tfstate` with resources, or `infra.<name>.json` in the workspace root. */
export function environmentExists(workspaceRoot: string, boundaryDir: string, name: string): boolean {
  if (fs.existsSync(path.join(workspaceRoot, `infra.${name}.json`))) return true;
  const envDir = path.join(boundaryDir, name);
  if (!fs.existsSync(envDir) || !fs.statSync(envDir).isDirectory()) return false;
  for (const p of fs.readdirSync(envDir)) {
    const state = path.join(envDir, p, 'terraform.tfstate');
    if (!fs.existsSync(state)) continue;
    try {
      if (((JSON.parse(fs.readFileSync(state, 'utf8')) as { resources?: unknown[] }).resources ?? []).length > 0) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export interface PickerRow {
  instance: InstanceSummary;
  /** Why it can't be picked, or null. */
  disabled: string | null;
}

/**
 * Reasons, in this order: Terraform state, already archived, a state other than running or
 * stopped, no address. For destroy, an archived instance and one with no address stay pickable:
 * nothing connects to it, and deleting what archive left behind is the point.
 */
export function pickerRows(
  list: InstanceSummary[],
  ctx: { terraformMentions: (bareId: string) => string[]; archived: Map<string, string>; command?: PickCommand }
): PickerRow[] {
  const command = ctx.command ?? 'archive';
  return list.map((instance) => {
    const mention = ctx.terraformMentions(bareInstanceId(instance))[0];
    let disabled: string | null = null;
    if (mention) {
      const [environment, provider] = mention.split('/');
      disabled = `deployed by Boundary as ${environment}; use boundary-cli ${command} ${environment} ${provider}`;
    } else if (command === 'destroy') {
      if (instance.state === 'other') disabled = instance.providerState;
    } else if (ctx.archived.has(instance.id)) {
      disabled = `archived as ${ctx.archived.get(instance.id)}`;
    } else if (instance.state === 'other') {
      disabled = instance.providerState;
    } else if (instance.addresses.length === 0 && instance.state === 'running') {
      // A stopped instance may get its address on power-on (Scaleway dynamic IPs).
      disabled = 'no public address';
    }
    return { instance, disabled };
  });
}

/** Lower case, each run of characters outside [a-z0-9-] as one `-`, no leading or trailing `-`. */
export function environmentNameFromLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** An exact ID match first, then an exact label match. */
export function findInstance(list: InstanceSummary[], labelOrId: string): InstanceSummary {
  const byId = list.find((i) => i.id === labelOrId || bareInstanceId(i) === labelOrId);
  if (byId) return byId;
  const byLabel = list.filter((i) => i.label === labelOrId);
  if (byLabel.length === 1) return byLabel[0]!;
  if (byLabel.length > 1) {
    throw new RunRefusal(`${labelOrId} matches ${byLabel.length} instances: ${byLabel.map((i) => i.id).join(', ')}. Pass --instance <id>.`);
  }
  throw new RunRefusal(`No instance has the ID or label ${labelOrId}. Run without --instance to list them.`);
}

export function pickerChoiceLine(row: PickerRow): string {
  const i = row.instance;
  const parts = [i.label, i.id, i.region ?? '-', i.plan ?? '-', i.providerState, i.addresses[0] ?? '-', i.createdAt?.slice(0, 10) ?? '-'];
  const line = parts.join('  ');
  return row.disabled ? `${line}  ${chalk.gray(`(${row.disabled})`)}` : line;
}


/** How long a powered-on instance gets to answer SSH as root. */
export const SSH_WAIT_MS = 5 * 60_000;

export interface PickOptions extends Omit<HostArchiveOptions, 'host' | 'environment' | 'only' | 'provider' | 'poweredOn'> {
  provider: Provider;
  /** Label or ID; without it the list is shown. */
  instance?: string | undefined;
  /** Environment name to record the archive under; default the label. */
  name?: string | undefined;
  /** Power on a stopped instance without asking. */
  powerOn?: boolean | undefined;
}

/** Side effects, so tests can stand in for the provider, SSH and the host archive. */
export interface PickIo {
  /** Null when the provider's credentials aren't set. */
  client: InstanceClient | null;
  /** `<environment>/<provider>` for each Terraform state in the workspace naming this ID. */
  terraformMentions(bareId: string): Promise<string[]>;
  /** Instance ID to archive id, for instances host archives in this project left archived. */
  archived(): Promise<Map<string, string>>;
  /** The archive id the environment is archived as from a host, or null. */
  environmentArchived(name: string): Promise<string | null>;
  /** Absent without a terminal. */
  choose?: ((rows: PickerRow[]) => Promise<InstanceSummary>) | undefined;
  /** Absent without a terminal. */
  confirmPowerOn?: ((i: InstanceSummary, dryRun: boolean) => Promise<boolean>) | undefined;
  /** Throws with the last SSH error once the wait is over. */
  waitForSsh(address: string, timeoutMs: number): Promise<void>;
  runHost(options: HostArchiveOptions): Promise<RunOutcome>;
}

function refused(message: string): RunOutcome {
  return { status: 'refused', phase: null, message, resumable: false, appRestarted: false, exitCode: EXIT.refused };
}

function failed(message: string): RunOutcome {
  return { status: 'failed', phase: null, message, resumable: false, appRestarted: false, exitCode: EXIT.failed };
}

/** What powering on starts, said before asking. */
export function powerOnWarning(i: InstanceSummary): string {
  let text =
    `${i.label} is stopped. Powering it on starts whatever it runs at boot (containers with restart policies, cron, mail), ` +
    'and DNS that points at it will reach it again.';
  if (i.provider === 'scaleway') {
    text += " On Scaleway a stopped instance doesn't bill for compute; powering it on starts billing, and a dynamic IP may change.";
  }
  return text;
}

function apiFacts(i: InstanceSummary): string[] {
  return [
    `  Instance: ${i.label} (${PROVIDER_NAMES[i.provider] ?? i.provider} ${i.id})`,
    `  Region: ${i.region ?? 'unknown'}, plan: ${i.plan ?? 'unknown'}, state: ${i.providerState}`,
    `  Addresses: ${i.addresses.join(', ') || 'none'}`,
    `  Created: ${i.createdAt ?? 'unknown'}`,
  ];
}

/**
 * Pick an instance, power it on if it's stopped, and archive it through `runHostArchive`. An
 * instance this run powered on is powered off again when the archive is a dry run or refuses;
 * after a completed archive without --destroy, the archive's destroy phase powers it off.
 */
export async function runPickArchive(options: PickOptions, io?: PickIo): Promise<RunOutcome> {
  try {
    return await pick(options, io ?? defaultPickIo(options));
  } catch (err) {
    if (err instanceof RunRefusal) return refused(err.message);
    throw err;
  }
}

async function pick(options: PickOptions, io: PickIo): Promise<RunOutcome> {
  const name = PROVIDER_NAMES[options.provider] ?? options.provider;
  const followUp = options.resume ? '--resume' : options.list ? '--list' : options.cleanup ? '--cleanup' : options.deleteArchive ? '--delete' : options.forget ? '--forget' : null;
  if (followUp) {
    return refused(`${followUp} works on the --host form the archive printed: boundary-cli archive <environment> --host root@<address> ${followUp}.`);
  }
  if (!io.client) return refused(`No ${name} credentials were found (.env.${options.provider} or the shell).`);
  const client = io.client;

  const list = await client.listInstances();
  const archived = await io.archived();
  const mentions = new Map<string, string[]>();
  for (const i of list) mentions.set(bareInstanceId(i), await io.terraformMentions(bareInstanceId(i)));
  const rows = pickerRows(list, { terraformMentions: (id) => mentions.get(id) ?? [], archived });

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
    return COMPLETED;
  } else if (io.choose) {
    if (rows.every((r) => r.disabled)) return refused(`No ${name} instance can be picked here.`);
    chosen = await io.choose(rows);
  } else {
    return refused('Pass --instance <label or id> to pick without a terminal.');
  }
  const row = rows.find((r) => r.instance.id === chosen.id)!;
  if (row.disabled) return refused(`${chosen.label} can't be picked: ${row.disabled}.`);

  const environment = options.name ?? (environmentNameFromLabel(chosen.label) || `instance-${bareInstanceId(chosen).slice(0, 8)}`);
  const already = await io.environmentArchived(environment);
  if (already) return refused(`\`${environment}\` is already archived as ${already}. Pick another name with --name.`);

  let poweredOn = false;
  if (chosen.state === 'stopped') {
    console.error(chalk.yellow(powerOnWarning(chosen)));
    let yes = Boolean(options.powerOn);
    if (!yes && io.confirmPowerOn) yes = await io.confirmPowerOn(chosen, Boolean(options.dryRun));
    else if (!yes) {
      if (options.dryRun) {
        for (const line of apiFacts(chosen)) console.error(line);
        return refused(`${chosen.label} is stopped; the plan needs it running. Add --power-on to power it on for the dry run and off again after.`);
      }
      return refused(`${chosen.label} is stopped. Add --power-on to power it on.`);
    }
    if (!yes) return refused(`${chosen.label} is stopped and was left off.`);
    console.error(chalk.gray(`  Powering on ${chosen.label}...`));
    poweredOn = true;
  }

  /** Power off what this run powered on, and fold any error from that into the message. */
  const fail = async (message: string): Promise<RunOutcome> => {
    if (!poweredOn) return failed(message);
    try {
      await client.powerOff(chosen.id);
      return failed(`${message} ${chosen.label} was powered off again.`);
    } catch (err) {
      return failed(`${message} Boundary couldn't power ${chosen.label} off again: ${errorMessage(err)}. It is running and billing.`);
    }
  };

  let address: string | undefined;
  try {
    if (poweredOn) {
      await client.powerOn(chosen.id);
      // The address can change on power-on (Scaleway dynamic IPs), so read it again.
      const current = (await client.listInstances()).find((i) => i.id === chosen.id);
      if (!current) return await fail(`${chosen.label} wasn't in the ${name} instance list after power-on.`);
      address = current.addresses[0];
    } else {
      address = chosen.addresses[0];
    }
  } catch (err) {
    return await fail(`${name} call failed after powering on ${chosen.label}: ${errorMessage(err)}.`);
  }
  if (!address) return await fail(`${chosen.label} has no public address.`);
  try {
    await io.waitForSsh(address, SSH_WAIT_MS);
  } catch (err) {
    return await fail(`SSH as root to ${address} failed: ${errorMessage(err)}.`);
  }

  const { instance: _i, name: _n, powerOn: _p, provider, ...rest } = options;
  const outcome = await io.runHost({
    ...rest,
    host: `root@${address}`,
    environment,
    provider,
    only: provider,
    ...(poweredOn ? { poweredOn: { provider, id: chosen.id } } : {}),
  });
  if (poweredOn && (options.dryRun || outcome.status === 'refused')) {
    await client.powerOff(chosen.id);
    console.error(chalk.gray(`  Powered ${chosen.label} off again.`));
  }
  return outcome;
}

async function chooseInstance(rows: PickerRow[]): Promise<InstanceSummary> {
  const { picked } = await inquirer.prompt([
    {
      type: 'list',
      name: 'picked',
      message: 'Which instance do you want to archive?',
      pageSize: 20,
      choices: rows.map((r) => ({ name: pickerChoiceLine({ ...r, disabled: null }), value: r.instance, disabled: r.disabled ?? false })),
    },
  ]);
  return picked as InstanceSummary;
}

async function confirmPowerOn(i: InstanceSummary, dryRun: boolean): Promise<boolean> {
  const { yes } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'yes',
      default: false,
      message: dryRun ? `Power on ${i.label} for the dry run, and off again after?` : `Power on ${i.label} to archive it?`,
    },
  ]);
  return Boolean(yes);
}

/**
 * SSH errors that waiting won't fix: an unknown or changed host key, or a key the server refuses.
 * With `retryDenied`, a refused key isn't final: a new server's cloud-init may still be setting up root's login.
 */
export function sshErrorIsFinal(message: string, opts: { retryDenied?: boolean } = {}): boolean {
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(message)) return true;
  return !opts.retryDenied && /Permission denied/i.test(message);
}

/** How the picker learns and records a server's SSH host key; injected so tests need no ssh. */
export interface HostKeyDeps {
  /** Whether known_hosts already has an entry for the address. */
  known(address: string): Promise<boolean>;
  /** The server's public host keys as known_hosts lines. */
  scan(address: string): Promise<string[]>;
  fingerprints(lines: string[]): Promise<string[]>;
  /** Absent without a terminal: a new host is then accepted, as StrictHostKeyChecking=accept-new does. */
  confirm?: ((fingerprints: string[]) => Promise<boolean>) | undefined;
  append(lines: string[]): Promise<void>;
}

/**
 * Add an unknown server's host keys to known_hosts after showing their fingerprints. A host
 * that is already known is left alone, so a changed key still fails SSH.
 */
export async function ensureHostKnown(address: string, deps: HostKeyDeps): Promise<'added' | 'declined' | 'known' | 'no-keys'> {
  if (await deps.known(address)) return 'known';
  const lines = await deps.scan(address);
  if (lines.length === 0) return 'no-keys';
  const fps = await deps.fingerprints(lines);
  console.error(`  ${address} isn't in your known_hosts. Its host keys:`);
  for (const f of fps) console.error(`    ${f}`);
  if (deps.confirm && !(await deps.confirm(fps))) return 'declined';
  await deps.append(lines);
  console.error(chalk.gray(`  Added ${address} to ${path.join(os.homedir(), '.ssh', 'known_hosts')}`));
  return 'added';
}

function run(cmd: string, args: string[], input?: string): { status: number | null; stdout: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...(input !== undefined ? { input } : {}), timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? '' };
}

export function defaultHostKeyDeps(tty: boolean): HostKeyDeps {
  const knownHosts = path.join(os.homedir(), '.ssh', 'known_hosts');
  return {
    known: async (address) => run('ssh-keygen', ['-F', address]).status === 0,
    scan: async (address) =>
      run('ssh-keyscan', ['-T', '10', address])
        .stdout.split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#')),
    fingerprints: async (lines) =>
      run('ssh-keygen', ['-lf', '-'], `${lines.join('\n')}\n`)
        .stdout.split('\n')
        .filter(Boolean),
    ...(tty
      ? {
          confirm: async () => {
            const { yes } = await inquirer.prompt([{ type: 'confirm', name: 'yes', default: false, message: 'Trust these host keys and add them to known_hosts?' }]);
            return Boolean(yes);
          },
        }
      : {}),
    append: async (lines) => {
      fs.mkdirSync(path.dirname(knownHosts), { recursive: true, mode: 0o700 });
      fs.appendFileSync(knownHosts, `${lines.join('\n')}\n`, { mode: 0o600 });
    },
  };
}

/**
 * What ssh itself printed, from a probe error: the probe's prefix and execFile's
 * `Command failed: ssh -o ...` line are dropped. The whole message when nothing is left.
 */
export function sshFailureDetail(message: string): string {
  const lines = message
    .replace(/^SSH probe failed for \S+: /, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('Command failed:'));
  return lines.length > 0 ? lines.join(' ') : message.trim();
}

export async function waitForSsh(
  address: string,
  timeoutMs: number,
  identity: string | undefined,
  hostKeys: HostKeyDeps,
  opts: { retryDenied?: boolean } = {}
): Promise<void> {
  const started = Date.now();
  let triedHostKey = false;
  for (;;) {
    try {
      await probeSsh(address, 'root', { identity, batchMode: true, connectTimeout: 10 });
      return;
    } catch (err) {
      const message = errorMessage(err);
      if (/Host key verification failed/i.test(message) && !/IDENTIFICATION HAS CHANGED/i.test(message) && !triedHostKey) {
        const result = await ensureHostKnown(address, hostKeys);
        if (result === 'declined') throw new Error(`the host keys of ${address} weren't trusted`);
        if (result === 'added') {
          triedHostKey = true;
          continue;
        }
      }
      if (sshErrorIsFinal(message, opts)) {
        throw new Error(`${sshFailureDetail(message)} (connect once with \`ssh root@${address}\` to check its host key, or pass --identity)`);
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`no answer within ${Math.round(timeoutMs / 60_000)} minutes; the last attempt said: ${sshFailureDetail(message)}`);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

export function defaultPickIo(options: PickOptions): PickIo {
  const project = inferProjectName();
  loadHostCredentials(project, options.name ?? options.provider);
  const tty = process.stdin.isTTY && !options.json;
  return {
    client: instanceClientFor(options.provider),
    terraformMentions: terraformStatesMentioning,
    archived: () => hostArchivedInstances(project),
    environmentArchived: async (environment) => hostArchivedFrom(await listEnvironmentMigrations(project, environment))?.archiveId ?? null,
    ...(tty ? { choose: chooseInstance, confirmPowerOn } : {}),
    waitForSsh: (address, timeoutMs) => waitForSsh(address, timeoutMs, resolveIdentity(options.identity), defaultHostKeyDeps(Boolean(tty))),
    runHost: runHostArchive,
  };
}

const SNAPSHOT_ONLY: Array<[string, string]> = [
  ['snapshot', '--snapshot'],
  ['wholeFilesystem', '--whole-filesystem'],
  ['createInstance', '--create-instance'],
  ['deleteSnapshot', '--delete-snapshot'],
  ['allowOutbound', '--allow-outbound'],
];
const NOT_WITH_SNAPSHOT: Array<[string, string]> = [
  ['destroy', '--destroy'],
  ['destroyVolumes', '--destroy-volumes'],
  ['skipSnapshot', '--skip-snapshot'],
  ['instance', '--instance'],
  ['powerOn', '--power-on'],
  ['resume', '--resume'],
  ['list', '--list'],
  ['cleanup', '--cleanup'],
  ['delete', '--delete'],
  ['forget', '--forget'],
];

const isSet = (v: unknown): boolean => v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0);

/** The refusal for an option that can't be combined with `--snapshot` (keyed as commander names them), or null. */
export function snapshotConflict(opts: Record<string, unknown>): string | null {
  const clash = NOT_WITH_SNAPSHOT.find(([key]) => isSet(opts[key]));
  return clash ? `${clash[1]} doesn't apply with --snapshot.` : null;
}

/**
 * The refusal for snapshot options used in the wrong mode, or null. `picking` is pick mode
 * (`archive <provider>`); `--snapshot` there selects the snapshot run, and anywhere else the
 * snapshot options have nothing to apply to.
 */
export function snapshotOptionError(opts: Record<string, unknown>, picking: boolean): string | null {
  if (picking && opts['snapshot'] !== undefined) return snapshotConflict(opts);
  const stray = SNAPSHOT_ONLY.find(([key]) => isSet(opts[key]));
  return stray ? `${stray[1]} only applies when archiving a snapshot (boundary-cli archive <provider> --snapshot).` : null;
}
