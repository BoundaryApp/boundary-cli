/**
 * Booting a server from a provider snapshot so `boundary-cli archive <provider> --snapshot` can archive
 * it. The client creates the temporary server, an SSH key and an outbound-blocking firewall, and
 * lists what a crashed run left behind by the `boundary-snapshot-` name prefix.
 */
import { createHash } from 'crypto';
import type { Provider } from '../types/index';
import { firstEnv, requestJson, SnapshotError, type FetchLike } from './snapshots';

export const SNAPSHOT_PROVIDERS: Provider[] = ['digitalocean', 'hetzner', 'vultr'];

/** Every server, firewall and SSH key a run creates is named with this prefix. */
export const RESOURCE_PREFIX = 'boundary-snapshot-';

const GB = 1024 ** 3;

/** A failed read worth trying again: a network error or a 5xx. A 4xx (a 404 included) means the request is wrong. */
function isTransient(err: unknown): boolean {
  if (err instanceof SnapshotError) return !/HTTP 4\d\d\b/.test(err.message);
  return true;
}

/**
 * Call `read` until it returns an address. A transient failure counts as one attempt; a 4xx
 * throws at once. After `maxPolls` attempts it returns null, or throws the last error when the
 * final attempt failed.
 */
async function pollForAddress(
  read: () => Promise<string | undefined>,
  pollMs: number,
  maxPolls: number
): Promise<string | null> {
  let lastError: unknown = null;
  for (let i = 0; i < maxPolls; i++) {
    try {
      const ip = await read();
      if (ip) return ip;
      lastError = null;
    } catch (err) {
      if (!isTransient(err)) throw err;
      lastError = err;
    }
    if (i < maxPolls - 1 && pollMs > 0) await new Promise((r) => setTimeout(r, pollMs));
  }
  if (lastError) throw lastError;
  return null;
}

const wait = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** A delete refused because the resource is still attached or being changed: worth another try. */
function isBusy(err: unknown): boolean {
  return err instanceof SnapshotError && (/HTTP 423\b/.test(err.message) || (/HTTP 422\b/.test(err.message) && /resource_in_use|locked/.test(err.message)));
}

/** Attempts that cover about 60 s at `pollMs`; `maxPolls` when there is no delay (tests). */
function busyAttempts(pollMs: number, maxPolls: number): number {
  return pollMs > 0 ? Math.max(1, Math.ceil(60_000 / pollMs)) : maxPolls;
}

/** Run `fn`, trying again after a busy refusal until `attempts` are used; then throws the last refusal. */
async function retryWhileBusy<T>(fn: () => Promise<T>, pollMs: number, attempts: number): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isBusy(err) || i >= attempts) throw err;
      await wait(pollMs);
    }
  }
}

