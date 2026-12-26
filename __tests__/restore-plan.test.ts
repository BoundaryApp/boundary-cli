import { describe, it, expect } from 'vitest';
import { checkRestore, normalizeManifest, type ArchiveManifest, type ArchiveEntry } from '../src/utils/archive-format';

const entry = (index: number, source: string, role: ArchiveEntry['role'] = 'data'): ArchiveEntry => ({
  index,
  source,
  role,
  kind: 'dir',
  serverPath: source,
  bytes: 1,
  files: 1,
  stream: `data/${index}.tar.zst`,
  sha256: 'a'.repeat(64),
});

const manifest: ArchiveManifest = normalizeManifest({
  version: 1,
  id: 'a1',
  createdAt: '2026-11-30T00:00:00Z',
  cliVersion: '0.0.1',
  project: 'p',
  environment: 'prod',
  provider: 'hetzner',
  region: null,
  size: null,
  image: null,
  osRelease: null,
  configSha256: 'cfg',
  userDataSha256: 'ud',
  compression: 'zstd',
  entries: [entry(0, '/srv/data'), entry(1, 'docker-volume:db'), entry(2, '/opt/app/.env', 'extra')],
  imageDigests: {},
  appCommit: null,
});

const current = {
  provider: 'hetzner' as const,
  configSha256: 'cfg',
  userDataSha256: 'ud',
  dataPaths: ['/srv/data', 'docker-volume:db'],
  extraPaths: ['/opt/app/.env'],
};

describe('checkRestore', () => {
  it('refuses a whole-filesystem archive and says how to extract it by hand', () => {
    const whole = { ...manifest, wholeFilesystem: true, entries: [{ ...entry(0, '/'), wholeFilesystem: true as const }] };
    const r = checkRestore(whole, { ...current, dataPaths: ['/'], extraPaths: [] });
    const msg = r.errors.join('\n');
    expect(msg).toContain('whole filesystem');
    expect(msg).toContain('zstd -d -c <stream> | tar -x');
  });

  it('has no errors or warnings for the same provider, paths and config', () => {
    expect(checkRestore(manifest, current)).toEqual({ errors: [], warnings: [] });
  });

  it('allows another provider', () => {
    const r = checkRestore(manifest, { ...current, provider: 'vultr' });
    expect(r.errors).toEqual([]);
  });

  it('refuses when a path in the archive is no longer configured', () => {
    const r = checkRestore(manifest, { ...current, dataPaths: ['docker-volume:db'] });
    expect(r.errors.join('\n')).toContain('/srv/data');
  });

  it('refuses when a configured path is missing from the archive', () => {
    const r = checkRestore(manifest, { ...current, extraPaths: ['/opt/app/.env', '/etc/app'] });
    expect(r.errors.join('\n')).toContain('/etc/app');
  });

  it('only warns when infra.json or user_data changed', () => {
    const r = checkRestore(manifest, { ...current, configSha256: 'other', userDataSha256: 'other' });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toHaveLength(2);
  });
});

import { restoreSource, pullList } from '../src/commands/restore';
import type { MigrationRecord } from '../src/db/migration-records';

const done = (over: Partial<MigrationRecord>): MigrationRecord => ({
  id: 'x', project: 'tidepool', environment: 'api', provider: 'vultr', kind: 'archive', status: 'completed',
  completedPhases: [], configSha256: '', snapshotIds: [], details: { archiveId: 'h1', origin: 'host' }, ...over,
});

describe('restoreSource', () => {
  it('reads --from project/environment with --archive', () => {
    expect(restoreSource({ from: 'tidepool/api', archive: 'h1' }, { project: 'scratch', environment: 'test', provider: 'hetzner' }, [], [])).toEqual({
      project: 'tidepool', environment: 'api', archiveId: 'h1', crossEnvironment: true,
    });
  });

  it('refuses --from without --archive', () => {
    expect(() => restoreSource({ from: 'tidepool/api' }, { project: 'p', environment: 'e', provider: 'hetzner' }, [], [])).toThrow(/--archive/);
  });

  it('refuses a malformed --from', () => {
    expect(() => restoreSource({ from: 'api', archive: 'h1' }, { project: 'p', environment: 'e', provider: 'hetzner' }, [], [])).toThrow(/project\/environment/);
  });

  it("uses the environment's host archive when restoring to another provider", () => {
    const r = restoreSource({}, { project: 'tidepool', environment: 'api', provider: 'hetzner' }, [], [done({})]);
    expect(r).toEqual({ project: 'tidepool', environment: 'api', archiveId: 'h1', crossEnvironment: false });
  });

  it('refuses when the environment is not archived and no --from is given', () => {
    expect(() => restoreSource({}, { project: 'p', environment: 'api', provider: 'hetzner' }, [], [])).toThrow(/isn't archived/);
  });
});

describe('host archive into another provider', () => {
  it('restores into a hetzner environment with only warnings', () => {
    const m = normalizeManifest({
      ...manifest, version: 2, origin: 'host', provider: 'vultr', configSha256: null, userDataSha256: null,
      host: { address: '203.0.113.48', user: 'root', arch: 'x86_64' }, owners: { users: { '1003': 'gitlab' }, groups: {} },
    });
    const r = checkRestore(m, { ...current, provider: 'hetzner', appSteps: 'config', arch: 'x86_64', serverOwners: { uids: new Set(['0']), gids: new Set(['0']) } });
    expect(r.errors).toEqual([]);
    expect(r.warnings.join('\n')).toContain('gitlab');
  });
});

describe('pullList', () => {
  it('leaves out images built on the archived server', () => {
    const m = normalizeManifest({ ...manifest, imageDigests: { 'redis:6': 'redis@sha256:a', 'tidepool_django': 'x@sha256:b' }, localImages: ['tidepool_django'] });
    expect(pullList(m)).toEqual({ 'redis:6': 'redis@sha256:a' });
  });
});
