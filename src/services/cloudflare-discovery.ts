/**
 * Read-only Cloudflare API helpers for DNS record IDs (import recovery).
 * https://developers.cloudflare.com/api/
 */

import axios from 'axios';

export interface CfDnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
}

/** Normalize DNS name for comparison (lowercase, strip trailing dot). */
export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, '');
}

/** Match config domain to Cloudflare record name (handles FQDN / trailing dot). */
export function recordNameMatchesConfig(cfName: string, configDomain: string): boolean {
  return normalizeDnsName(cfName) === normalizeDnsName(configDomain);
}

/**
 * List all DNS records for a zone (paginated via result_info).
 */
export async function listCloudflareDnsRecords(
  apiToken: string,
  zoneId: string
): Promise<CfDnsRecord[]> {
  const out: CfDnsRecord[] = [];
  let page = 1;
  const perPage = 100;
  const maxPage = 500;
  while (page <= maxPage) {
    const res = await axios.get<{
      success: boolean;
      result: CfDnsRecord[];
      result_info?: { total_pages?: number; total_count?: number; per_page?: number };
    }>(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json'
      },
      params: { page, per_page: perPage },
      timeout: 60_000
    });
    if (!res.data.success) {
      throw new Error('Cloudflare API returned success=false for dns_records');
    }
    const batch = res.data.result ?? [];
    out.push(...batch);
    const totalPages = res.data.result_info?.total_pages;
    if (totalPages !== undefined && page >= totalPages) break;
    if (batch.length < perPage) break;
    page += 1;
  }
  return out;
}

/**
 * For each config domain, find A record id. Returns map domain -> record id (first A match).
 */
/**
 * Terraform `cloudflare_dns_record` import ID format (cloudflare/cloudflare provider):
 * `zone_id/dns_record_id` (URL-encoded segments).
 */
export function formatCloudflareDnsRecordImportId(zoneId: string, recordId: string): string {
  return `${zoneId.trim()}/${recordId.trim()}`;
}

/**
 * If legacy mapping stored only `record_id`, combine with zone id when import requires `zone_id/record_id`.
 */
export function normalizeCloudflareDnsRecordImportId(
  terraformAddress: string,
  remoteId: string,
  zoneId: string | undefined
): string {
  if (!terraformAddress.startsWith('cloudflare_dns_record.dns_records') || !zoneId?.trim()) {
    return remoteId;
  }
  const z = zoneId.trim();
  if (remoteId.includes('/')) {
    return remoteId;
  }
  return formatCloudflareDnsRecordImportId(z, remoteId);
}

export function matchARecordIds(
  records: CfDnsRecord[],
  configDomains: string[]
): { found: Record<string, string>; missing: string[] } {
  const found: Record<string, string> = {};
  const missing: string[] = [];
  for (const domain of configDomains) {
    const rec = records.find(
      (r) => r.type === 'A' && recordNameMatchesConfig(r.name, domain)
    );
    if (rec) {
      found[domain] = rec.id;
    } else {
      missing.push(domain);
    }
  }
  return { found, missing };
}