/** A price as a number, or null when it is missing, empty or not numeric. */
function parsePrice(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** MD5 fingerprint of an OpenSSH public key as DigitalOcean and Hetzner list it (`aa:bb:...`), or null when it isn't parseable. */
export function sshFingerprint(publicKey: string): string | null {
  const blob = publicKey.trim().split(/\s+/)[1];
  if (!blob) return null;
  const raw = Buffer.from(blob, 'base64');
  if (raw.length === 0) return null;
  return createHash('md5').update(raw).digest('hex').replace(/(..)(?=.)/g, '$1:');
}

const hasPrefix = (name: unknown): boolean => String(name ?? '').startsWith(RESOURCE_PREFIX);

export interface SnapshotSummary {
  provider: Provider;
  id: string;
  name: string;
  regions: string[];
  /** Stored size. */
  bytes: number;
  /** Smallest disk a server booted from it needs. */
  minDiskGb: number;
  arch: 'x86' | 'arm' | null;
  available: boolean;
  providerState: string;
  createdAt: string | null;
}

export interface ServerPlan {
  slug: string;
  region: string;
  diskGb: number;
  hourly: number | null;
  monthly: number | null;
}

export interface CreatedServer {
  id: string;
  addresses: string[];
}

export interface Leftover {
  kind: 'server' | 'firewall' | 'sshKey';
  id: string;
  name: string;
}

export interface SnapshotSourceClient {
  provider: Provider;
  /** False on Vultr. */
  blocksOutbound: boolean;
  listSnapshots(): Promise<SnapshotSummary[]>;
  /** Cheapest plan with disk >= minDiskGb (and matching arch) in `region`; null if none. */
  cheapestPlan(s: SnapshotSummary, region: string): Promise<ServerPlan | null>;
  /** Registers the key. When the account already has it, returns that key's id and lists the id in `reusedSshKeyIds`. */
  createSshKey(name: string, publicKey: string): Promise<string>;
  /** Ids of keys `createSshKey` found already registered. They are not this run's: never delete them. */
  readonly reusedSshKeyIds?: ReadonlySet<string>;
  /** Null when the provider has no outbound filtering (Vultr). */
  createFirewall(name: string): Promise<string | null>;
  createServer(p: {
    name: string;
    snapshot: SnapshotSummary;
    plan: ServerPlan;
    sshKeyId: string;
    firewallId: string | null;
    userData: string;
  }): Promise<CreatedServer>;
  /** Re-read until the server reports a public IPv4; returns it. */
  serverAddress(id: string): Promise<string | null>;
  deleteServer(id: string): Promise<void>;
  deleteFirewall(id: string): Promise<void>;
  deleteSshKey(id: string): Promise<void>;
  deleteSnapshot(id: string): Promise<void>;
  /** Servers, firewalls and keys whose name starts with RESOURCE_PREFIX. */
  listLeftovers(): Promise<Leftover[]>;
  /** The first region or location the provider lists, for a snapshot that boots anywhere. Hetzner and Vultr. */
  firstRegion?(): Promise<string | null>;
}

export interface SnapshotSourceOptions {
  /** Delay between reads in `serverAddress`. */
  pollMs?: number;
  /** Reads `serverAddress` makes before giving up. */
  maxPolls?: number;
}

export function digitalOceanSnapshotSource(
  token: string,
  fetchFn: FetchLike = fetch,
  opts: SnapshotSourceOptions = {}
): SnapshotSourceClient {
  const base = 'https://api.digitalocean.com/v2';
  const pollMs = opts.pollMs ?? 5000;
  const maxPolls = opts.maxPolls ?? 60;
  const pages = async (label: string, path: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; ; page++) {
      const body = await requestJson(fetchFn, label, `${base}${path}${sep}per_page=200&page=${page}`, token);
      out.push(...(body?.[key] ?? []));
      if (!body?.links?.pages?.next) return out;
    }
  };
  const publicV4 = (d: any): string[] =>
    (d?.networks?.v4 ?? []).filter((n: any) => n.type === 'public').map((n: any) => String(n.ip_address));
  const remove = (label: string, path: string) => async (id: string) =>
    void (await requestJson(fetchFn, label, `${base}${path}/${id}`, token, { method: 'DELETE', allowNotFound: true }));
  const removeFirewall = remove('DigitalOcean firewall delete', '/firewalls');
  const removeTag = remove('DigitalOcean tag delete', '/tags');
  const reused = new Set<string>();
  const removeKey = remove('DigitalOcean SSH key delete', '/account/keys');
  /** Firewall id to the tag created with it. */
  const tagOf = new Map<string, string>();
  const prefixed = (rows: any[], kind: Leftover['kind']): Leftover[] =>
    rows
      .filter((r) => hasPrefix(r.name))
      .map((r) => ({ kind, id: String(r.id), name: String(r.name) }));

  return {
    provider: 'digitalocean',
    blocksOutbound: true,
    async listSnapshots() {
      const rows = await pages('DigitalOcean snapshot list', '/snapshots?resource_type=droplet', 'snapshots');
      return rows.map((s) => ({
        provider: 'digitalocean' as const,
        id: String(s.id),
        name: String(s.name),
        regions: (s.regions ?? []).map(String),
        bytes: Number(s.size_gigabytes ?? 0) * GB,
        minDiskGb: Number(s.min_disk_size ?? 0),
        arch: null,
        available: true,
        providerState: 'available',
        createdAt: s.created_at ?? null,
      }));
    },
    async cheapestPlan(s, region) {
      const sizes = await pages('DigitalOcean size list', '/sizes', 'sizes');
      let best: any = null;
      for (const size of sizes) {
        if (size.available === false) continue;
        if (!(size.regions ?? []).includes(region)) continue;
        if (Number(size.disk) < s.minDiskGb) continue;
        if (parsePrice(size.price_hourly) === null) continue;
        if (!best || Number(size.price_hourly) < Number(best.price_hourly)) best = size;
      }
      if (!best) return null;
      return {
        slug: String(best.slug),
        region,
        diskGb: Number(best.disk),
        hourly: parsePrice(best.price_hourly),
        monthly: parsePrice(best.price_monthly),
      };
    },
    async createSshKey(name, publicKey) {
      let body: any;
      try {
        body = await requestJson(fetchFn, 'DigitalOcean SSH key create', `${base}/account/keys`, token, {
          method: 'POST',
          body: { name, public_key: publicKey },
        });
      } catch (err) {
        // DigitalOcean answers 422 "already in use" for a key the account has.
        const fingerprint = sshFingerprint(publicKey);
        if (!(err instanceof SnapshotError && /HTTP 422\b/.test(err.message) && /already|in use/i.test(err.message)) || !fingerprint) throw err;
        const existing = (await requestJson(fetchFn, 'DigitalOcean SSH key lookup', `${base}/account/keys/${fingerprint}`, token))?.ssh_key?.id;
        if (!existing) throw err;
        reused.add(String(existing));
        return String(existing);
      }
      const id = body?.ssh_key?.id;
      if (!id) throw new SnapshotError('DigitalOcean SSH key create returned no id');
      return String(id);
    },
    async createFirewall(name) {
      // A firewall applies to droplets carrying its tag, and the tag has to exist before the firewall names it.
      try {
        await requestJson(fetchFn, 'DigitalOcean tag create', `${base}/tags`, token, { method: 'POST', body: { name } });
      } catch (err) {
        if (!(err instanceof SnapshotError && /HTTP 422\b/.test(err.message) && /already/i.test(err.message))) throw err;
      }
      const body = await requestJson(fetchFn, 'DigitalOcean firewall create', `${base}/firewalls`, token, {
        method: 'POST',
        body: {
          name,
          inbound_rules: [{ protocol: 'tcp', ports: '22', sources: { addresses: ['0.0.0.0/0', '::/0'] } }],
          // No outbound rules: the old server's software can't reach anything.
          outbound_rules: [],
          tags: [name],
        },
      });
      const id = body?.firewall?.id;
      if (!id) throw new SnapshotError('DigitalOcean firewall create returned no id');
      tagOf.set(String(id), name);
      return String(id);
    },
    async createServer(p) {
      const body = await requestJson(fetchFn, 'DigitalOcean droplet create', `${base}/droplets`, token, {
        method: 'POST',
        body: {
          name: p.name,
          region: p.plan.region,
          size: p.plan.slug,
          image: Number(p.snapshot.id),
          ssh_keys: [Number(p.sshKeyId)],
          user_data: p.userData,
          tags: [p.name, 'boundary-snapshot'],
        },
      });
      const id = body?.droplet?.id;
      if (!id) throw new SnapshotError('DigitalOcean droplet create returned no id');
      return { id: String(id), addresses: publicV4(body.droplet) };
    },
    async serverAddress(id) {
      return pollForAddress(
        async () => {
          const body = await requestJson(fetchFn, 'DigitalOcean droplet lookup', `${base}/droplets/${id}`, token);
          return publicV4(body?.droplet)[0];
        },
        pollMs,
        maxPolls
      );
    },
    deleteServer: remove('DigitalOcean droplet delete', '/droplets'),
    // The run's tag is named like its firewall; it goes with the firewall, so tags don't pile up in the account.
    async deleteFirewall(id) {
      let tag = tagOf.get(id);
      if (!tag) {
        // A firewall from an earlier run: its name is the tag's.
        const body = await requestJson(fetchFn, 'DigitalOcean firewall lookup', `${base}/firewalls/${id}`, token, { allowNotFound: true });
        const name = body?.firewall?.name;
        if (hasPrefix(name)) tag = String(name);
      }
      await removeFirewall(id);
      if (tag) await removeTag(tag);
    },
    reusedSshKeyIds: reused,
    deleteSshKey: async (id) => (reused.has(id) ? undefined : removeKey(id)),
    deleteSnapshot: remove('DigitalOcean snapshot delete', '/snapshots'),
    async listLeftovers() {
      return [
        ...prefixed(await pages('DigitalOcean droplet list', '/droplets', 'droplets'), 'server'),
        ...prefixed(await pages('DigitalOcean firewall list', '/firewalls', 'firewalls'), 'firewall'),
        ...prefixed(await pages('DigitalOcean SSH key list', '/account/keys', 'ssh_keys'), 'sshKey'),
      ];
    },
  };
}

