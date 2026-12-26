/**
 * Instance snapshots through each provider's API. Taken outside Terraform so `boundary-cli destroy`
 * doesn't delete them and they never show up in plans. Each command's `--cleanup` removes the ones
 * it took, and `boundary-cli snapshots <provider> --delete` removes any one.
 */
import type { Provider } from '../types/index';
import { resolveScalewayZone } from '../utils/scaleway-api';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SnapshotClient {
  /** Start a snapshot of the instance; returns the provider's snapshot (or image) id. */
  create(instanceId: string, description: string): Promise<string>;
  /** True once the snapshot can be restored from. Throws if the provider reports it failed. */
  isAvailable(snapshotId: string): Promise<boolean>;
  delete(snapshotId: string): Promise<void>;
  /** Every snapshot in the account (Scaleway: in the zone), oldest first as the provider returns them. */
  list(): Promise<SnapshotSummary[]>;
}

/** A snapshot as `boundary-cli snapshots` lists it. Fields the provider doesn't return are null. */
export interface SnapshotSummary {
  id: string;
  name: string;
  createdAt: string | null;
  sizeGb: number | null;
  /** Null where snapshots aren't regional (Vultr). */
  region: string | null;
  status: string | null;
  /** What it was taken of, e.g. the server's name, when the provider says. */
  source: string | null;
}

const MAX_PAGES = 100;

function gb(bytes: unknown): number | null {
  return typeof bytes === 'number' && bytes > 0 ? Math.round((bytes / 1024 ** 3) * 100) / 100 : null;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** The wait gave up while the provider was still making the snapshot; it carries on there. */
export class SnapshotTimeoutError extends SnapshotError {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotTimeoutError';
  }
}

/**
 * How long one run waits for a snapshot. A live snapshot of a large disk can take longer, which
 * `--snapshot-timeout` covers; a timed-out snapshot keeps going at the provider either way.
 */
export const DEFAULT_SNAPSHOT_TIMEOUT_MINUTES = 30;

/** Parse `--snapshot-timeout`: a whole number of minutes, at least 1. */
export function parseSnapshotTimeout(value: string): number {
  const v = value.trim();
  if (!/^\d+$/.test(v) || Number(v) < 1) {
    throw new Error(`--snapshot-timeout takes a whole number of minutes, at least 1 (got "${value}").`);
  }
  return Number(v);
}

