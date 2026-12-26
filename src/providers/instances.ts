/**
 * Provider instances found by address, for `archive --host`: what the plan shows, and the API
 * calls `--destroy` makes. One client per provider; adding a provider means adding a client.
 */
import type { Provider } from '../types/index';
import { METADATA_ENDPOINTS } from '../utils/host-inventory';
import { requestJson, firstEnv, type FetchLike } from './snapshots';
import { SCALEWAY_ZONES, resolveScalewayZone } from '../utils/scaleway-api';

export { METADATA_ENDPOINTS };

export interface InstanceDetails {
  provider: Provider;
  id: string;
  label: string;
  region: string | null;
  plan: string | null;
  createdAt: string | null;
  addresses: string[];
  /** Block volumes attached to the instance. */
  volumes: { id: string; name: string; bytes: number }[];
  /** Reserved, floating or flexible IPs attached to it, which outlive it and keep billing. */
  reservedIps: string[];
  /** Whether provider backups are enabled. */
  backups: boolean;
}

export type PowerState = 'running' | 'stopped' | 'other';

/** One instance on the account, as the picker lists it. */
export interface InstanceSummary {
  provider: Provider;
  id: string;
  label: string;
  region: string | null;
  plan: string | null;
  createdAt: string | null;
  /** Public IPv4 first, then IPv6. */
  addresses: string[];
  state: PowerState;
  /** The provider's own state string, shown in the list. */
  providerState: string;
}

export interface PowerOptions {
  pollMs?: number;
  timeoutMs?: number;
  /** How long a graceful shutdown gets before the hard power-off. */
  gracefulMs?: number;
}

export interface InstanceClient {
  findByAddress(address: string): Promise<InstanceDetails[]>;
  listInstances(): Promise<InstanceSummary[]>;
  /** Resolves once the provider reports it running. An instance already running is left alone. */
  powerOn(id: string): Promise<void>;
  /** Graceful shutdown where the provider has one, hard power-off after the graceful wait; resolves once stopped. Already stopped or gone: returns at once. */
  powerOff(id: string): Promise<void>;
  /** The instance with its volumes, reserved IPs and backups, or null when it doesn't exist. */
  instanceDetails(id: string): Promise<InstanceDetails | null>;
  /** An instance that is already gone counts as deleted. */
  deleteInstance(id: string): Promise<void>;
  /** A volume that is already gone counts as deleted. */
  deleteVolume(id: string): Promise<void>;
}

export const PROVIDER_NAMES: Partial<Record<Provider, string>> = {
  vultr: 'Vultr',
  hetzner: 'Hetzner',
  digitalocean: 'DigitalOcean',
  scaleway: 'Scaleway',
};

function providerName(p: Provider): string {
  return PROVIDER_NAMES[p] ?? p;
}

/**
 * Find the instance with this address at each provider a client is given for, and decide
 * whether `--destroy` may delete it: exactly one match across all providers, every provider
 * searched, and the server's own metadata ID equal to the API's. Otherwise `destroyRefusal`
 * says why; the archive itself goes ahead either way.
 */
/** The ID the server's metadata service reports: Scaleway IDs here carry a `zone/` prefix that metadata doesn't. */
export function bareInstanceId(i: Pick<InstanceDetails, 'provider' | 'id'>): string {
  return i.provider === 'scaleway' ? (i.id.split('/').pop() ?? i.id) : i.id;
}