export function hetznerSnapshotSource(
  token: string,
  fetchFn: FetchLike = fetch,
  opts: SnapshotSourceOptions = {}
): SnapshotSourceClient {
  const base = 'https://api.hetzner.cloud/v1';
  const pollMs = opts.pollMs ?? 5000;
  const maxPolls = opts.maxPolls ?? 60;
  const pages = async (label: string, path: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; ; page++) {
      const body = await requestJson(fetchFn, label, `${base}${path}${sep}per_page=50&page=${page}`, token);
      out.push(...(body?.[key] ?? []));
      if (!body?.meta?.pagination?.next_page) return out;
    }
  };
  const remove = (label: string, path: string) => async (id: string) =>
    void (await requestJson(fetchFn, label, `${base}${path}/${id}`, token, { method: 'DELETE', allowNotFound: true }));
  const removeServer = remove('Hetzner server delete', '/servers');
  const reused = new Set<string>();
  const removeKey = remove('Hetzner SSH key delete', '/ssh_keys');
  const removeFirewall = remove('Hetzner firewall delete', '/firewalls');
  const prefixed = (rows: any[], kind: Leftover['kind']): Leftover[] =>
    rows.filter((r) => hasPrefix(r.name)).map((r) => ({ kind, id: String(r.id), name: String(r.name) }));

  return {
    provider: 'hetzner',
    blocksOutbound: true,
    async firstRegion() {
      const body = await requestJson(fetchFn, 'Hetzner location list', `${base}/locations`, token);
      const name = body?.locations?.[0]?.name;
      return name ? String(name) : null;
    },
    async listSnapshots() {
      const rows = await pages('Hetzner snapshot list', '/images?type=snapshot', 'images');
      return rows.map((s) => ({
        provider: 'hetzner' as const,
        id: String(s.id),
        name: String(s.description ?? s.name ?? `snapshot-${s.id}`),
        // Images are usable in any location; the caller supplies the region.
        regions: [],
        bytes: Number(s.image_size ?? 0) * GB,
        minDiskGb: Number(s.disk_size ?? 0),
        arch: s.architecture === 'arm' ? ('arm' as const) : s.architecture === 'x86' ? ('x86' as const) : null,
        available: s.status === 'available',
        providerState: String(s.status ?? 'unknown'),
        createdAt: s.created ?? null,
      }));
    },
    async cheapestPlan(s, region) {
      const types = await pages('Hetzner server type list', '/server_types', 'server_types');
      let best: { type: any; hourly: number; monthly: number | null } | null = null;
      for (const t of types) {
        if (t.deprecated) continue;
        if (s.arch && t.architecture !== s.arch) continue;
        if (Number(t.disk) < s.minDiskGb) continue;
        const loc = (t.prices ?? []).find((p: any) => p.location === region);
        const hourly = parsePrice(loc?.price_hourly?.gross);
        if (hourly === null) continue;
        if (!best || hourly < best.hourly) best = { type: t, hourly, monthly: parsePrice(loc?.price_monthly?.gross) };
      }
      if (!best) return null;
      return { slug: String(best.type.name), region, diskGb: Number(best.type.disk), hourly: best.hourly, monthly: best.monthly };
    },
    async createSshKey(name, publicKey) {
      let body: any;
      try {
        body = await requestJson(fetchFn, 'Hetzner SSH key create', `${base}/ssh_keys`, token, {
          method: 'POST',
          body: { name, public_key: publicKey, labels: { 'boundary-snapshot': name.slice(RESOURCE_PREFIX.length) } },
        });
      } catch (err) {
        // Hetzner answers 409 uniqueness_error for a key the account has.
        const fingerprint = sshFingerprint(publicKey);
        if (!(err instanceof SnapshotError && /HTTP 409\b/.test(err.message)) || !fingerprint) throw err;
        const rows = (await requestJson(fetchFn, 'Hetzner SSH key lookup', `${base}/ssh_keys?fingerprint=${encodeURIComponent(fingerprint)}`, token))?.ssh_keys;
        const existing = rows?.[0]?.id;
        if (!existing) throw err;
        reused.add(String(existing));
        return String(existing);
      }
      const id = body?.ssh_key?.id;
      if (!id) throw new SnapshotError('Hetzner SSH key create returned no id');
      return String(id);
    },
    async createFirewall(name) {
      const body = await requestJson(fetchFn, 'Hetzner firewall create', `${base}/firewalls`, token, {
        method: 'POST',
        body: {
          name,
          labels: { 'boundary-snapshot': name.slice(RESOURCE_PREFIX.length) },
          rules: [
            { direction: 'in', protocol: 'tcp', port: '22', source_ips: ['0.0.0.0/0', '::/0'] },
            // One outbound rule switches outbound filtering on; it allows only ICMP to a documentation
            // address, so the old server's software can't reach anything else.
            { direction: 'out', protocol: 'icmp', destination_ips: ['192.0.2.1/32'] },
          ],
        },
      });
      const id = body?.firewall?.id;
      if (!id) throw new SnapshotError('Hetzner firewall create returned no id');
      return String(id);
    },
    async createServer(p) {
      const body = await requestJson(fetchFn, 'Hetzner server create', `${base}/servers`, token, {
        method: 'POST',
        body: {
          name: p.name,
          server_type: p.plan.slug,
          location: p.plan.region,
          image: Number(p.snapshot.id),
          ssh_keys: [Number(p.sshKeyId)],
          ...(p.firewallId ? { firewalls: [{ firewall: Number(p.firewallId) }] } : {}),
          user_data: p.userData,
          start_after_create: true,
          labels: { 'boundary-snapshot': p.name.slice(RESOURCE_PREFIX.length) },
        },
      });
      const id = body?.server?.id;
      if (!id) throw new SnapshotError('Hetzner server create returned no id');
      const ip = body.server?.public_net?.ipv4?.ip;
      return { id: String(id), addresses: ip ? [String(ip)] : [] };
    },
    serverAddress(id) {
      return pollForAddress(
        async () => {
          const body = await requestJson(fetchFn, 'Hetzner server lookup', `${base}/servers/${id}`, token);
          const ip = body?.server?.public_net?.ipv4?.ip;
          return ip ? String(ip) : undefined;
        },
        pollMs,
        maxPolls
      );
    },
    // The delete is asynchronous: the server still holds its firewall until it is gone, so wait for the 404.
    async deleteServer(id) {
      const attempts = busyAttempts(pollMs, maxPolls);
      await retryWhileBusy(() => removeServer(id), pollMs, attempts);
      for (let i = 0; i < attempts; i++) {
        try {
          const body = await requestJson(fetchFn, 'Hetzner server lookup', `${base}/servers/${id}`, token, { allowNotFound: true });
          if (!body?.server) return;
        } catch (err) {
          // A rate limit (429) passes; the next read comes after the delay.
          if (!isTransient(err) && !(err instanceof SnapshotError && /HTTP 429\b/.test(err.message))) throw err;
        }
        await wait(pollMs);
      }
      throw new SnapshotError(`Hetzner server ${id} was still there ${Math.round((attempts * pollMs) / 1000)} s after the delete`);
    },
    // Hetzner refuses the delete (422 resource_in_use) while the server that has the firewall is going away.
    deleteFirewall: (id) => retryWhileBusy(() => removeFirewall(id), pollMs, busyAttempts(pollMs, maxPolls)),
    reusedSshKeyIds: reused,
    deleteSshKey: async (id) => (reused.has(id) ? undefined : removeKey(id)),
    deleteSnapshot: remove('Hetzner image delete', '/images'),
    async listLeftovers() {
      return [
        ...prefixed(await pages('Hetzner server list', '/servers', 'servers'), 'server'),
        ...prefixed(await pages('Hetzner firewall list', '/firewalls', 'firewalls'), 'firewall'),
        ...prefixed(await pages('Hetzner SSH key list', '/ssh_keys', 'ssh_keys'), 'sshKey'),
      ];
    },
  };
}

