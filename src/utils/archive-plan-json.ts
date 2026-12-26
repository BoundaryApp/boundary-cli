/**
 * The plan documents `archive --dry-run --json` and `restore --dry-run --json` print. The schema
 * is documented in docs/ARCHIVE_JSON.md.
 */
import { collectManagedResources } from './terraform-show-parser';
import { archiveSummary, type ArchiveSummary } from './archive-status';
import type { ArchiveManifest } from './archive-format';
import type { LeftoverJson, TemporaryServer } from './snapshot-run-json';

export interface PlanPath {
  source: string;
  serverPath: string;
  role: 'data' | 'extra';
  /** `missing` when the path isn't on the server, which refuses the plan. */
  kind: 'dir' | 'file' | 'missing';
  bytes: number;
  files: number;
  dockerVolume: string | null;
}

export interface PlanResource {
  address: string;
  type: string;
  name: string | null;
  remoteId: string | null;
}

export interface ArchivePlanJson {
  schemaVersion: 1;
  command: 'archive';
  /** `host` for `archive --host`, which adds the fields in HostPlanFields. */
  origin: 'environment' | 'host';
  /** Null only when the command stopped before it could read the project. */
  project: string | null;
  environment: string;
  provider: string;
  /** Null when the plan was refused. A run makes a new plan with its own id. */
  archiveId: string | null;
  store: { type: 'local'; root: string; freeBytes: number } | null;
  paths: PlanPath[];
  totalBytes: number;
  snapshot: boolean;
  destroy: PlanResource[];
  keep: PlanResource[];
  warnings: string[];
  refusals: string[];
}

/** What `archive --host --dry-run --json` adds to the plan. */
export interface HostPlanFields {
  host: string;
  instance: {
    provider: string;
    id: string;
    label: string;
    region: string | null;
    plan: string | null;
    createdAt: string | null;
    addresses: string[];
    backups: boolean;
  } | null;
  /** Why `--destroy` can't run, or null when it can. The archive itself isn't refused for it. */
  destroyRefusal: string | null;
  dnsRecords: Array<{ zone: string; type: 'A' | 'AAAA'; name: string; content: string; proxied: boolean }>;
  stillBilling: string[];
  proposal: {
    proposed: Array<{ source: string; role: 'data' | 'extra'; bytes: number; reason: string }>;
    seen: Array<{ source: string; role: 'data' | 'extra'; bytes: number; reason: string }>;
  };
  /**
   * Databases running outside containers. `action` is `stop` (the run stops the unit), `custom`
   * (`--stop` and `--start` handle it) or `refused`, with the refusal in `reason`.
   */
  nativeDatabases: Array<{
    process: string;
    unit: string | null;
    version: string | null;
    dataDir: string | null;
    configPath: string | null;
    bytes: number;
    action: 'stop' | 'custom' | 'refused';
    reason: string | null;
  }>;
  stoppedContainers: string[];
  localImages: string[];
  /** The `lifecycle` block for the infra.json a restore targets; null when refused. */
  lifecycle: unknown;
}

export interface RestorePlanJson {
  schemaVersion: 1;
  command: 'restore';
  /** Null only when the command stopped before it could read the project. */
  project: string | null;
  environment: string;
  provider: string;
  archive: ArchiveSummary | null;
  paths: Array<{ source: string; role: 'data' | 'extra'; bytes: number; files: number }>;
  images: string[];
  phases: string[];
  streamCheck: Array<{ stream: string; ok: boolean; problems: string[] }>;
  warnings: string[];
  refusals: string[];
}

/** Type, name and remote id of each address, from `terraform show -json` state. */
export function stateResources(state: unknown, addresses: string[]): PlanResource[] {
  const all = state ? collectManagedResources(state) : [];
  return addresses.map((address) => {
    const r = all.find((x) => x.address === address);
    const v = (r?.values ?? {}) as Record<string, unknown>;
    const name = v['name'] ?? v['label'] ?? v['bucket'] ?? null;
    const id = v['id'] ?? null;
    return {
      address,
      type: r?.type ?? address.split('.').at(-2) ?? address,
      name: name === null ? null : String(name),
      remoteId: id === null ? null : String(id),
    };
  });
}

