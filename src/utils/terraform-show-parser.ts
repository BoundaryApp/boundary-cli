/**
 * Parse `terraform show -json` output for managed resource addresses and `values.id`.
 */

export interface TfResource {
  address?: string;
  mode?: string;
  type?: string;
  name?: string;
  index?: string | number;
  values?: Record<string, unknown>;
}

interface TfModuleBlock {
  resources?: TfResource[];
  child_modules?: TfModuleBlock[];
}

function collectResources(mod: TfModuleBlock | undefined, out: TfResource[]): void {
  if (!mod) return;
  for (const r of mod.resources ?? []) {
    out.push(r);
  }
  for (const child of mod.child_modules ?? []) {
    collectResources(child, out);
  }
}

/** Managed-mode resources from the root module and all child modules. */
export function collectManagedResources(json: unknown): TfResource[] {
  const root = json as { values?: { root_module?: TfModuleBlock } } | null;
  const flat: TfResource[] = [];
  collectResources(root?.values?.root_module, flat);
  return flat.filter((r) => r.mode === 'managed');
}

export function extractResourceIdsFromTerraformShowJson(json: unknown): { address: string; id: string }[] {
  const out: { address: string; id: string }[] = [];
  const root = json as {
    values?: { root_module?: TfModuleBlock };
  };
  const values = root.values?.root_module;
  const flat: TfResource[] = [];
  collectResources(values, flat);

  for (const res of flat) {
    if (res.mode !== 'managed' || !res.address) continue;
    const vals = res.values;
    const id = vals?.['id'];
    if (id === undefined || id === null) continue;
    const idStr = typeof id === 'string' || typeof id === 'number' ? String(id) : null;
    if (!idStr) continue;
    out.push({ address: res.address, id: idStr });
  }
  return out;
}
