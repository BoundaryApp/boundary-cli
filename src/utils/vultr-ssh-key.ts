/**
 * Vultr SSH key lookup for the generated Terraform.
 *
 * The Vultr provider (2.26.0) has only a singular `vultr_ssh_key` data source, which errors
 * when nothing matches, so "use the existing key or create one" can't be written in Terraform.
 * Deploy looks the key up here instead and hands the result to the generator.
 */

interface VultrSshKey {
  id: string;
  name?: string;
  ssh_key?: string;
}

interface VultrSshKeyListResponse {
  ssh_keys?: VultrSshKey[];
  meta?: { links?: { next?: string } };
}

/** Key type and base64 body, without the trailing comment. */
function keyBody(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
}

/**
 * Return the id of the account key holding `publicKey`, or null when there is none. An exact
 * match wins over one that differs only in its comment, so a deployment that used the old
 * data source (exact match on `ssh_key`) keeps the same id. Throws when the API can't be read.
 */
export async function findVultrSshKeyId(
  publicKey: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const wanted = publicKey.trim();
  const keys: VultrSshKey[] = [];
  let cursor = '';
  do {
    const url = `https://api.vultr.com/v2/ssh-keys?per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new Error(`Vultr API returned HTTP ${response.status} listing SSH keys`);
    }
    const body = (await response.json()) as VultrSshKeyListResponse;
    keys.push(...(body.ssh_keys ?? []));
    cursor = body.meta?.links?.next ?? '';
  } while (cursor);

  const exact = keys.find((k) => (k.ssh_key ?? '').trim() === wanted);
  if (exact) {
    return exact.id;
  }
  const sameBody = keys.find((k) => keyBody(k.ssh_key ?? '') === keyBody(wanted));
  return sameBody ? sameBody.id : null;
}
