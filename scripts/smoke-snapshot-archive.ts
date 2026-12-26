/**
 * Smoke run for `boundary-cli archive <provider> --snapshot`, against a real provider account.
 *
 *   BOUNDARY_SMOKE=1 npx tsx scripts/smoke-snapshot-archive.ts <digitalocean|hetzner|vultr>
 *
 * It creates the smallest server it can from the provider's Ubuntu 24.04 image, snapshots it,
 * deletes the server, then archives the snapshot with `--whole-filesystem --create-instance
 * --delete-snapshot`. Once the run prints its copy phase, it connects to the temporary server over
 * SSH and runs `curl -m 5 https://example.com`: that must fail where the firewall blocks outbound
 * traffic (DigitalOcean, Hetzner) and succeed on Vultr, which has no outbound filtering and runs
 * with `--allow-outbound`. Afterwards it checks that no server, firewall or SSH key of this run
 * (`boundary-snapshot-<run id>`) remains and that the snapshot is gone. The run id is the one new
 * file in the run directory (`snapshot-runs/`) after the run starts; resources of other runs are
 * ignored.
 *
 * On DigitalOcean it also polls the run's firewall from the moment the droplet appears and logs
 * how long after the droplet was created the firewall's status became `succeeded`, and what state
 * the droplet was in then. A firewall that is applied only after the droplet is `active` leaves
 * outbound traffic open during first boot, and the run fails on it.
 *
 * It creates billable resources (a few cents). Everything it creates is named
 * `boundary-smoke-<random>` and is deleted on any exit, SIGINT and SIGTERM included.
 */
import { spawn, execFile, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Provider } from '../src/types/index';
import {
  SNAPSHOT_PROVIDERS,
  snapshotSourceClientFor,
  type Leftover,
  type SnapshotSourceClient,
  type SnapshotSummary,
} from '../src/providers/snapshot-source';
import { firstEnv, requestJson, snapshotClientFor, waitForSnapshot, SnapshotError } from '../src/providers/snapshots';
import { RESOURCE_PREFIX } from '../src/providers/snapshot-source';
import { runsDir, removeRunFile, runIdOf } from '../src/utils/snapshot-runs';

const SMOKE_PREFIX = 'boundary-smoke-';
const TOKEN_ENV: Record<string, string[]> = {
  digitalocean: ['digitalocean_token', 'DIGITALOCEAN_TOKEN', 'TF_VAR_digitalocean_token'],
  hetzner: ['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token'],
  vultr: ['TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key'],
};
const REGION_VARIABLE: Record<string, string | undefined> = { digitalocean: 'digitalocean_region', hetzner: 'hetzner_location', vultr: 'vultr_region' };
const DEFAULT_DO_REGION = 'nyc3';

