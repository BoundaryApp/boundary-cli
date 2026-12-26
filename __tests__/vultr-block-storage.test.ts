import { describe, it, expect, vi } from 'vitest';
import { vultrBlockSizeProblem, vultrBlockType, vultrBlockTypeProblem, vultrRegionBlockTypes } from '../src/utils/vultr-block-storage';

const volume = (block_type?: unknown) => ({
  infrastructure: { storage: { external_volume: { enabled: true, size_gb: 40, mount_directory: '/mnt/data', block_type } } },
});

describe('vultrBlockType', () => {
  it('defaults to storage_opt and accepts both types, from either config shape', () => {
    expect(vultrBlockType({})).toBe('storage_opt');
    expect(vultrBlockType(volume())).toBe('storage_opt');
    expect(vultrBlockType(volume('high_perf'))).toBe('high_perf');
    expect(vultrBlockType(volume('high_perf').infrastructure)).toBe('high_perf');
  });

  it('refuses other values', () => {
    expect(() => vultrBlockType(volume('nvme'))).toThrow(/block_type is "nvme"; use "storage_opt" \(HDD\) or "high_perf" \(NVMe\)/);
  });
});

describe('vultrRegionBlockTypes', () => {
  const respond = (body: unknown, ok = true, status = 200) =>
    vi.fn().mockResolvedValue({ ok, status, json: async () => body }) as unknown as typeof fetch;

  it('reads the block_storage options of the region', async () => {
    const f = respond({ region: { id: 'sea', options: ['ddos_protection', 'block_storage_storage_opt', 'block_storage_high_perf'] } });
    expect(await vultrRegionBlockTypes('sea', 'key', f)).toEqual(['storage_opt', 'high_perf']);
    expect(vi.mocked(f).mock.calls[0]![0]).toBe('https://api.vultr.com/v2/regions/sea');
    expect(await vultrRegionBlockTypes('syd', 'key', respond({ region: { options: ['block_storage_high_perf'] } }))).toEqual(['high_perf']);
  });

  it('throws on an HTTP error', async () => {
    await expect(vultrRegionBlockTypes('xxx', 'key', respond({}, false, 404))).rejects.toThrow(/HTTP 404 reading region xxx/);
  });
});

describe('vultrBlockTypeProblem', () => {
  it('names the type to use when the region offers another', () => {
    expect(vultrBlockTypeProblem('storage_opt', 'sea', ['storage_opt', 'high_perf'])).toBeNull();
    expect(vultrBlockTypeProblem('storage_opt', 'syd', ['high_perf'])).toBe(
      'Vultr region syd doesn\'t offer storage_opt (HDD) block storage. Set storage.external_volume.block_type to "high_perf", high_perf (NVMe).'
    );
    expect(vultrBlockTypeProblem('high_perf', 'xx', [])).toBe('Vultr region xx has no block storage.');
  });
});

describe('vultrBlockSizeProblem', () => {
  it('applies the limits of each type', () => {
    expect(vultrBlockSizeProblem('storage_opt', 40)).toBeNull();
    expect(vultrBlockSizeProblem('storage_opt', 150)).toBeNull();
    expect(vultrBlockSizeProblem('storage_opt', 10)).toBe(
      'storage.external_volume.size_gb is 10; Vultr storage_opt (HDD) volumes must be between 40 and 40000 GB.'
    );
    expect(vultrBlockSizeProblem('storage_opt', 40001)).not.toBeNull();
    expect(vultrBlockSizeProblem('high_perf', 10)).toBeNull();
    expect(vultrBlockSizeProblem('high_perf', 0)).toBe(
      'storage.external_volume.size_gb is 0; Vultr high_perf (NVMe) volumes must be at least 1 GB.'
    );
    expect(vultrBlockSizeProblem('high_perf', undefined)).not.toBeNull();
  });
});