export function vultrSnapshotSource(
  token: string,
  fetchFn: FetchLike = fetch,
  opts: SnapshotSourceOptions = {}
): SnapshotSourceClient {
  const base = 'https://api.vultr.com/v2';
  const pollMs = opts.pollMs ?? 5000;
  const maxPolls = opts.maxPolls ?? 60;
  const pages = async (label: string, path: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    const sep = path.includes('?') ? '&' : '?';
    let cursor = '';
    for (;;) {
      const url = `${base}${path}${sep}per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body = await requestJson(fetchFn, label, url, token);
      out.push(...(body?.[key] ?? []));
      cursor = body?.meta?.links?.next ?? '';
      if (!cursor) return out;
    }
  };
  const remove = (label: string, path: string) => async (id: string) =>
    void (await requestJson(fetchFn, label, `${base}${path}/${id}`, token, { method: 'DELETE', allowNotFound: true }));
  const reused = new Set<string>();
  const removeKey = remove('Vultr SSH key delete', '/ssh-keys');
  const address = (i: any): string | undefined => {
    const ip = i?.main_ip;
    // A new instance reports 0.0.0.0 until it has an address.
    return ip && ip !== '0.0.0.0' ? String(ip) : undefined;
  };

  return {
    provider: 'vultr',
    async firstRegion() {
      const body = await requestJson(fetchFn, 'Vultr region list', `${base}/regions?per_page=1`, token);
      const id = body?.regions?.[0]?.id;
      return id ? String(id) : null;
    },
    blocksOutbound: false,
    async listSnapshots() {
      const rows = await pages('Vultr snapshot list', '/snapshots', 'snapshots');
      return rows.map((s) => {
        const size = Number(s.size ?? 0);
        return {
          provider: 'vultr' as const,
          id: String(s.id),
          name: String(s.description ?? s.id),
          regions: [],
          bytes: Number(s.compressed_size) > 0 ? Number(s.compressed_size) : size,
          // Vultr reports no minimum disk; the snapshot's size rounded up to a whole GB is the floor.
          minDiskGb: Math.ceil(size / GB),
          arch: null,
          available: s.status === 'complete',
          providerState: String(s.status ?? 'unknown'),
          createdAt: s.date_created ?? null,
        };
      });
    },
    async cheapestPlan(s, region) {
      const plans = await pages('Vultr plan list', '/plans', 'plans');
      let best: { plan: any; monthly: number } | null = null;
      for (const plan of plans) {
        if (!(plan.locations ?? []).includes(region)) continue;
        if (Number(plan.disk) < s.minDiskGb) continue;
        const monthly = parsePrice(plan.monthly_cost);
        if (monthly === null) continue;
        if (!best || monthly < best.monthly) best = { plan, monthly };
      }
      if (!best) return null;
      return {
        slug: String(best.plan.id),
        region,
        diskGb: Number(best.plan.disk),
        hourly: parsePrice(best.plan.hourly_cost),
        monthly: best.monthly,
      };
    },
    async createSshKey(name, publicKey) {
      let body: any;
      try {
        body = await requestJson(fetchFn, 'Vultr SSH key create', `${base}/ssh-keys`, token, {
          method: 'POST',
          body: { name, ssh_key: publicKey },
        });
      } catch (err) {
        // Not documented whether Vultr refuses a duplicate; if it does, match the registered key by its text.
        if (!(err instanceof SnapshotError) || !/HTTP 4\d\d\b/.test(err.message)) throw err;
        const blob = publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
        const keys = await pages('Vultr SSH key list', '/ssh-keys', 'ssh_keys');
        const existing = keys.find((k) => String(k.ssh_key ?? '').trim().split(/\s+/).slice(0, 2).join(' ') === blob)?.id;
        if (!existing) throw err;
        reused.add(String(existing));
        return String(existing);
      }
      const id = body?.ssh_key?.id;
      if (!id) throw new SnapshotError('Vultr SSH key create returned no id');
      return String(id);
    },
    // Vultr firewall groups filter inbound traffic only.
    async createFirewall() {
      return null;
    },
    async createServer(p) {
      const body = await requestJson(fetchFn, 'Vultr instance create', `${base}/instances`, token, {
        method: 'POST',
        body: {
          region: p.plan.region,
          plan: p.plan.slug,
          snapshot_id: p.snapshot.id,
          sshkey_id: [p.sshKeyId],
          user_data: Buffer.from(p.userData, 'utf8').toString('base64'),
          label: p.name,
          hostname: p.name,
          tags: ['boundary-snapshot'],
          backups: 'disabled',
        },
      });
      const id = body?.instance?.id;
      if (!id) throw new SnapshotError('Vultr instance create returned no id');
      const ip = address(body.instance);
      return { id: String(id), addresses: ip ? [ip] : [] };
    },
    serverAddress(id) {
      return pollForAddress(
        async () => address((await requestJson(fetchFn, 'Vultr instance lookup', `${base}/instances/${id}`, token))?.instance),
        pollMs,
        maxPolls
      );
    },
    deleteServer: remove('Vultr instance delete', '/instances'),
    async deleteFirewall() {},
    reusedSshKeyIds: reused,
    deleteSshKey: async (id) => (reused.has(id) ? undefined : removeKey(id)),
    deleteSnapshot: remove('Vultr snapshot delete', '/snapshots'),
    async listLeftovers() {
      const instances = await pages('Vultr instance list', '/instances', 'instances');
      const keys = await pages('Vultr SSH key list', '/ssh-keys', 'ssh_keys');
      return [
        ...instances.filter((r) => hasPrefix(r.label)).map((r) => ({ kind: 'server' as const, id: String(r.id), name: String(r.label) })),
        ...keys.filter((r) => hasPrefix(r.name)).map((r) => ({ kind: 'sshKey' as const, id: String(r.id), name: String(r.name) })),
      ];
    },
  };
}

/** Client for a provider, or null when it isn't supported or its credentials aren't in the environment. */
export function snapshotSourceClientFor(provider: Provider, fetchFn: FetchLike = fetch): SnapshotSourceClient | null {
  if (!SNAPSHOT_PROVIDERS.includes(provider)) return null;
  switch (provider) {
    case 'digitalocean': {
      const token = firstEnv(['digitalocean_token', 'DIGITALOCEAN_TOKEN', 'TF_VAR_digitalocean_token']);
      return token ? digitalOceanSnapshotSource(token, fetchFn) : null;
    }
    case 'hetzner': {
      const token = firstEnv(['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token']);
      return token ? hetznerSnapshotSource(token, fetchFn) : null;
    }
    case 'vultr': {
      const token = firstEnv(['TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key']);
      return token ? vultrSnapshotSource(token, fetchFn) : null;
    }
    default:
      return null;
  }
}