const log = (msg: string): void => console.log(`[smoke] ${msg}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Re-lists until the list is empty or two minutes pass; returns the last list. */
async function settle<T>(list: () => Promise<T[]>, ms = 120_000): Promise<T[]> {
  const until = Date.now() + ms;
  let items = await list();
  while (items.length > 0 && Date.now() < until) {
    await sleep(10_000);
    items = await list();
  }
  return items;
}
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

function fail(message: string, code = 2): never {
  console.error(`[smoke] ${message}`);
  process.exit(code);
}

interface CurlResult {
  state: 'reached' | 'blocked' | 'error';
  detail: string;
}

async function main(): Promise<void> {
  const provider = process.argv[2] as Provider | undefined;
  if (process.env['BOUNDARY_SMOKE'] !== '1') {
    fail(
      'Refusing to run: this script creates real servers and snapshots at the provider and costs money.\n' +
        '[smoke] Set BOUNDARY_SMOKE=1 to run it.'
    );
  }
  if (!provider || !SNAPSHOT_PROVIDERS.includes(provider)) {
    fail(`Usage: BOUNDARY_SMOKE=1 npx tsx scripts/smoke-snapshot-archive.ts <${SNAPSHOT_PROVIDERS.join('|')}>`);
  }

  // archive-host pulls in archive.ts, which imports archive-pick: load it after the refusals.
  const { loadHostCredentials } = await import('../src/commands/archive-host');
  const { inferProjectName } = await import('../src/utils/paths');
  loadHostCredentials(inferProjectName(), provider);

  const source = snapshotSourceClientFor(provider);
  const token = firstEnv(TOKEN_ENV[provider] ?? []);
  if (!source || !token) fail(`No ${provider} credentials found (.env.${provider} or the shell).`);
  const snapshots = snapshotClientFor(provider);

  const id = randomBytes(4).toString('hex');
  const serverName = `${SMOKE_PREFIX}${id}`;
  const snapshotName = `${SMOKE_PREFIX}${id}-snap`;
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-smoke-store-'));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  let serverId: string | null = null;
  let smokeKeyId: string | null = null;
  let snapshotRequested = false;
  let snapshotReady = false;
  let child: ChildProcess | null = null;
  let interrupted: NodeJS.Signals | null = null;
  let interruptedAt = 0;
  let inFlight = 0;
  const track = async <T>(p: Promise<T>): Promise<T> => {
    inFlight++;
    try {
      return await p;
    } finally {
      inFlight--;
    }
  };

  let cleaned: Promise<string[]> | null = null;
  /** Delete everything this script made. Runs once; returns what it could not delete. */
  const cleanup = (): Promise<string[]> => (cleaned ??= doCleanup());
  const doCleanup = async (): Promise<string[]> => {
    const problems: string[] = [];
    const deadline = Date.now() + 60_000;
    while (inFlight > 0 && Date.now() < deadline) await sleep(500);
    // A create that timed out after the provider made the server leaves no id; its name finds it.
    const smokeServers: string[] = serverId ? [serverId] : [];
    if (!serverId) {
      try {
        smokeServers.push(...(await findSmokeServers(provider, token, serverName)));
      } catch (err) {
        problems.push(`could not look for the server ${serverName}: ${msg(err)}`);
      }
    }
    for (const sid of smokeServers) {
      try {
        await source.deleteServer(sid);
        log(`deleted server ${serverName}`);
      } catch (err) {
        problems.push(`server ${serverName} (${sid}) was not deleted: ${msg(err)}`);
      }
    }
    if (smokeKeyId) {
      try {
        await source.deleteSshKey(smokeKeyId);
        smokeKeyId = null;
      } catch (err) {
        problems.push(`SSH key ${smokeKeyId} was not deleted: ${msg(err)}`);
      }
    }
    // What the archive run left, when this script killed it or it died: delete it and say what is left.
    if (childStarted) {
      discoverRunId();
      problems.push(...(await deleteRunLeftovers()));
    }
    // A snapshot that was requested but never confirmed may still appear; give it time.
    const waitUntil = Date.now() + (snapshotRequested && !snapshotReady ? 10 * 60_000 : 0);
    for (;;) {
      try {
        const mine = (await source.listSnapshots()).filter((s) => s.name === snapshotName);
        for (const s of mine) {
          await source.deleteSnapshot(s.id);
          log(`deleted snapshot ${snapshotName}`);
        }
        if (mine.length > 0 || Date.now() >= waitUntil) break;
      } catch (err) {
        if (Date.now() >= waitUntil) {
          problems.push(`snapshot ${snapshotName} could not be listed or deleted: ${msg(err)}`);
          break;
        }
      }
      await sleep(10_000);
    }
    fs.rmSync(store, { recursive: true, force: true });
    return problems;
  };

  // The archive run's id: the one run file that appeared after the child started. The child's own
  // pid isn't in it (tsx starts node as a child), so this is the way to tell this run from another.
  const runFilesBefore = new Set(listRunIds());
  let childStarted = false;
  let childPid: number | null = null;
  let runId: string | null = null;
  const discoverRunId = (): string | null => {
    if (runId) return runId;
    const fresh = listRunIds().filter((r) => !runFilesBefore.has(r));
    // The file whose pid is the child's, when there is one (it is not when tsx starts node as a child).
    const own = fresh.find((r) => runFilePid(r) === childPid);
    runId = own ?? fresh[fresh.length - 1] ?? null;
    return runId;
  };
  /** Resources of this run still in the account. Before the run id is known, any run not there at the start. */
  const runLeftovers = async (): Promise<Leftover[]> => {
    const all = await source.listLeftovers();
    const id = discoverRunId();
    return id ? all.filter((l) => l.name === `${RESOURCE_PREFIX}${id}`) : all.filter((l) => !leftoversBefore.has(`${l.kind}:${l.id}`));
  };
  let leftoversBefore = new Set<string>();
  /** Delete this run's resources (server first), retrying while the provider is busy; returns what is left. */
  const deleteRunLeftovers = async (): Promise<string[]> => {
    const problems: string[] = [];
    try {
      let left = await runLeftovers();
      if (!runId) {
        // Without this run's id the leftovers could belong to another session's run: report, don't delete.
        for (const l of left) problems.push(`${l.kind} ${l.name} (${l.id}) appeared during the run and was not deleted: this run's id is unknown`);
        return problems;
      }
      for (let round = 0; round < 3 && left.length > 0; round++) {
        for (const kind of ['server', 'firewall', 'sshKey'] as const) {
          for (const l of left.filter((x) => x.kind === kind)) {
            try {
              if (kind === 'server') await source.deleteServer(l.id);
              else if (kind === 'firewall') await source.deleteFirewall(l.id);
              else await source.deleteSshKey(l.id);
              log(`deleted ${kind} ${l.name} left by the archive run`);
            } catch (err) {
              log(`could not delete ${kind} ${l.name} yet: ${msg(err)}`);
            }
          }
        }
        left = await settle(runLeftovers);
      }
      for (const l of left) problems.push(`${l.kind} ${l.name} (${l.id}) left by the archive run is still there`);
      if (left.length === 0 && runId) removeRunFile(runsDir(), runId);
    } catch (err) {
      problems.push(`could not check what the archive run left: ${msg(err)}`);
    }
    return problems;
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    if (interrupted) return;
    interrupted = sig;
    interruptedAt = Date.now();
    log(`${sig} received`);
    if (child && child.exitCode === null) {
      // The archive run deletes its own resources on SIGINT; main() cleans up after it exits.
      child.kill('SIGINT');
      return;
    }
    void cleanup().then((problems) => {
      for (const p of problems) console.error(`[smoke] ${p}`);
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  /**
   * DigitalOcean: when does the run's tagged firewall start to apply? Polls from the moment the droplet
   * appears and logs the firewall's status against the droplet's creation time. Resolves to a failure
   * message when the firewall was not in force before the droplet became active, else null.
   */
  let finished = false;
  const watchFirewall = async (): Promise<string | null> => {
    const base = 'https://api.digitalocean.com/v2';
    let dropletId: string | null = null;
    let firewallId: string | null = null;
    let createdAt = 0;
    let lastDroplet = 'unknown';
    let activeAfter: number | null = null;
    let lastSeen = '';
    while (!finished) {
      try {
        const id = discoverRunId();
        if (id) {
          const mine = (await source.listLeftovers()).filter((l) => l.name === `${RESOURCE_PREFIX}${id}`);
          dropletId ??= mine.find((l) => l.kind === 'server')?.id ?? null;
          firewallId ??= mine.find((l) => l.kind === 'firewall')?.id ?? null;
        }
        if (dropletId && firewallId) {
          const d = (await requestJson(fetch, 'DigitalOcean droplet lookup', `${base}/droplets/${dropletId}`, token))?.droplet;
          const f = (await requestJson(fetch, 'DigitalOcean firewall lookup', `${base}/firewalls/${firewallId}`, token))?.firewall;
          createdAt ||= Date.parse(String(d?.created_at ?? '')) || Date.now();
          lastDroplet = String(d?.status ?? 'unknown');
          const t = Math.round((Date.now() - createdAt) / 1000);
          if (lastDroplet === 'active' && activeAfter === null) activeAfter = t;
          // A tag firewall with no droplets is already `succeeded`: wait until this droplet is covered too.
          // `droplet_ids` lists only droplets added by id; a droplet covered through a tag shows in neither
          // list, so it counts as attached once it carries one of the firewall's tags and no change for it is pending.
          const fwTags: string[] = (f?.tags ?? []).map(String);
          const dropletTags: string[] = (d?.tags ?? []).map(String);
          const pending = (f?.pending_changes ?? []).filter((c: { droplet_id?: unknown }) => String(c.droplet_id) === dropletId);
          const attached =
            (f?.droplet_ids ?? []).map(String).includes(dropletId) || (fwTags.some((t) => dropletTags.includes(t)) && pending.length === 0);
          const seen = `firewall ${f?.status} tags=${fwTags.join(',')} droplet_ids=${(f?.droplet_ids ?? []).join(',')} pending=${JSON.stringify(pending)}; droplet ${lastDroplet} tags=${dropletTags.join(',')}`;
          if (seen !== lastSeen) log(`firewall watch at ${t}s: ${seen}`);
          lastSeen = seen;
          if (f?.status === 'succeeded' && attached) {
            log(`firewall timing: droplet attached and status succeeded ${t}s after the droplet was created; the droplet was ${lastDroplet}${activeAfter !== null ? ` (active since ${activeAfter}s)` : ''}`);
            return activeAfter !== null && activeAfter < t && lastDroplet === 'active'
              ? `the firewall was in force ${t}s after the droplet was created, but the droplet was active since ${activeAfter}s: outbound traffic was open during first boot`
              : null;
          }
        }
      } catch (err) {
        log(`watching the firewall: ${msg(err)}`);
      }
      await sleep(1000);
    }
    log('firewall timing: the run ended before the droplet was seen attached to a succeeded firewall');
    return 'the droplet was never seen attached to a succeeded firewall while the archive run was going, so when it applies is unknown';
  };

  const failures: string[] = [];
  let pass = false;
  try {
    // 1. A plain server from the Ubuntu image, then its snapshot.
    // DigitalOcean emails a root password for a droplet created without a key. The key is deleted before
    // the archive run, which registers the same one.
    let keyId: string | null = null;
    if (provider === 'digitalocean') {
      try {
        keyId = await source.createSshKey(serverName, fs.readFileSync(`${sshIdentity()}.pub`, 'utf8').trim());
        // A key the account already had stays.
        if (!source.reusedSshKeyIds?.has(keyId)) smokeKeyId = keyId;
      } catch (err) {
        log(`no SSH key for the droplet (${msg(err).slice(0, 120)}); creating it without`);
      }
    }
    const created = await track(createPlainServer(provider, source, token, serverName, keyId));
    serverId = created.id;
    log(`created server ${serverName} (${created.plan})`);
    if (interrupted) throw new Error('interrupted');
    await source.serverAddress(serverId);
    snapshotRequested = true;
    const pending = await retry('snapshot create', () => track(snapshots.create(serverId!, snapshotName)), 24, 10_000);
    log(`snapshot ${snapshotName} requested`);
    await waitForSnapshot(snapshots, pending, {
      intervalMs: 10_000,
      timeoutMs: 20 * 60_000,
      onWait: (ms) => (Math.round(ms / 1000) % 60 < 10 ? log(`waiting for the snapshot (${Math.round(ms / 1000)}s)`) : undefined),
    });
    snapshotReady = true;
    log('snapshot available');
    await source.deleteServer(serverId);
    serverId = null;
    log(`deleted server ${serverName}`);
    if (smokeKeyId) {
      await source.deleteSshKey(smokeKeyId);
      smokeKeyId = null;
    }
    if (interrupted) throw new Error('interrupted');

    // 2. The archive run, with the curl check during its copy phase.
    const identity = sshIdentity();
    const args = [
      'src/index.ts', 'archive', provider, '--snapshot', snapshotName,
      '--whole-filesystem', '--create-instance', '--delete-snapshot',
      '--confirm', snapshotName, '--store', store,
      ...(provider === 'vultr' ? ['--allow-outbound'] : []),
    ];
    const tsx = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
    leftoversBefore = new Set((await source.listLeftovers()).map((l) => `${l.kind}:${l.id}`));
    childStarted = true;
    log(`running: boundary-cli ${args.slice(1).join(' ')}`);
    child = spawn(fs.existsSync(tsx) ? tsx : 'npx', fs.existsSync(tsx) ? args : ['tsx', ...args], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: process.env,
    });

    // Find the temporary server while the run starts, so the check can connect the moment the copy phase begins.
    let address: Promise<string | null> | null = null;
    const findAddress = async (): Promise<string | null> => {
      while (!finished) {
        try {
          const id = discoverRunId();
          const server = id ? (await source.listLeftovers()).find((l) => l.kind === 'server' && l.name === `${RESOURCE_PREFIX}${id}`) : undefined;
          if (server) return await source.serverAddress(server.id);
        } catch (err) {
          log(`looking for the temporary server: ${msg(err)}`);
        }
        await sleep(3000);
      }
      return null;
    };
    address = findAddress();
    const timing: Promise<string | null> = provider === 'digitalocean' ? watchFirewall() : Promise.resolve(null);

    let curl: Promise<CurlResult> | null = null;
    let buffer = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk);
      buffer += stripAnsi(chunk.toString('utf8'));
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        // The phase runner prints "[3/6] copy" when the copy phase starts.
        if (!curl && /^\s*\[\d+\/\d+\] copy\s*$/.test(line)) {
          curl = curlCheck(address!, identity);
        }
      }
    });
    childPid = child.pid ?? null;
    const exit = await new Promise<number | null>((resolve) => {
      const killer = setInterval(() => {
        if (interrupted && child && child.exitCode === null && Date.now() - interruptedAt > 90_000) child.kill('SIGKILL');
      }, 5000);
      child!.on('exit', (code, signal) => {
        clearInterval(killer);
        resolve(signal ? null : code);
      });
    });
    finished = true;
    const timingProblem = await timing;
    if (timingProblem) failures.push(timingProblem);
    if (interrupted) throw new Error('interrupted');
    if (exit !== 0) failures.push(`the archive run exited with ${exit === null ? 'a signal' : `code ${exit}`}`);

    const result: CurlResult = curl
      ? await curl
      : { state: 'error', detail: 'the copy phase did not start, so the curl check did not run' };
    const expected = provider === 'vultr' ? 'reached' : 'blocked';
    log(`curl check: ${result.state} (${result.detail}); expected ${expected}`);
    if (result.state !== expected) failures.push(`curl https://example.com from the temporary server: ${result.state} (${result.detail}), expected ${expected}`);

    // 3. Leftovers.
    // Deletes are asynchronous at some providers: a resource being deleted still lists for a while.
    const leftovers: Leftover[] = await settle(runLeftovers);
    for (const l of leftovers) failures.push(`leftover ${l.kind} ${l.name} (${l.id})`);
    // A failed archive doesn't offer the snapshot delete, so the snapshot is expected to remain then.
    if (exit === 0) {
      const remaining = await settle(async () => (await source.listSnapshots()).filter((s: SnapshotSummary) => s.name === snapshotName));
      for (const s of remaining) failures.push(`the snapshot ${snapshotName} (${s.id}) still exists`);
    }
    pass = failures.length === 0;
  } catch (err) {
    if (!interrupted) failures.push(`the smoke run stopped: ${msg(err)}`);
  } finally {
    const problems = await cleanup();
    failures.push(...problems);
  }

  if (interrupted) process.exit(interrupted === 'SIGINT' ? 130 : 143);
  if (pass && failures.length === 0) {
    console.log(`PASS (${provider})`);
    return;
  }
  console.error(`FAIL (${provider})`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

/** Run ids that have a file in the run directory. Older files first is not guaranteed; the newest is last. */
function listRunIds(): string[] {
  try {
    return fs
      .readdirSync(runsDir())
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ id: f.slice(0, -'.json'.length), at: fs.statSync(path.join(runsDir(), f)).mtimeMs }))
      .filter((r) => runIdOf(`${RESOURCE_PREFIX}${r.id}`))
      .sort((a, b) => a.at - b.at)
      .map((r) => r.id);
  } catch {
    return [];
  }
}

