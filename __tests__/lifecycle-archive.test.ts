import { describe, it, expect } from 'vitest';
import { extractLifecycleArchiveFromConfig } from '../src/utils/lifecycle-update';

const withArchive = (archive: unknown) => ({ infrastructure: { lifecycle: { archive } } });

describe('lifecycle.archive schema', () => {
  it('defaults to a local store and no extra paths when the block is absent', () => {
    expect(extractLifecycleArchiveFromConfig({})).toEqual({ store: { type: 'local' }, extra_paths: [] });
  });

  it('accepts a local store path and absolute extra paths', () => {
    expect(
      extractLifecycleArchiveFromConfig(withArchive({ store: { type: 'local', path: '~/archives' }, extra_paths: ['/opt/app/.env/'] }))
    ).toEqual({ store: { type: 'local', path: '~/archives' }, extra_paths: ['/opt/app/.env'] });
  });

  it('refuses a relative extra path', () => {
    expect(() => extractLifecycleArchiveFromConfig(withArchive({ extra_paths: ['opt/app'] }))).toThrow();
  });

  it('refuses a docker-volume reference in extra_paths', () => {
    expect(() => extractLifecycleArchiveFromConfig(withArchive({ extra_paths: ['docker-volume:data'] }))).toThrow();
  });

  it('refuses an s3 store, which step 1 does not support', () => {
    expect(() => extractLifecycleArchiveFromConfig(withArchive({ store: { type: 's3' } }))).toThrow();
  });
});
