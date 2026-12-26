import { describe, it, expect } from 'vitest';
import { extractLifecycleMigrateFromConfig, LifecycleMigrateSchema, moveTargetName } from '../src/utils/lifecycle-update';

describe('lifecycle.migrate schema', () => {
  it('defaults every list when the block is absent', () => {
    expect(extractLifecycleMigrateFromConfig({ infrastructure: {} })).toEqual({
      data_paths: [],
      move_to_volume: [],
      stop: [],
      start: [],
      verify: []
    });
  });

  it('normalises trailing slashes and accepts steps', () => {
    const m = LifecycleMigrateSchema.parse({
      data_paths: ['/home/app/uploads/'],
      move_to_volume: ['/home/app/uploads'],
      stop: [{ run: 'docker compose stop' }],
      start: [{ run: 'docker compose up -d' }]
    });
    expect(m.data_paths).toEqual(['/home/app/uploads']);
    expect(m.stop).toEqual([{ run: 'docker compose stop' }]);
  });

  it.each([
    [{ data_paths: ['relative/path'] }, /absolute path/],
    [{ data_paths: ['/'] }, /must not be/],
    [{ data_paths: ['/home/../etc'] }, /must not be/],
    [{ data_paths: ['/home/a b'] }, /absolute path/],
    [{ data_paths: ['docker-volume:bad name'] }, /must be docker-volume/],
    [{ data_paths: ['/a'], move_to_volume: ['/b'] }, /not listed in data_paths/],
    [{ data_paths: ['/a/data', '/b/data'], move_to_volume: ['/a/data', '/b/data'] }, /both land at/],
    [{ data_paths: ['/srv', '/srv/data'] }, /inside/],
    [{ data_paths: [], extra: true }, /Unrecognized key/i]
  ])('rejects %j', (raw, message) => {
    expect(() => LifecycleMigrateSchema.parse(raw)).toThrow(message);
  });

  it('accepts docker-volume references and names their copies after the volume', () => {
    const m = LifecycleMigrateSchema.parse({
      data_paths: ['docker-volume:production_data', '/srv/uploads'],
      move_to_volume: ['docker-volume:production_data', '/srv/uploads'],
    });
    expect(m.move_to_volume).toEqual(['docker-volume:production_data', '/srv/uploads']);
    expect(moveTargetName('docker-volume:production_data')).toBe('production_data');
    expect(moveTargetName('/var/lib/docker/volumes/app_production_data/_data')).toBe('app_production_data');
    expect(moveTargetName('/srv/uploads')).toBe('uploads');
  });

  it('refuses malformed docker-volume references and clashing copy names', () => {
    expect(() => LifecycleMigrateSchema.parse({ data_paths: ['docker-volume:'], move_to_volume: [] })).toThrow();
    expect(() => LifecycleMigrateSchema.parse({ data_paths: ['docker-volume:a b'], move_to_volume: [] })).toThrow();
    expect(() =>
      LifecycleMigrateSchema.parse({
        data_paths: ['docker-volume:uploads', '/srv/uploads'],
        move_to_volume: ['docker-volume:uploads', '/srv/uploads'],
      })
    ).toThrow(/both land at <mount_directory>\/uploads/);
  });
});