function runFilePid(id: string): number | null {
  try {
    const pid = JSON.parse(fs.readFileSync(path.join(runsDir(), `${id}.json`), 'utf8')).pid;
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** Ids of this script's servers by name, for a create that failed after the provider made the server. */
async function findSmokeServers(provider: Provider, token: string, name: string): Promise<string[]> {
  switch (provider) {
    case 'digitalocean': {
      const b = await requestJson(fetch, 'DigitalOcean droplet list', 'https://api.digitalocean.com/v2/droplets?per_page=200&tag_name=boundary-smoke', token);
      return (b?.droplets ?? []).filter((d: any) => d.name === name).map((d: any) => String(d.id));
    }
    case 'hetzner': {
      const b = await requestJson(fetch, 'Hetzner server list', `https://api.hetzner.cloud/v1/servers?name=${encodeURIComponent(name)}`, token);
      return (b?.servers ?? []).map((x: any) => String(x.id));
    }
    case 'vultr': {
      const b = await requestJson(fetch, 'Vultr instance list', 'https://api.vultr.com/v2/instances?per_page=500', token);
      return (b?.instances ?? []).filter((i: any) => i.label === name).map((i: any) => String(i.id));
    }
    default:
      return [];
  }
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function retry<T>(label: string, fn: () => Promise<T>, attempts: number, delayMs: number): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      log(`${label} not ready (${msg(err).slice(0, 120)}); retrying`);
      await sleep(delayMs);
    }
  }
  throw last;
}

