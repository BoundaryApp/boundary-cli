/**
 * Read-only Hetzner Cloud API helpers for discovering resource IDs (import recovery).
 * https://docs.hetzner.cloud/
 */

import axios, { type AxiosInstance } from 'axios';

export interface HetznerServer {
  id: number;
  name: string;
}

export interface HetznerVolume {
  id: number;
  name: string;
}

export interface HetznerSshKey {
  id: number;
  name: string;
  fingerprint: string;
}

function createClient(token: string): AxiosInstance {
  return axios.create({
    baseURL: 'https://api.hetzner.cloud/v1',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    timeout: 60_000
  });
}

interface HetznerPagination {
  page: number;
  per_page: number;
  total_pages?: number;
  next_page?: number | null;
}

async function fetchAllPages<T>(
  client: AxiosInstance,
  path: string,
  resultKey: string
): Promise<T[]> {
  const out: T[] = [];
  let page = 1;
  const perPage = 50;
  const maxPage = 500;
  while (page <= maxPage) {
    const res = await client.get<{
      [k: string]: unknown;
      meta?: { pagination?: HetznerPagination };
    }>(path, { params: { page, per_page: perPage } });
    const data = res.data[resultKey];
    if (Array.isArray(data)) {
      out.push(...(data as T[]));
    }
    const pag = res.data.meta?.pagination;
    const totalPages = pag?.total_pages;
    if (totalPages !== undefined && page >= totalPages) break;
    if (pag?.next_page != null && pag.next_page > page) {
      page = pag.next_page;
      continue;
    }
    const batch = Array.isArray(data) ? (data as T[]).length : 0;
    if (batch < perPage) break;
    page += 1;
  }
  return out;
}

/** List all servers (paginated). */
export async function listHetznerServers(token: string): Promise<HetznerServer[]> {
  const client = createClient(token);
  return fetchAllPages<HetznerServer>(client, '/servers', 'servers');
}

/** List all volumes. */
export async function listHetznerVolumes(token: string): Promise<HetznerVolume[]> {
  const client = createClient(token);
  return fetchAllPages<HetznerVolume>(client, '/volumes', 'volumes');
}

/** List all SSH keys. */
export async function listHetznerSshKeys(token: string): Promise<HetznerSshKey[]> {
  const client = createClient(token);
  const res = await client.get<{ ssh_keys: HetznerSshKey[] }>('/ssh_keys');
  return res.data.ssh_keys ?? [];
}

export function findServerByName(servers: HetznerServer[], name: string): HetznerServer | undefined {
  return servers.find((s) => s.name === name);
}

export function findVolumeByName(volumes: HetznerVolume[], name: string): HetznerVolume | undefined {
  return volumes.find((v) => v.name === name);
}

/** Match SSH key by fingerprint (colon-separated hex) or exact name. */
export function findSshKey(
  keys: HetznerSshKey[],
  opts: { fingerprint?: string; name?: string }
): HetznerSshKey | undefined {
  const fp = opts.fingerprint?.trim().toLowerCase();
  const nm = opts.name?.trim();
  if (fp) {
    const byFp = keys.find((k) => k.fingerprint.toLowerCase() === fp);
    if (byFp) return byFp;
  }
  if (nm) {
    return keys.find((k) => k.name === nm);
  }
  return undefined;
}

/**
 * Terraform import ID for `hcloud_volume_attachment` (hetznercloud/hcloud provider).
 * Registry: use the **volume ID** only — not `server_id:volume_id`.
 */
export function formatVolumeAttachmentImportId(_serverId: number, volumeId: number): string {
  return String(volumeId);
}

/**
 * Legacy mappings used `server_id:volume_id`. Provider import expects volume ID only — strip server prefix when present.
 */
export function normalizeHcloudVolumeAttachmentImportId(terraformAddress: string, remoteId: string): string {
  if (!terraformAddress.includes('hcloud_volume_attachment')) {
    return remoteId;
  }
  const m = /^(\d+):(\d+)$/.exec(remoteId.trim());
  if (m) {
    return m[2]!;
  }
  return remoteId;
}