export function firstEnv(names: string[]): string | undefined {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

export async function requestJson(
  fetchFn: FetchLike,
  label: string,
  url: string,
  token: string,
  init: { method?: string; body?: unknown; allowNotFound?: boolean; auth?: 'bearer' | 'x-auth-token' } = {}
): Promise<any> {
  const res = await fetchFn(url, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.auth === 'x-auth-token' ? { 'X-Auth-Token': token } : { Authorization: `Bearer ${token}` }),
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  if (res.status === 404 && init.allowNotFound) return {};
  if (!res.ok) {
    // Some APIs echo the credential back in error bodies; never let it reach a message or log.
    const body = token ? text.split(token).join('***') : text;
    throw new SnapshotError(`${label} failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

export function vultrSnapshotClient(token: string, fetchFn: FetchLike = fetch): SnapshotClient {
  const base = 'https://api.vultr.com/v2';
  return {
    async create(instanceId, description) {
      const body = await requestJson(fetchFn, 'Vultr snapshot create', `${base}/snapshots`, token, {
        method: 'POST',
        body: { instance_id: instanceId, description },
      });
      const id = body?.snapshot?.id;
      if (!id) throw new SnapshotError('Vultr snapshot create returned no id');
      return String(id);
    },
    async isAvailable(snapshotId) {
      const body = await requestJson(fetchFn, 'Vultr snapshot status', `${base}/snapshots/${snapshotId}`, token);
      const status = body?.snapshot?.status;
      if (status === 'complete') return true;
      if (status === 'failed' || status === 'error') {
        throw new SnapshotError(`Vultr snapshot ${snapshotId} is ${status}`);
      }
      return false;
    },
    async delete(snapshotId) {
      await requestJson(fetchFn, 'Vultr snapshot delete', `${base}/snapshots/${snapshotId}`, token, {
        method: 'DELETE',
        // Already deleted, for example in the provider's console.
        allowNotFound: true,
      });
    },
    async list() {
      const out: SnapshotSummary[] = [];
      let cursor = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const body = await requestJson(fetchFn, 'Vultr snapshot list', `${base}/snapshots?per_page=500${q}`, token);
        for (const s of body?.snapshots ?? []) {
          out.push({
            id: String(s.id),
            name: s.description ?? '',
            createdAt: s.date_created ?? null,
            sizeGb: gb(s.size),
            region: null,
            status: s.status ?? null,
            source: null,
          });
        }
        cursor = body?.meta?.links?.next ?? '';
        if (!cursor) break;
      }
      return out;
    },
  };
}

export function hetznerSnapshotClient(token: string, fetchFn: FetchLike = fetch): SnapshotClient {
  const base = 'https://api.hetzner.cloud/v1';
  return {
    async create(instanceId, description) {
      const body = await requestJson(
        fetchFn,
        'Hetzner snapshot create',
        `${base}/servers/${instanceId}/actions/create_image`,
        token,
        { method: 'POST', body: { type: 'snapshot', description } }
      );
      const id = body?.image?.id;
      if (!id) throw new SnapshotError('Hetzner create_image returned no image id');
      return String(id);
    },
    async isAvailable(snapshotId) {
      const body = await requestJson(fetchFn, 'Hetzner image status', `${base}/images/${snapshotId}`, token);
      const status = body?.image?.status;
      if (status === 'available') return true;
      if (status === 'unavailable') throw new SnapshotError(`Hetzner image ${snapshotId} is unavailable`);
      return false;
    },
    async delete(snapshotId) {
      await requestJson(fetchFn, 'Hetzner image delete', `${base}/images/${snapshotId}`, token, {
        method: 'DELETE',
        // Already deleted, for example in the provider's console.
        allowNotFound: true,
      });
    },
    async list() {
      // Snapshots only: backup images belong to their server and go with it.
      const out: SnapshotSummary[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const body = await requestJson(fetchFn, 'Hetzner image list', `${base}/images?type=snapshot&per_page=50&page=${page}`, token);
        for (const i of body?.images ?? []) {
          out.push({
            id: String(i.id),
            name: i.description ?? '',
            createdAt: i.created ?? null,
            sizeGb: typeof i.image_size === 'number' ? Math.round(i.image_size * 100) / 100 : null,
            region: null,
            status: i.status ?? null,
            source: i.created_from?.name ?? null,
          });
        }
        if (!body?.meta?.pagination?.next_page) break;
      }
      return out;
    },
  };
}

/**
 * DigitalOcean snapshots are droplet actions: the snapshot id only exists once the action
 * completes, so `create` returns `action:<actionId>:<dropletId>:<name>` until then.
 * `isAvailable` resolves it; callers persist whatever `resolveId` returns afterwards.
 */
export function digitalOceanSnapshotClient(token: string, fetchFn: FetchLike = fetch): SnapshotClient & {
  resolveId(pendingId: string): Promise<string>;
} {
  const base = 'https://api.digitalocean.com/v2';
  const parsePending = (id: string) => {
    const m = /^action:(\d+):(\d+):(.+)$/.exec(id);
    return m ? { actionId: m[1]!, dropletId: m[2]!, name: m[3]! } : null;
  };
  const client = {
    async create(instanceId: string, description: string) {
      const body = await requestJson(
        fetchFn,
        'DigitalOcean snapshot create',
        `${base}/droplets/${instanceId}/actions`,
        token,
        { method: 'POST', body: { type: 'snapshot', name: description } }
      );
      const actionId = body?.action?.id;
      if (!actionId) throw new SnapshotError('DigitalOcean snapshot action returned no id');
      return `action:${actionId}:${instanceId}:${description}`;
    },
    async isAvailable(snapshotId: string) {
      const pending = parsePending(snapshotId);
      if (!pending) return true;
      const body = await requestJson(fetchFn, 'DigitalOcean action status', `${base}/actions/${pending.actionId}`, token);
      const status = body?.action?.status;
      if (status === 'completed') return true;
      if (status === 'errored') throw new SnapshotError(`DigitalOcean snapshot action ${pending.actionId} errored`);
      return false;
    },
    async resolveId(snapshotId: string) {
      const pending = parsePending(snapshotId);
      if (!pending) return snapshotId;
      const body = await requestJson(
        fetchFn,
        'DigitalOcean droplet snapshots',
        `${base}/droplets/${pending.dropletId}/snapshots?per_page=200`,
        token
      );
      const match = (body?.snapshots ?? []).find((s: { name?: string }) => s.name === pending.name);
      if (!match?.id) throw new SnapshotError(`DigitalOcean snapshot "${pending.name}" not found after action completed`);
      return String(match.id);
    },
    async delete(snapshotId: string) {
      const id = await client.resolveId(snapshotId);
      await requestJson(fetchFn, 'DigitalOcean snapshot delete', `${base}/snapshots/${id}`, token, {
        method: 'DELETE',
        // Already deleted, for example in the provider's console.
        allowNotFound: true,
      });
    },
    async list() {
      // Droplet and volume snapshots both: DELETE /snapshots/{id} takes either.
      const out: SnapshotSummary[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const body = await requestJson(fetchFn, 'DigitalOcean snapshot list', `${base}/snapshots?per_page=200&page=${page}`, token);
        for (const s of body?.snapshots ?? []) {
          out.push({
            id: String(s.id),
            name: s.name ?? '',
            createdAt: s.created_at ?? null,
            sizeGb: typeof s.size_gigabytes === 'number' ? s.size_gigabytes : null,
            region: Array.isArray(s.regions) && s.regions.length > 0 ? s.regions.join(',') : null,
            status: null,
            source: s.resource_type && s.resource_id ? `${s.resource_type} ${s.resource_id}` : null,
          });
        }
        if (!body?.links?.pages?.next) break;
      }
      return out;
    },
  };
  return client;
}

/**
 * Scaleway snapshots are Block Storage snapshots of the server's root volume. `create` takes the
 * server id as Terraform stores it (`{zone}/{uuid}`) or bare, looks up the root volume and the
 * project through the Instance API, and returns the Block snapshot id.
 */
export function scalewaySnapshotClient(secretKey: string, zone: string, fetchFn: FetchLike = fetch): SnapshotClient {
  const instance = `https://api.scaleway.com/instance/v1/zones/${zone}`;
  const block = `https://api.scaleway.com/block/v1/zones/${zone}`;
  const opts = { auth: 'x-auth-token' as const };
  return {
    async create(instanceId, description) {
      const serverId = instanceId.includes('/') ? instanceId.slice(instanceId.lastIndexOf('/') + 1) : instanceId;
      const body = await requestJson(fetchFn, 'Scaleway server lookup', `${instance}/servers/${serverId}`, secretKey, opts);
      const volumes: Record<string, { id?: string; boot?: boolean }> = body?.server?.volumes ?? {};
      const root = Object.values(volumes).find((v) => v?.boot) ?? volumes['0'];
      if (!root?.id) throw new SnapshotError(`Scaleway server ${serverId} has no root volume`);
      const projectId = body?.server?.project;
      if (!projectId) throw new SnapshotError(`Scaleway server ${serverId} returned no project`);
      const snap = await requestJson(fetchFn, 'Scaleway snapshot create', `${block}/snapshots`, secretKey, {
        ...opts,
        method: 'POST',
        body: { volume_id: root.id, name: description, project_id: projectId },
      });
      if (!snap?.id) throw new SnapshotError('Scaleway snapshot create returned no id');
      return String(snap.id);
    },
    async isAvailable(snapshotId) {
      const body = await requestJson(fetchFn, 'Scaleway snapshot status', `${block}/snapshots/${snapshotId}`, secretKey, opts);
      const status = body?.status;
      if (status === 'available' || status === 'in_use') return true;
      if (status === 'error') throw new SnapshotError(`Scaleway snapshot ${snapshotId} is in error`);
      return false;
    },
    async delete(snapshotId) {
      await requestJson(fetchFn, 'Scaleway snapshot delete', `${block}/snapshots/${snapshotId}`, secretKey, {
        ...opts,
        method: 'DELETE',
        // Already deleted, for example in the provider's console.
        allowNotFound: true,
      });
    },
    async list() {
      // Block Storage snapshots in this zone, the kind `create` takes.
      const out: SnapshotSummary[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const body = await requestJson(fetchFn, 'Scaleway snapshot list', `${block}/snapshots?page=${page}&page_size=100`, secretKey, opts);
        const snaps = body?.snapshots ?? [];
        for (const s of snaps) {
          out.push({
            id: String(s.id),
            name: s.name ?? '',
            createdAt: s.created_at ?? null,
            sizeGb: gb(s.size),
            region: s.zone ?? zone,
            status: s.status ?? null,
            source: s.parent_volume?.name ?? null,
          });
        }
        const total = typeof body?.total_count === 'number' ? body.total_count : out.length;
        if (snaps.length === 0 || out.length >= total) break;
      }
      return out;
    },
  };
}

/** Snapshot client for a provider, using the token deploy's credential loading put in the environment. */
export function snapshotClientFor(provider: Provider, fetchFn: FetchLike = fetch): SnapshotClient {
  switch (provider) {
    case 'vultr': {
      const token = firstEnv(['TF_VAR_vultr_api_key', 'VULTR_API_KEY', 'vultr_api_key']);
      if (!token) throw new SnapshotError('Vultr API key not found (vultr_api_key in .env.vultr)');
      return vultrSnapshotClient(token, fetchFn);
    }
    case 'hetzner': {
      const token = firstEnv(['TF_VAR_hcloud_token', 'HCLOUD_TOKEN', 'hcloud_token']);
      if (!token) throw new SnapshotError('Hetzner token not found (hcloud_token in .env.hetzner)');
      return hetznerSnapshotClient(token, fetchFn);
    }
    case 'digitalocean': {
      const token = firstEnv(['TF_VAR_digitalocean_token', 'DIGITALOCEAN_TOKEN', 'digitalocean_token']);
      if (!token) throw new SnapshotError('DigitalOcean token not found (digitalocean_token in .env.digitalocean)');
      return digitalOceanSnapshotClient(token, fetchFn);
    }
    case 'scaleway': {
      const secretKey = firstEnv(['TF_VAR_scaleway_secret_key', 'SCW_SECRET_KEY', 'scaleway_secret_key']);
      if (!secretKey) throw new SnapshotError('Scaleway secret key not found (scaleway_secret_key in .env.scw)');
      const zone = resolveScalewayZone(
        firstEnv(['TF_VAR_scaleway_region', 'SCW_DEFAULT_REGION', 'scaleway_region']),
        firstEnv(['TF_VAR_scaleway_zone', 'SCW_DEFAULT_ZONE', 'scaleway_zone'])
      );
      if ('error' in zone) throw new SnapshotError(zone.error);
      return scalewaySnapshotClient(secretKey, zone.zone, fetchFn);
    }
    default:
      throw new SnapshotError(`Snapshots are not supported for provider ${provider}`);
  }
}

/** Poll until the snapshot is available, for up to `timeoutMs` (default 30 minutes). */
export async function waitForSnapshot(
  client: SnapshotClient,
  snapshotId: string,
  opts: { intervalMs?: number; timeoutMs?: number; onWait?: (elapsedMs: number) => void } = {}
): Promise<void> {
  const interval = opts.intervalMs ?? 15_000;
  const timeout = opts.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MINUTES * 60_000;
  const start = Date.now();
  for (;;) {
    if (await client.isAvailable(snapshotId)) return;
    const elapsed = Date.now() - start;
    if (elapsed > timeout) {
      throw new SnapshotTimeoutError(
        `Snapshot ${snapshotId} is still in progress at the provider after ${Math.round(elapsed / 60_000)} min. ` +
          'It carries on there, and --resume waits for the same snapshot; add --snapshot-timeout <minutes> to wait longer.'
      );
    }
    opts.onWait?.(elapsed);
    await new Promise((r) => setTimeout(r, interval));
  }
}