/** The private key `archive` registers: BOUNDARY_SSH_IDENTITY, else the first default key with a .pub. */
function sshIdentity(): string {
  const fromEnv = process.env['BOUNDARY_SSH_IDENTITY']?.trim();
  const candidates = fromEnv
    ? [path.resolve(fromEnv)]
    : ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((f) => path.join(os.homedir(), '.ssh', f));
  for (const file of candidates) if (fs.existsSync(file) && fs.existsSync(`${file}.pub`)) return file;
  throw new Error(`No SSH key found (${candidates.join(', ')}).`);
}

/**
 * SSH as root to the temporary server and run curl. The remote command's exit status is curl's,
 * so ssh's own status 255 means the connection failed, which is not an answer about the firewall.
 */
async function curlCheck(address: Promise<string | null>, identity: string): Promise<CurlResult> {
  const ip = await address;
  if (!ip) return { state: 'error', detail: 'the temporary server was never found' };
  const sshArgs = [
    '-i', identity, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR',
    `root@${ip}`, 'curl -m 5 -sS -o /dev/null -w "%{http_code}" https://example.com',
  ];
  let last = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await new Promise<{ code: number; out: string }>((resolve) => {
      execFile('ssh', sshArgs, { timeout: 40_000 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 255) : 0;
        resolve({ code, out: `${stdout}${stderr}`.trim() });
      });
    });
    if (r.code === 0) return { state: 'reached', detail: `HTTP ${r.out}` };
    if (r.code === 127) return { state: 'error', detail: 'curl is not installed on the server' };
    if (r.code !== 255) return { state: 'blocked', detail: `curl exit ${r.code}: ${r.out.slice(0, 120)}` };
    last = r.out.slice(0, 160);
    await sleep(3000);
  }
  return { state: 'error', detail: `ssh to ${ip} failed: ${last}` };
}

