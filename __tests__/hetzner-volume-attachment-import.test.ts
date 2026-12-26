import { describe, it, expect } from 'vitest';
import {
  formatVolumeAttachmentImportId,
  normalizeHcloudVolumeAttachmentImportId
} from '../src/services/hetzner-discovery';

describe('Hetzner volume attachment import id', () => {
  it('uses volume ID only (hetznercloud/hcloud provider import)', () => {
    expect(formatVolumeAttachmentImportId(122235565, 104800830)).toBe('104800830');
  });

  it('normalizes legacy server:volume strings for hcloud_volume_attachment address', () => {
    const addr = 'hcloud_volume_attachment.volume_attachment[0]';
    expect(normalizeHcloudVolumeAttachmentImportId(addr, '122235565:104800830')).toBe('104800830');
    expect(normalizeHcloudVolumeAttachmentImportId(addr, '104800830')).toBe('104800830');
    expect(normalizeHcloudVolumeAttachmentImportId('hcloud_server.instance', '122235565:104800830')).toBe(
      '122235565:104800830'
    );
  });
});