export function archivePlanDocument(p: {
  project: string;
  environment: string;
  provider: string;
  archiveId: string | null;
  store: { root: string; freeBytes: number } | null;
  paths: PlanPath[];
  snapshot: boolean;
  destroy: string[];
  keep: string[];
  state: unknown;
  warnings: string[];
  refusals: string[];
}): ArchivePlanJson {
  return {
    schemaVersion: 1,
    command: 'archive',
    origin: 'environment',
    project: p.project,
    environment: p.environment,
    provider: p.provider,
    archiveId: p.refusals.length > 0 ? null : p.archiveId,
    store: p.store ? { type: 'local', ...p.store } : null,
    paths: p.paths,
    totalBytes: p.paths.reduce((n, x) => n + x.bytes, 0),
    snapshot: p.snapshot,
    destroy: stateResources(p.state, p.destroy),
    keep: stateResources(p.state, p.keep),
    warnings: p.warnings,
    refusals: p.refusals,
  };
}

/** A plan refused before anything was measured: only the key and the refusal. */
export function refusedArchivePlan(key: { project: string | null; environment: string; provider: string }, message: string): ArchivePlanJson {
  return {
    schemaVersion: 1, command: 'archive', origin: 'environment', project: key.project, environment: key.environment, provider: key.provider,
    archiveId: null, store: null, paths: [], totalBytes: 0, snapshot: false, destroy: [], keep: [], warnings: [], refusals: [message],
  };
}

/** A host plan: the base fields with names in place of Terraform addresses, plus the host fields. */
export function hostArchivePlanDocument(
  base: Omit<ArchivePlanJson, 'schemaVersion' | 'command' | 'origin' | 'totalBytes' | 'destroy' | 'keep'> & { destroy: string[]; keep: string[] },
  host: HostPlanFields
): ArchivePlanJson & HostPlanFields {
  const named = (names: string[]): PlanResource[] => names.map((n) => ({ address: n, type: 'api', name: n, remoteId: null }));
  return {
    schemaVersion: 1,
    command: 'archive',
    origin: 'host',
    ...base,
    archiveId: base.refusals.length > 0 ? null : base.archiveId,
    totalBytes: base.paths.reduce((n, x) => n + x.bytes, 0),
    destroy: named(base.destroy),
    keep: named(base.keep),
    ...host,
  };
}

export function refusedRestorePlan(key: { project: string | null; environment: string; provider: string }, message: string): RestorePlanJson {
  return restorePlanDocument({ ...key, manifest: null, phases: [], streamCheck: [], warnings: [], refusals: [message] });
}

export function restorePlanDocument(p: {
  project: string | null;
  environment: string;
  provider: string;
  manifest: ArchiveManifest | null;
  phases: string[];
  streamCheck: RestorePlanJson['streamCheck'];
  warnings: string[];
  refusals: string[];
}): RestorePlanJson {
  const m = p.manifest;
  return {
    schemaVersion: 1,
    command: 'restore',
    project: p.project,
    environment: p.environment,
    provider: p.provider,
    archive: m ? archiveSummary(m) : null,
    paths: m ? m.entries.map((e) => ({ source: e.source, role: e.role, bytes: e.bytes, files: e.files })) : [],
    images: m ? Object.keys(m.imageDigests ?? {}) : [],
    phases: p.phases,
    streamCheck: p.streamCheck,
    warnings: p.warnings,
    refusals: p.refusals,
  };
}

/**
 * A host archive (`--host`, or a `--snapshot` run) refused before it could plan: the refused plan with
 * `origin: "host"`, and for a snapshot run what it knew of the snapshot, the temporary server and earlier runs' leftovers.
 */
export function refusedHostPlan(
  key: { project: string | null; environment: string; provider: string },
  message: string,
  snapshot?: { sourceSnapshot: { provider: string; id: string; name: string } | null; temporaryServer: TemporaryServer | null; earlierRunLeftovers: LeftoverJson[] }
) {
  return { ...refusedArchivePlan(key, message), origin: 'host' as const, nativeDatabases: [], ...(snapshot ?? {}) };
}