/** A server from the provider's Ubuntu 24.04 image on its cheapest plan. */
async function createPlainServer(
  provider: Provider,
  source: SnapshotSourceClient,
  token: string,
  name: string,
  sshKeyId: string | null
): Promise<{ id: string; plan: string }> {
  const fetchFn = fetch;
  // cheapestPlan reads a snapshot's size and architecture; a zero-size x86 stand-in asks for the cheapest plan.
  const stand: SnapshotSummary = {
    provider, id: '0', name, regions: [], bytes: 0, minDiskGb: 0, arch: provider === 'hetzner' ? 'x86' : null,
    available: true, providerState: 'available', createdAt: null,
  };
  const variable = REGION_VARIABLE[provider];
  const configured = (variable && (process.env[variable] ?? process.env[`TF_VAR_${variable}`])?.trim()) || null;
  const region = configured ?? (provider === 'digitalocean' ? DEFAULT_DO_REGION : await source.firstRegion?.()) ?? null;
  if (!region) throw new SnapshotError(`No ${provider} region found; set ${variable ?? 'a region'} in .env.${provider}.`);
  const plan = await source.cheapestPlan(stand, region);
  if (!plan) throw new SnapshotError(`No ${provider} plan found in ${region}.`);
  const label = `${plan.slug} in ${region}`;
  switch (provider) {
    case 'digitalocean': {
      const body = await requestJson(fetchFn, 'DigitalOcean droplet create', 'https://api.digitalocean.com/v2/droplets', token, {
        method: 'POST',
        body: { name, region, size: plan.slug, image: 'ubuntu-24-04-x64', tags: ['boundary-smoke'], ...(sshKeyId ? { ssh_keys: [Number(sshKeyId)] } : {}) },
      });
      return { id: String(body.droplet.id), plan: label };
    }
    case 'hetzner': {
      const body = await requestJson(fetchFn, 'Hetzner server create', 'https://api.hetzner.cloud/v1/servers', token, {
        method: 'POST',
        body: { name, server_type: plan.slug, location: region, image: 'ubuntu-24.04', start_after_create: true, labels: { 'boundary-smoke': name } },
      });
      return { id: String(body.server.id), plan: label };
    }
    case 'vultr': {
      const os = await requestJson(fetchFn, 'Vultr OS list', 'https://api.vultr.com/v2/os?per_page=500', token);
      const ubuntu = (os.os ?? []).find((o: any) => /^Ubuntu 24\.04.*x64/i.test(String(o.name)));
      if (!ubuntu) throw new SnapshotError('Vultr lists no Ubuntu 24.04 x64 image.');
      const body = await requestJson(fetchFn, 'Vultr instance create', 'https://api.vultr.com/v2/instances', token, {
        method: 'POST',
        body: { region, plan: plan.slug, os_id: ubuntu.id, label: name, hostname: name, tags: ['boundary-smoke'], backups: 'disabled' },
      });
      return { id: String(body.instance.id), plan: label };
    }
    default:
      throw new SnapshotError(`Unsupported provider ${provider}`);
  }
}

main().catch((err) => {
  console.error(`[smoke] ${msg(err)}`);
  process.exit(1);
});
