/**
 * Scaleway SSH key lookup for the generated Terraform.
 *
 * Scaleway keys are project-wide IAM keys, and the API refuses a second key with the same body.
 * Deploy looks the user's key up here and passes the id to the generator, which then creates no
 * `scaleway_iam_ssh_key`.
 */

import fs from 'fs-extra';
import path from 'path';
import type { FetchLike } from '../providers/snapshots';

const PAGE_SIZE = 100;

export interface ScalewaySshKey {
  id: string;
  public_key?: string;
  disabled?: boolean;
}

/** Key type and base64 body, without the trailing comment. */
function keyBody(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
}

/**
 * True when `<workingDir>/terraform.tfstate` holds `scaleway_iam_ssh_key.main[0]`: this deployment
 * created the key, so it must keep count = 1. A fresh lookup would find that same key and set
 * count = 0, and the next apply would delete it from the project.
 */
export async function stateManagesScalewaySshKey(workingDir: string): Promise<boolean> {
  let state: any;
  try {
    state = JSON.parse(await fs.readFile(path.join(workingDir, 'terraform.tfstate'), 'utf8'));
  } catch {
    return false;
  }
  return (state?.resources ?? []).some(
    (r: any) =>
      r?.mode === 'managed' && r?.type === 'scaleway_iam_ssh_key' && r?.name === 'main' && (r?.instances ?? []).length > 0
  );
}

/** The secret key works but its policy lacks a permission set; the message names the one to add. */
export class ScalewayPermissionError extends Error {}

/** Every SSH key in the project, enabled or not. Throws with the HTTP status when the API fails. */
export async function listScalewaySshKeys(
  opts: { secretKey: string; projectId: string },
  fetchImpl: FetchLike = fetch
): Promise<ScalewaySshKey[]> {
  const keys: ScalewaySshKey[] = [];
  for (let page = 1; ; page++) {
    const url =
      `https://api.scaleway.com/iam/v1alpha1/ssh-keys?project_id=${encodeURIComponent(opts.projectId)}` +
      `&page=${page}&page_size=${PAGE_SIZE}`;
    const response = await fetchImpl(url, {
      headers: { 'X-Auth-Token': opts.secretKey },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401 || response.status === 403) {
      throw new ScalewayPermissionError(
        `Scaleway refused to list SSH keys in project ${opts.projectId} (HTTP ${response.status}). ` +
          "Give the API key's policy the SSHKeysFullAccess permission set for that project."
      );
    }
    if (!response.ok) {
      throw new Error(`Scaleway API returned HTTP ${response.status} listing SSH keys`);
    }
    const body = (await response.json()) as { ssh_keys?: ScalewaySshKey[] };
    const batch = body.ssh_keys ?? [];
    keys.push(...batch);
    if (batch.length < PAGE_SIZE) return keys;
  }
}

/**
 * Return the id of the enabled project key holding `publicKey`, or null when there is none. An
 * exact match wins over one that differs only in its comment. Throws when the API can't be read;
 * the error names the HTTP status only.
 */
export async function findScalewaySshKeyId(
  publicKey: string,
  opts: { secretKey: string; projectId: string },
  fetchImpl: FetchLike = fetch
): Promise<string | null> {
  const wanted = publicKey.trim();
  const enabled = (await listScalewaySshKeys(opts, fetchImpl)).filter((k) => !k.disabled);
  const exact = enabled.find((k) => (k.public_key ?? '').trim() === wanted);
  if (exact) return exact.id;
  const sameBody = enabled.find((k) => keyBody(k.public_key ?? '') === keyBody(wanted));
  return sameBody ? sameBody.id : null;
}