export async function matchInstance(params: {
  address: string;
  metadata: { provider: Provider; id: string } | null;
  only?: Provider;
  clients: Partial<Record<Provider, InstanceClient>>;
}): Promise<{ instance: InstanceDetails | null; destroyRefusal: string | null; warnings: string[] }> {
  const { address, metadata, only } = params;
  const warnings: string[] = [];
  const entries = (Object.entries(params.clients) as Array<[Provider, InstanceClient | undefined]>).filter(
    (e): e is [Provider, InstanceClient] => Boolean(e[1]) && (!only || e[0] === only)
  );
  if (only && entries.length === 0) {
    return {
      instance: null,
      destroyRefusal: `No ${providerName(only)} credentials were found, so the server can't be matched to a ${providerName(only)} instance.`,
      warnings,
    };
  }
  if (entries.length === 0) {
    return {
      instance: null,
      destroyRefusal: 'No provider credentials were found (.env.vultr, .env.hetzner, .env.digitalocean or .env.scw), so the server can\'t be matched to an instance.',
      warnings,
    };
  }
  const matches: InstanceDetails[] = [];
  const failed: Provider[] = [];
  for (const [provider, client] of entries) {
    try {
      matches.push(...(await client.findByAddress(address)));
    } catch (err) {
      failed.push(provider);
      warnings.push(`Couldn't search ${providerName(provider)} for ${address}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (matches.length === 0 && failed.length > 0) {
    return { instance: null, destroyRefusal: `${failed.map(providerName).join(', ')} couldn't be searched for ${address}.`, warnings };
  }
  if (matches.length === 0) {
    const searched = entries.map(([p]) => providerName(p)).join(', ');
    return { instance: null, destroyRefusal: `No instance at ${searched} has the address ${address}.`, warnings };
  }
  if (matches.length > 1) {
    const list = matches.map((m) => `${m.label} (${m.provider} ${m.id})`).join(', ');
    return { instance: null, destroyRefusal: `${address} matches more than one instance: ${list}.`, warnings };
  }
  const instance = matches[0]!;
  let destroyRefusal: string | null = null;
  if (failed.length > 0) {
    destroyRefusal = `${failed.map(providerName).join(', ')} couldn't be searched, so ${instance.label} may not be the only instance with ${address}.`;
  } else if (!metadata) {
    destroyRefusal = `The server's metadata service gave no instance ID, so it can't be confirmed to be ${instance.provider} instance ${instance.id}.`;
  } else if (metadata.provider !== instance.provider || metadata.id !== bareInstanceId(instance)) {
    destroyRefusal =
      `The server's metadata says it is ${metadata.provider} instance ${metadata.id}, but ${address} belongs to ` +
      `${instance.provider} instance ${instance.id}.`;
  }
  return { instance, destroyRefusal, warnings };
}

const GB = 1024 ** 3;

type StateRead = { state: PowerState; providerState: string } | null;

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m >= 1 ? `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
}

/** Poll until the instance reaches `want`; `gone` when it no longer exists. */
async function waitForState(
  read: () => Promise<StateRead>,
  want: PowerState,
  what: string,
  opts: PowerOptions,
  timeoutMs = opts.timeoutMs ?? 10 * 60_000
): Promise<'reached' | 'gone'> {
  const started = Date.now();
  for (;;) {
    const s = await read();
    if (!s) return 'gone';
    if (s.state === want) return 'reached';
    if (Date.now() - started > timeoutMs) {
      throw new Error(`${what} didn't ${want === 'running' ? 'start' : 'stop'} within ${minutes(timeoutMs)} (state ${s.providerState})`);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 5_000));
  }
}

/**
 * powerOn and powerOff from a provider's read and action calls. Without a graceful call, the
 * hard one is used at once. With one, the hard call follows if the instance hasn't stopped
 * within `gracefulMs`.
 */
function powerCalls(
  name: string,
  calls: {
    read(id: string): Promise<StateRead>;
    start(id: string): Promise<void>;
    graceful?: (id: string) => Promise<void>;
    hard(id: string): Promise<void>;
  },
  opts: PowerOptions
): Pick<InstanceClient, 'powerOn' | 'powerOff'> {
  return {
    async powerOn(id) {
      const s = await calls.read(id);
      if (!s) throw new Error(`${name} instance ${id} no longer exists`);
      if (s.state === 'running') return;
      await calls.start(id);
      if ((await waitForState(() => calls.read(id), 'running', `${name} instance ${id}`, opts)) === 'gone') {
        throw new Error(`${name} instance ${id} no longer exists`);
      }
    },
    async powerOff(id) {
      const s = await calls.read(id);
      if (!s || s.state === 'stopped') return;
      const what = `${name} instance ${id}`;
      if (calls.graceful) {
        await calls.graceful(id);
        try {
          await waitForState(() => calls.read(id), 'stopped', what, opts, opts.gracefulMs ?? 120_000);
          return;
        } catch {
          // Not stopped within the graceful wait: power it off.
        }
      }
      await calls.hard(id);
      await waitForState(() => calls.read(id), 'stopped', what, opts);
    },
  };
}

