/**
 * Parse `terraform show -json <planfile>` output for destructive changes to stateful resources
 * (compute instances and block volumes), so deploy can refuse to silently rebuild a server.
 */

/** Resource types whose destruction loses an IP, a disk, or attached data. */
export const PROTECTED_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  // Compute
  'vultr_instance',
  'hcloud_server',
  'digitalocean_droplet',
  'scaleway_instance_server',
  'oci_core_instance',
  // Addresses
  'scaleway_instance_ip',
  'aws_instance',
  'google_compute_instance',
  'azurerm_linux_virtual_machine',
  // Block storage
  'vultr_block_storage',
  'hcloud_volume',
  'digitalocean_volume',
  'scaleway_block_volume',
  'oci_core_volume'
]);

export interface DestructiveChange {
  address: string;
  type: string;
  /** 'replace' when the resource is destroyed and recreated; 'delete' when it is only destroyed. */
  kind: 'replace' | 'delete';
  /** Attributes Terraform reports as forcing replacement (from `replace_paths`), when available. */
  replaceAttributes: string[];
}

interface TfResourceChange {
  address?: string;
  mode?: string;
  type?: string;
  change?: { actions?: string[]; replace_paths?: unknown[] };
}

function formatReplacePath(p: unknown): string | null {
  if (!Array.isArray(p) || p.length === 0) return null;
  return p.map((seg) => (typeof seg === 'number' ? `[${seg}]` : String(seg))).join('.').replace(/\.\[/g, '[');
}

export function findDestructiveChanges(planJson: unknown): DestructiveChange[] {
  const changes = (planJson as { resource_changes?: TfResourceChange[] })?.resource_changes ?? [];
  const out: DestructiveChange[] = [];

  for (const rc of changes) {
    if (rc.mode !== 'managed' || !rc.address || !rc.type) continue;
    if (!PROTECTED_RESOURCE_TYPES.has(rc.type)) continue;
    const actions = rc.change?.actions ?? [];
    if (!actions.includes('delete')) continue;

    const replaceAttributes = (rc.change?.replace_paths ?? [])
      .map(formatReplacePath)
      .filter((s): s is string => s !== null);

    out.push({
      address: rc.address,
      type: rc.type,
      kind: actions.includes('create') ? 'replace' : 'delete',
      replaceAttributes
    });
  }
  return out;
}

/**
 * Attributes that change in place without touching the running server or volume: provider-side
 * flags and labels.
 */
export const PROVIDER_FLAG_ATTRIBUTES: ReadonlySet<string> = new Set([
  'keep_disk',
  'resize_disk',
  'live',
  'labels',
  'tags'
]);

/** Instance attributes that pick the server size; changing only these resizes in place. */
const SIZE_ATTRIBUTES: Record<string, string> = {
  vultr_instance: 'plan',
  hcloud_server: 'server_type',
  digitalocean_droplet: 'size',
  scaleway_instance_server: 'type'
};

const INSTANCE_TYPES: ReadonlySet<string> = new Set(Object.keys(SIZE_ATTRIBUTES));

/**
 * Whether the plan creates a compute instance, alone or as a replacement. Only then does a deploy
 * boot a server that clones the app; an in-place apply leaves the running code alone.
 */
export function createsInstance(planJson: unknown): boolean {
  const changes = (planJson as { resource_changes?: TfResourceChange[] })?.resource_changes ?? [];
  return changes.some(
    (rc) => rc.mode === 'managed' && !!rc.type && INSTANCE_TYPES.has(rc.type) && (rc.change?.actions ?? []).includes('create')
  );
}

/**
 * Volume resource type → separate attachment resource type. Null when there is none: Vultr's
 * volume attaches itself, and Scaleway's is attached by the server (INLINE_ATTACH_ATTRIBUTES).
 */
const VOLUME_TYPES: Record<string, string | null> = {
  vultr_block_storage: null,
  hcloud_volume: 'hcloud_volume_attachment',
  digitalocean_volume: 'digitalocean_volume_attachment',
  scaleway_block_volume: null
};

/**
 * Instance attributes that attach volumes. Changing one is the attachment for a new volume, and
 * on Scaleway it stops and restarts the server.
 */
export const INLINE_ATTACH_ATTRIBUTES: Record<string, string> = {
  scaleway_instance_server: 'additional_volume_ids'
};

/** Volume types attached through an INLINE_ATTACH_ATTRIBUTES entry, and the instance type holding it. */
const INLINE_ATTACHED_VOLUMES: Record<string, string> = {
  scaleway_block_volume: 'scaleway_instance_server'
};

export interface ResizeChange {
  address: string;
  type: string;
  attribute: string;
  from: string;
  to: string;
}

export interface VolumeAddition {
  volumeAddress: string;
  volumeType: string;
  /**
   * Separate attachment resource, when the provider has one; for Scaleway, the instance whose
   * additional_volume_ids attaches the volume.
   */
  attachmentAddress?: string;
  /**
   * The instance's own attribute attaches the volume (Scaleway), so `-target` on the instance also
   * creates the volume.
   */
  attachedByServer?: true;
}

export interface MigrationClassification {
  kind: 'none' | 'resize' | 'add-volume' | 'replace-instance';
  resize?: ResizeChange;
  volume?: VolumeAddition;
  /** Changes to resources a migration doesn't touch (DNS, object storage); left for `deploy`. */
  otherAddresses: string[];
  /** Changes no recipe can carry out. Non-empty means the plan can't be migrated. */
  unplaced: string[];
}

interface TfPlannedChange {
  address?: string;
  mode?: string;
  type?: string;
  change?: {
    actions?: string[];
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    after_unknown?: Record<string, unknown> | null;
  };
}

/**
 * Attributes whose planned value is known and differs from state. Computed attributes that become
 * unknown during an update (a Vultr instance's `ram` after a plan change, say) aren't user changes.
 */
export function changedKnownAttributes(rc: TfPlannedChange): string[] {
  const before = rc.change?.before ?? {};
  const after = rc.change?.after ?? {};
  const unknown = rc.change?.after_unknown ?? {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out: string[] = [];
  for (const k of keys) {
    if (unknown[k] === true) continue;
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) {
      out.push(k);
    }
  }
  return out.sort();
}

/** after_unknown marks a whole value unknown with `true`, and a list with unknown elements as `[true, …]`. */
function isUnknown(v: unknown): boolean {
  return v === true || (Array.isArray(v) && v.some(isUnknown));
}

/**
 * Sort a plan's changes into the one migration recipe that can carry them out.
 */
export function classifyMigration(planJson: unknown): MigrationClassification {
  const changes = (planJson as { resource_changes?: TfPlannedChange[] })?.resource_changes ?? [];
  const result: MigrationClassification = { kind: 'none', otherAddresses: [], unplaced: [] };
  let replaced = false;
  const createdVolumes: TfPlannedChange[] = [];
  const createdAttachments: TfPlannedChange[] = [];
  /** Instance updates that change an INLINE_ATTACH_ATTRIBUTES attribute. */
  const inlineAttaches: TfPlannedChange[] = [];

  for (const rc of changes) {
    if (rc.mode !== 'managed' || !rc.address || !rc.type) continue;
    const actions = rc.change?.actions ?? [];
    if (actions.length === 0 || actions.every((a) => a === 'no-op' || a === 'read')) continue;

    const isCreate = actions.length === 1 && actions[0] === 'create';
    const isUpdate = actions.length === 1 && actions[0] === 'update';
    const isReplace = actions.includes('delete') && actions.includes('create');

    if (INSTANCE_TYPES.has(rc.type)) {
      if (isReplace) {
        replaced = true;
        continue;
      }
      if (isUpdate) {
        const sizeAttr = SIZE_ATTRIBUTES[rc.type]!;
        const attachAttr = INLINE_ATTACH_ATTRIBUTES[rc.type];
        const changed = changedKnownAttributes(rc);
        // A new volume's id is unknown until apply, so the attach attribute counts even when unknown.
        const attaches =
          attachAttr !== undefined && (changed.includes(attachAttr) || isUnknown(rc.change?.after_unknown?.[attachAttr]));
        if (attaches) inlineAttaches.push(rc);
        const other = changed.filter((a) => a !== sizeAttr && a !== attachAttr && !PROVIDER_FLAG_ATTRIBUTES.has(a));
        if (attaches && !changed.includes(sizeAttr) && other.length === 0) {
          // Only the attachment: placed with the volume below.
          continue;
        }
        if (changed.includes(sizeAttr) && other.length === 0) {
          result.resize = {
            address: rc.address,
            type: rc.type,
            attribute: sizeAttr,
            from: String(rc.change?.before?.[sizeAttr] ?? ''),
            to: String(rc.change?.after?.[sizeAttr] ?? '')
          };
          continue;
        }
        if (!changed.includes(sizeAttr) && other.length === 0) {
          // Only provider-side flags such as keep_disk changed: nothing happens to the server.
          result.otherAddresses.push(rc.address);
          continue;
        }
        result.unplaced.push(`${rc.address}: update of ${other.join(', ') || 'unknown attributes'}`);
        continue;
      }
      result.unplaced.push(`${rc.address}: ${actions.join('+')}`);
      continue;
    }

    if (rc.type in VOLUME_TYPES) {
      if (isCreate) {
        createdVolumes.push(rc);
        continue;
      }
      if (isUpdate && changedKnownAttributes(rc).every((a) => PROVIDER_FLAG_ATTRIBUTES.has(a))) {
        result.otherAddresses.push(rc.address);
        continue;
      }
      result.unplaced.push(`${rc.address}: ${actions.join('+')} (only adding a volume is supported)`);
      continue;
    }

    if (Object.values(VOLUME_TYPES).includes(rc.type)) {
      if (isCreate) {
        createdAttachments.push(rc);
        continue;
      }
      result.unplaced.push(`${rc.address}: ${actions.join('+')}`);
      continue;
    }

    if (PROTECTED_RESOURCE_TYPES.has(rc.type)) {
      result.unplaced.push(`${rc.address}: ${actions.join('+')}`);
      continue;
    }

    result.otherAddresses.push(rc.address);
  }

  if (createdVolumes.length > 1) {
    result.unplaced.push(`more than one volume created: ${createdVolumes.map((v) => v.address).join(', ')}`);
  }
  const volume = createdVolumes[0];
  if (volume) {
    const attachmentType = VOLUME_TYPES[volume.type!];
    const attachment = attachmentType
      ? createdAttachments.find((a) => a.type === attachmentType)
      : undefined;
    if (attachmentType && !attachment) {
      result.unplaced.push(`${volume.address}: created without an ${attachmentType}`);
    }
    const hostType = INLINE_ATTACHED_VOLUMES[volume.type!];
    const inline = hostType ? inlineAttaches.find((a) => a.type === hostType) : undefined;
    if (hostType && !inline) {
      result.unplaced.push(
        `${volume.address}: created without a change to ${INLINE_ATTACH_ATTRIBUTES[hostType]} on ${hostType}`
      );
    }
    result.volume = {
      volumeAddress: volume.address!,
      volumeType: volume.type!,
      ...(attachment ? { attachmentAddress: attachment.address! } : {}),
      ...(inline ? { attachmentAddress: inline.address!, attachedByServer: true as const } : {})
    };
  }
  for (const a of inlineAttaches) {
    if (a.address !== result.volume?.attachmentAddress) {
      result.unplaced.push(`${a.address}: ${INLINE_ATTACH_ATTRIBUTES[a.type!]} changes without a new volume`);
    }
  }
  for (const a of createdAttachments) {
    if (a.address !== result.volume?.attachmentAddress) {
      result.unplaced.push(`${a.address}: attachment without a new volume`);
    }
  }

  if (replaced) {
    result.kind = 'replace-instance';
  } else if (result.volume) {
    result.kind = 'add-volume';
  } else if (result.resize) {
    result.kind = 'resize';
  }
  return result;
}


/**
 * vCPU and RAM in a Vultr plan id such as `vc2-2c-4gb`; null when the id has another shape.
 */
export function parseVultrPlan(plan: string): { vcpus: number; ramGb: number } | null {
  const m = /-(\d+)c-(\d+)gb\b/.exec(plan);
  return m ? { vcpus: Number(m[1]), ramGb: Number(m[2]) } : null;
}

/**
 * Reason a resize can't be applied, or null. Vultr plans can only be upgraded.
 */
export function resizeBlocker(resize: ResizeChange): string | null {
  if (resize.type !== 'vultr_instance') return null;
  const from = parseVultrPlan(resize.from);
  const to = parseVultrPlan(resize.to);
  if (!from || !to) return null;
  if (to.vcpus < from.vcpus || to.ramGb < from.ramGb) {
    return `Vultr plans can only be upgraded; ${resize.from} → ${resize.to} lowers vCPU or RAM.`;
  }
  return null;
}
