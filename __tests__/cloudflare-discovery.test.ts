import { describe, it, expect } from 'vitest';
import {
  normalizeDnsName,
  recordNameMatchesConfig,
  matchARecordIds,
  formatCloudflareDnsRecordImportId,
  normalizeCloudflareDnsRecordImportId
} from '../src/services/cloudflare-discovery';

describe('cloudflare-discovery', () => {
  it('normalizes DNS names', () => {
    expect(normalizeDnsName('App.EXAMPLE.com.')).toBe('app.example.com');
  });

  it('matches config to CF record names', () => {
    expect(recordNameMatchesConfig('traefik.app.example.com', 'traefik.app.example.com')).toBe(true);
    expect(recordNameMatchesConfig('traefik.app.example.com.', 'traefik.app.example.com')).toBe(true);
  });

  it('matchARecordIds pairs A records by domain', () => {
    const records = [
      { id: 'r1', name: 'a.com', type: 'A', content: '1.2.3.4' },
      { id: 'r2', name: '*.wild.example.com', type: 'A', content: '1.2.3.5' }
    ];
    const { found, missing } = matchARecordIds(records, ['a.com', '*.wild.example.com', 'missing.com']);
    expect(found['a.com']).toBe('r1');
    expect(found['*.wild.example.com']).toBe('r2');
    expect(missing).toContain('missing.com');
  });

  it('formats Terraform import id as zone_id/dns_record_id', () => {
    expect(formatCloudflareDnsRecordImportId('zone123', 'rec456')).toBe('zone123/rec456');
    const addr = 'cloudflare_dns_record.dns_records["*.ar.example.com"]';
    expect(normalizeCloudflareDnsRecordImportId(addr, '609f480860ca82c113f313e4ab386ec4', 'zone123')).toBe(
      'zone123/609f480860ca82c113f313e4ab386ec4'
    );
    expect(normalizeCloudflareDnsRecordImportId(addr, 'zone123/rec456', 'zone123')).toBe('zone123/rec456');
  });
});