/*
 * Provider behavior, checked against the API docs on 2026-12-04:
 *
 * Vultr (https://www.vultr.com/api/): GET /v2/instances?main_ip= filters by address; pages by
 * meta.links.next as `cursor`. DELETE /v2/instances/{id} returns 204. Reserved IPs stay on the
 * account. The instance response has no backups field, so backups are read from
 * GET /v2/backups?instance_id=. After a destroy Vultr keeps the two most recent backups
 * (docs.vultr.com "How can I destroy my instance while maintaining its backups").
 *
 * Hetzner (https://docs.hetzner.cloud): no IP filter, so GET /v1/servers is paged
 * (meta.pagination.next_page) and filtered here. DELETE /v1/servers/{id} returns 200 with an
 * action and detaches volumes, floating IPs and primary IPs; primary IPs with auto_delete go
 * with it. Backup images are bound to the server and deleted with it; snapshots stay.
 * backup_window is non-null when backups are on. A volume must be detached to be deleted.
 *
 * DigitalOcean (https://docs.digitalocean.com/reference/api/): no IP filter on
 * GET /v2/droplets (links.pages.next). DELETE /v2/droplets/{id} returns 204 and keeps volumes;
 * automated backups stay until their retention ends (docs "Destroy a Droplet").
 * features includes "backups" when they are on.
 *
 * Scaleway (Instance API v1): servers are listed per zone and filtered here. The API reference
 * doesn't say a running server can be deleted, so the client powers it off, waits for
 * `stopped`, then DELETEs it. `terminate` would delete local volumes in one call but its
 * effect on flexible IPs isn't documented, so it isn't used. Local (l_ssd, scratch) volumes are
 * part of the server and deleted after it; SBS volumes are kept unless --destroy-volumes.
 * Scaleway has no automatic backups. The metadata service's /conf `ID=` line isn't in
 * Scaleway's docs (cloud-init reads `id` from /conf?format=json); without it the server's
 * metadata ID is unknown and --destroy refuses.
 */

export function vultrInstanceClient(token: string, fetchFn: FetchLike = fetch, opts: PowerOptions = {}): InstanceClient {
  const base = 'https://api.vultr.com/v2';
  const pages = async (label: string, url: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    let cursor = '';
    for (;;) {
      const sep = url.includes('?') ? '&' : '?';
      const body = await requestJson(fetchFn, label, `${url}${sep}per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, token);
      out.push(...(body?.[key] ?? []));
      cursor = body?.meta?.links?.next ?? '';
      if (!cursor) return out;
    }
  };
  const vultrState = (p: string | undefined): PowerState => (p === 'running' ? 'running' : p === 'stopped' ? 'stopped' : 'other');
  const details = async (i: any, reserved: any[]): Promise<InstanceDetails> => {
    const id = String(i.id);
    const blocks = await pages('Vultr block storage', `${base}/blocks?instance-id=${encodeURIComponent(id)}`, 'blocks');
    const backups = await pages('Vultr backups', `${base}/backups?instance_id=${encodeURIComponent(id)}`, 'backups');
    return {
      provider: 'vultr',
      id,
      label: String(i.label || i.hostname || id),
      region: i.region ?? null,
      plan: i.plan ?? null,
      createdAt: i.date_created ?? null,
      addresses: [i.main_ip, i.v6_main_ip].filter((a: string | undefined) => a && a !== '0.0.0.0'),
      volumes: blocks.filter((b) => b.attached_to_instance === id).map((b) => ({ id: String(b.id), name: String(b.label || b.id), bytes: Number(b.size_gb ?? 0) * GB })),
      reservedIps: reserved.filter((r) => r.instance_id === id).map((r) => String(r.subnet)),
      backups: backups.length > 0,
    };
  };
  return {
    async listInstances() {
      const instances = await pages('Vultr instance list', `${base}/instances`, 'instances');
      return instances.map((i) => ({
        provider: 'vultr' as const,
        id: String(i.id),
        label: String(i.label || i.hostname || i.id),
        region: i.region ?? null,
        plan: i.plan ?? null,
        createdAt: i.date_created ?? null,
        addresses: [i.main_ip, i.v6_main_ip].filter((a: string | undefined) => a && a !== '0.0.0.0'),
        state: vultrState(i.power_status),
        providerState: String(i.power_status ?? i.status ?? 'unknown'),
      }));
    },
    // POST /start restarts an instance that is already running (govultr), so powerOn reads first.
    ...powerCalls(
      'Vultr',
      {
        read: async (id) => {
          const i = (await requestJson(fetchFn, 'Vultr instance lookup', `${base}/instances/${id}`, token, { allowNotFound: true }))?.instance;
          return i ? { state: vultrState(i.power_status), providerState: String(i.power_status ?? 'unknown') } : null;
        },
        start: async (id) => void (await requestJson(fetchFn, 'Vultr instance start', `${base}/instances/${id}/start`, token, { method: 'POST' })),
        hard: async (id) => void (await requestJson(fetchFn, 'Vultr instance halt', `${base}/instances/${id}/halt`, token, { method: 'POST', allowNotFound: true })),
      },
      opts
    ),
    async findByAddress(address) {
      const instances = await pages('Vultr instance list', `${base}/instances?main_ip=${encodeURIComponent(address)}`, 'instances');
      const matched = instances.filter((i) => i.main_ip === address || i.v6_main_ip === address);
      if (matched.length === 0) return [];
      const reserved = await pages('Vultr reserved IPs', `${base}/reserved-ips`, 'reserved_ips');
      const out: InstanceDetails[] = [];
      for (const i of matched) out.push(await details(i, reserved));
      return out;
    },
    async instanceDetails(id) {
      const i = (await requestJson(fetchFn, 'Vultr instance lookup', `${base}/instances/${id}`, token, { allowNotFound: true }))?.instance;
      if (!i) return null;
      return details(i, await pages('Vultr reserved IPs', `${base}/reserved-ips`, 'reserved_ips'));
    },
    async deleteInstance(id) {
      await requestJson(fetchFn, 'Vultr instance delete', `${base}/instances/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
    async deleteVolume(id) {
      await requestJson(fetchFn, 'Vultr block storage delete', `${base}/blocks/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
  };
}

export function hetznerInstanceClient(token: string, fetchFn: FetchLike = fetch, opts: PowerOptions = {}): InstanceClient {
  const base = 'https://api.hetzner.cloud/v1';
  const pages = async (label: string, path: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    for (let page = 1; ; ) {
      const body = await requestJson(fetchFn, label, `${base}${path}?per_page=50&page=${page}`, token);
      out.push(...(body?.[key] ?? []));
      const next = body?.meta?.pagination?.next_page;
      if (!next) return out;
      page = Number(next);
    }
  };
  /** IPv6 is a /64 network; an address in it belongs to the server. */
  const inV6 = (net: string | undefined, address: string) => {
    if (!net || !address.includes(':')) return false;
    const prefix = net.split('/')[0]!.replace(/::$/, '').split(':').slice(0, 4).join(':').toLowerCase();
    return address.toLowerCase().startsWith(`${prefix}:`) || address.toLowerCase() === net.split('/')[0]!.toLowerCase();
  };
  const hetznerState = (st: string | undefined): PowerState => (st === 'running' ? 'running' : st === 'off' ? 'stopped' : 'other');
  const details = (s: any, volumes: any[], floating: any[]): InstanceDetails => ({
    provider: 'hetzner',
    id: String(s.id),
    label: String(s.name),
    region: s.location?.name ?? null,
    plan: s.server_type?.name ?? null,
    createdAt: s.created ?? null,
    addresses: [s.public_net?.ipv4?.ip, s.public_net?.ipv6?.ip?.split('/')[0]].filter(Boolean),
    volumes: volumes
      .filter((v) => (v.assignee?.id ?? v.server) === s.id)
      .map((v) => ({ id: String(v.id), name: String(v.name), bytes: Number(v.size ?? 0) * GB })),
    reservedIps: floating.filter((f) => f.server === s.id).map((f) => String(f.ip)),
    backups: s.backup_window != null,
  });
  const action = (label: string, verb: string) => async (id: string) =>
    void (await requestJson(fetchFn, label, `${base}/servers/${id}/actions/${verb}`, token, { method: 'POST' }));
  return {
    async listInstances() {
      return (await pages('Hetzner server list', '/servers', 'servers')).map((s) => ({
        provider: 'hetzner' as const,
        id: String(s.id),
        label: String(s.name),
        region: s.location?.name ?? null,
        plan: s.server_type?.name ?? null,
        createdAt: s.created ?? null,
        addresses: [s.public_net?.ipv4?.ip, s.public_net?.ipv6?.ip?.split('/')[0]].filter(Boolean),
        state: hetznerState(s.status),
        providerState: String(s.status ?? 'unknown'),
      }));
    },
    ...powerCalls(
      'Hetzner',
      {
        read: async (id) => {
          const s = (await requestJson(fetchFn, 'Hetzner server lookup', `${base}/servers/${id}`, token, { allowNotFound: true }))?.server;
          return s ? { state: hetznerState(s.status), providerState: String(s.status ?? 'unknown') } : null;
        },
        start: action('Hetzner server poweron', 'poweron'),
        graceful: action('Hetzner server shutdown', 'shutdown'),
        hard: action('Hetzner server poweroff', 'poweroff'),
      },
      opts
    ),
    async findByAddress(address) {
      const servers = (await pages('Hetzner server list', '/servers', 'servers')).filter(
        (s) => s.public_net?.ipv4?.ip === address || inV6(s.public_net?.ipv6?.ip, address)
      );
      if (servers.length === 0) return [];
      const volumes = await pages('Hetzner volumes', '/volumes', 'volumes');
      const floating = await pages('Hetzner floating IPs', '/floating_ips', 'floating_ips');
      return servers.map((s) => details(s, volumes, floating));
    },
    async instanceDetails(id) {
      const s = (await requestJson(fetchFn, 'Hetzner server lookup', `${base}/servers/${id}`, token, { allowNotFound: true }))?.server;
      if (!s) return null;
      return details(s, await pages('Hetzner volumes', '/volumes', 'volumes'), await pages('Hetzner floating IPs', '/floating_ips', 'floating_ips'));
    },
    async deleteInstance(id) {
      await requestJson(fetchFn, 'Hetzner server delete', `${base}/servers/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
    async deleteVolume(id) {
      await requestJson(fetchFn, 'Hetzner volume delete', `${base}/volumes/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
  };
}

export function digitalOceanInstanceClient(token: string, fetchFn: FetchLike = fetch, opts: PowerOptions = {}): InstanceClient {
  const base = 'https://api.digitalocean.com/v2';
  const pages = async (label: string, path: string, key: string): Promise<any[]> => {
    const out: any[] = [];
    for (let page = 1; ; page++) {
      const body = await requestJson(fetchFn, label, `${base}${path}?per_page=200&page=${page}`, token);
      out.push(...(body?.[key] ?? []));
      if (!body?.links?.pages?.next) return out;
    }
  };
  const publicIps = (d: any): string[] =>
    [...(d.networks?.v4 ?? []), ...(d.networks?.v6 ?? [])].filter((n: any) => n.type === 'public').map((n: any) => String(n.ip_address));
  const doState = (st: string | undefined): PowerState => (st === 'active' ? 'running' : st === 'off' ? 'stopped' : 'other');
  const details = (d: any, volumes: any[], reserved: any[]): InstanceDetails => ({
    provider: 'digitalocean',
    id: String(d.id),
    label: String(d.name),
    region: d.region?.slug ?? null,
    plan: d.size_slug ?? null,
    createdAt: d.created_at ?? null,
    addresses: publicIps(d),
    volumes: volumes
      .filter((v) => (v.droplet_ids ?? []).includes(d.id))
      .map((v) => ({ id: String(v.id), name: String(v.name), bytes: Number(v.size_gigabytes ?? 0) * GB })),
    reservedIps: reserved.filter((r) => r.droplet?.id === d.id).map((r) => String(r.ip)),
    backups: (d.features ?? []).includes('backups'),
  });
  const action = (label: string, type: string) => async (id: string) =>
    void (await requestJson(fetchFn, label, `${base}/droplets/${id}/actions`, token, { method: 'POST', body: { type } }));
  return {
    async listInstances() {
      return (await pages('DigitalOcean droplet list', '/droplets', 'droplets')).map((d) => ({
        provider: 'digitalocean' as const,
        id: String(d.id),
        label: String(d.name),
        region: d.region?.slug ?? null,
        plan: d.size_slug ?? null,
        createdAt: d.created_at ?? null,
        addresses: publicIps(d),
        state: doState(d.status),
        providerState: String(d.status ?? 'unknown'),
      }));
    },
    ...powerCalls(
      'DigitalOcean',
      {
        read: async (id) => {
          const d = (await requestJson(fetchFn, 'DigitalOcean droplet lookup', `${base}/droplets/${id}`, token, { allowNotFound: true }))?.droplet;
          return d ? { state: doState(d.status), providerState: String(d.status ?? 'unknown') } : null;
        },
        start: action('DigitalOcean droplet power_on', 'power_on'),
        graceful: action('DigitalOcean droplet shutdown', 'shutdown'),
        hard: action('DigitalOcean droplet power_off', 'power_off'),
      },
      opts
    ),
    async findByAddress(address) {
      const droplets = (await pages('DigitalOcean droplet list', '/droplets', 'droplets')).filter((d) => publicIps(d).includes(address));
      if (droplets.length === 0) return [];
      const volumes = await pages('DigitalOcean volumes', '/volumes', 'volumes');
      const reserved = await pages('DigitalOcean reserved IPs', '/reserved_ips', 'reserved_ips');
      return droplets.map((d) => details(d, volumes, reserved));
    },
    async instanceDetails(id) {
      const d = (await requestJson(fetchFn, 'DigitalOcean droplet lookup', `${base}/droplets/${id}`, token, { allowNotFound: true }))?.droplet;
      if (!d) return null;
      return details(d, await pages('DigitalOcean volumes', '/volumes', 'volumes'), await pages('DigitalOcean reserved IPs', '/reserved_ips', 'reserved_ips'));
    },
    async deleteInstance(id) {
      await requestJson(fetchFn, 'DigitalOcean droplet delete', `${base}/droplets/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
    async deleteVolume(id) {
      await requestJson(fetchFn, 'DigitalOcean volume delete', `${base}/volumes/${id}`, token, { method: 'DELETE', allowNotFound: true });
    },
  };
}

/** Scaleway IDs are `<zone>/<uuid>`, as Terraform stores them, so delete calls know the zone. */
export function scalewayInstanceClient(
  secretKey: string,
  zones: readonly string[],
  fetchFn: FetchLike = fetch,
  opts: PowerOptions = {}
): InstanceClient {
  const api = (zone: string) => `https://api.scaleway.com/instance/v1/zones/${zone}`;
  const auth = { auth: 'x-auth-token' as const };
  const split = (id: string) => {
    const at = id.lastIndexOf('/');
    if (at < 0) throw new Error(`Scaleway ID ${id} has no zone`);
    return { zone: id.slice(0, at), uuid: id.slice(at + 1) };
  };
  const local = (v: any) => v?.volume_type === 'l_ssd' || v?.volume_type === 'scratch';
  const scwState = (st: string | undefined): PowerState =>
    st === 'running' ? 'running' : st === 'stopped' || st === 'stopped in place' ? 'stopped' : 'other';
  const listZone = async (zone: string): Promise<any[]> => {
    const out: any[] = [];
    for (let page = 1; ; page++) {
      const res = await fetchFn(`${api(zone)}/servers?per_page=100&page=${page}`, { headers: { 'X-Auth-Token': secretKey } });
      const text = await res.text();
      if (!res.ok) throw new Error(`Scaleway server list in ${zone} failed: HTTP ${res.status} ${text.split(secretKey).join('***').slice(0, 300)}`);
      const servers: any[] = (text ? JSON.parse(text) : {}).servers ?? [];
      out.push(...servers);
      const total = Number(res.headers.get('x-total-count') ?? servers.length);
      if (servers.length === 0 || page * 100 >= total) return out;
    }
  };
  const details = (zone: string, s: any): InstanceDetails => {
    const ips: any[] = s.public_ips ?? (s.public_ip ? [s.public_ip] : []);
    const volumes = Object.values(s.volumes ?? {}) as any[];
    return {
      provider: 'scaleway',
      id: `${zone}/${s.id}`,
      label: String(s.name),
      region: s.zone ?? zone,
      plan: s.commercial_type ?? null,
      createdAt: s.creation_date ?? null,
      addresses: ips.map((ip) => String(ip.address)),
      volumes: volumes
        .filter((v) => !local(v))
        .map((v) => ({ id: `${zone}/${v.id}`, name: `${v.name ?? v.id}${v.boot ? ' (boot)' : ''}`, bytes: Number(v.size ?? 0) })),
      reservedIps: ips.filter((ip) => ip.dynamic === false).map((ip) => String(ip.address)),
      backups: false,
    };
  };
  const serverAction = (label: string, action: string) => async (id: string) => {
    const { zone, uuid } = split(id);
    await requestJson(fetchFn, label, `${api(zone)}/servers/${uuid}/action`, secretKey, { ...auth, method: 'POST', body: { action } });
  };
  return {
    async listInstances() {
      const out: InstanceSummary[] = [];
      for (const zone of zones) {
        for (const s of await listZone(zone)) {
          const ips: any[] = s.public_ips ?? (s.public_ip ? [s.public_ip] : []);
          out.push({
            provider: 'scaleway',
            id: `${zone}/${s.id}`,
            label: String(s.name),
            region: s.zone ?? zone,
            plan: s.commercial_type ?? null,
            createdAt: s.creation_date ?? null,
            addresses: ips.map((ip) => String(ip.address)).sort((a, b) => Number(a.includes(':')) - Number(b.includes(':'))),
            state: scwState(s.state),
            providerState: String(s.state ?? 'unknown'),
          });
        }
      }
      return out;
    },
    ...powerCalls(
      'Scaleway',
      {
        read: async (id) => {
          const { zone, uuid } = split(id);
          const s = (await requestJson(fetchFn, 'Scaleway server lookup', `${api(zone)}/servers/${uuid}`, secretKey, { ...auth, allowNotFound: true }))?.server;
          return s ? { state: scwState(s.state), providerState: String(s.state ?? 'unknown') } : null;
        },
        start: serverAction('Scaleway server poweron', 'poweron'),
        hard: serverAction('Scaleway server poweroff', 'poweroff'),
      },
      opts
    ),
    async findByAddress(address) {
      const out: InstanceDetails[] = [];
      for (const zone of zones) {
        for (const s of await listZone(zone)) {
          const ips: any[] = s.public_ips ?? (s.public_ip ? [s.public_ip] : []);
          if (!ips.some((ip) => ip?.address === address)) continue;
          out.push(details(zone, s));
        }
      }
      return out;
    },
    async instanceDetails(id) {
      const { zone, uuid } = split(id);
      const s = (await requestJson(fetchFn, 'Scaleway server lookup', `${api(zone)}/servers/${uuid}`, secretKey, { ...auth, allowNotFound: true }))?.server;
      return s ? details(zone, s) : null;
    },
    async deleteInstance(id) {
      const { zone, uuid } = split(id);
      const read = async () => (await requestJson(fetchFn, 'Scaleway server lookup', `${api(zone)}/servers/${uuid}`, secretKey, { ...auth, allowNotFound: true }))?.server;
      let server = await read();
      if (!server) return;
      const localVolumes = (Object.values(server.volumes ?? {}) as any[]).filter(local).map((v) => String(v.id));
      if (server.state !== 'stopped') {
        if (server.state === 'running') {
          await requestJson(fetchFn, 'Scaleway server poweroff', `${api(zone)}/servers/${uuid}/action`, secretKey, { ...auth, method: 'POST', body: { action: 'poweroff' } });
        }
        const started = Date.now();
        while (server && server.state !== 'stopped') {
          if (Date.now() - started > (opts.timeoutMs ?? 10 * 60_000)) throw new Error(`Scaleway server ${uuid} didn't stop within 10 minutes (state ${server.state})`);
          await new Promise((r) => setTimeout(r, opts.pollMs ?? 5_000));
          server = await read();
        }
        if (!server) return;
      }
      await requestJson(fetchFn, 'Scaleway server delete', `${api(zone)}/servers/${uuid}`, secretKey, { ...auth, method: 'DELETE', allowNotFound: true });
      for (const v of localVolumes) {
        await requestJson(fetchFn, 'Scaleway local volume delete', `${api(zone)}/volumes/${v}`, secretKey, { ...auth, method: 'DELETE', allowNotFound: true });
      }
    },
    async deleteVolume(id) {
      const { zone, uuid } = split(id);
      await requestJson(fetchFn, 'Scaleway volume delete', `https://api.scaleway.com/block/v1/zones/${zone}/volumes/${uuid}`, secretKey, { ...auth, method: 'DELETE', allowNotFound: true });
    },
  };
}

/** What the plan says about the provider's backups once the instance is deleted. */
export function backupNote(provider: Provider): string {
  switch (provider) {
    case 'vultr':
      return 'Vultr auto backups are on; after the instance is deleted Vultr keeps its two most recent backups, which bill until you delete them.';
    case 'hetzner':
      return 'Hetzner backups are on; they are deleted with the server.';
    case 'digitalocean':
      return 'DigitalOcean backups are on; they stay until their retention period ends.';
    default:
      return `${PROVIDER_NAMES[provider] ?? provider} backups are on.`;
  }
}

/** The instance client for a provider, using the credentials deploy loads, or null when they aren't set. */
export function instanceClientFor(provider: Provider, fetchFn: FetchLike = fetch): InstanceClient | null {
  switch (provider) {
    case 'vultr': {
      const t = firstEnv(['TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key']);
      return t ? vultrInstanceClient(t, fetchFn) : null;
    }
    case 'hetzner': {
      const t = firstEnv(['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token']);
      return t ? hetznerInstanceClient(t, fetchFn) : null;
    }
    case 'digitalocean': {
      const t = firstEnv(['TF_VAR_digitalocean_token', 'DIGITALOCEAN_TOKEN', 'digitalocean_token']);
      return t ? digitalOceanInstanceClient(t, fetchFn) : null;
    }
    case 'scaleway': {
      const key = firstEnv(['TF_VAR_scaleway_secret_key', 'SCW_SECRET_KEY', 'scaleway_secret_key']);
      if (!key) return null;
      const region = firstEnv(['TF_VAR_scaleway_region', 'SCW_DEFAULT_REGION', 'scaleway_region']);
      // it-mil-1 is in the Instance API's zone list but not in deploy's region table.
      let zones: readonly string[] = [...SCALEWAY_ZONES, 'it-mil-1'];
      if (region) {
        const r = resolveScalewayZone(region, undefined);
        zones = 'error' in r ? SCALEWAY_ZONES : SCALEWAY_ZONES.filter((z) => z.startsWith(`${region}-`) || z === r.zone);
      }
      return scalewayInstanceClient(key, zones, fetchFn);
    }
    default:
      return null;
  }
}
