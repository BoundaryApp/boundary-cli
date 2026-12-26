import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  streamName,
  archiveDir,
  parseInventory,
  tarCreateCommand,
  inventoryScript,
  describeArchiveContents,
  WHOLE_FILESYSTEM_SOURCE,
  WHOLE_FILESYSTEM_EXCLUDES,
  restoreEntryScript,
  sha256SumsText,
  parseSha256Sums,
  normalizeManifest,
  checkRestore,
  type ArchiveEntry,
} from '../src/utils/archive-format';

const entry = (over: Partial<ArchiveEntry> = {}): ArchiveEntry => ({
  index: 0,
  source: '/srv/data',
  role: 'data',
  kind: 'dir',
  serverPath: '/srv/data',
  bytes: 10,
  files: 3,
  stream: 'data/0.tar.zst',
  ...over,
});

describe('archive format', () => {
  it('names streams by index and compression', () => {
    expect(streamName(2, 'zstd')).toBe('data/2.tar.zst');
    expect(streamName(0, 'gzip')).toBe('data/0.tar.gz');
  });

  it('lays archives out under project, environment and id', () => {
    expect(archiveDir('/store', 'proj', 'prod', 'a1')).toBe('/store/proj/prod/a1');
  });

  it('parses the inventory script output', () => {
    const out = [
      '/srv/data\tdir\t2048\t7',
      '/srv/gone\tmissing\t0\t0',
      'zstd\tno',
      'os\tUbuntu 24.04.3 LTS',
      'arch\tx86_64',
      'image\tredis:7\tredis@sha256:aaa',
      'image\tnginx:1\tnginx@sha256:bbb',
    ].join('\n');
    const inv = parseInventory(out);
    expect(inv.paths.get('/srv/data')).toEqual({ kind: 'dir', bytes: 2048, files: 7 });
    expect(inv.paths.get('/srv/gone')?.kind).toBe('missing');
    expect(inv.zstd).toBe(false);
    expect(inv.osRelease).toBe('Ubuntu 24.04.3 LTS');
    expect(inv.arch).toBe('x86_64');
    expect(inv.imageDigests).toEqual({ 'redis:7': 'redis@sha256:aaa', 'nginx:1': 'nginx@sha256:bbb' });
  });

  it('quotes paths in the tar command and keeps numeric owners', () => {
    const cmd = tarCreateCommand({ kind: 'dir', serverPath: "/srv/it's" }, 'zstd');
    expect(cmd).toContain(`-C '/srv/it'\\''s'`);
    expect(cmd).toContain('--numeric-owner');
    expect(cmd).toContain('pipefail');
    expect(cmd).toContain('zstd');
  });

  it('streams a whole filesystem on one file system, minus the excludes', () => {
    const cmd = tarCreateCommand({ kind: 'dir', serverPath: WHOLE_FILESYSTEM_SOURCE, wholeFilesystem: true }, 'zstd');
    expect(cmd).toContain('--one-file-system');
    expect(cmd).toMatch(/-C '?\/'? /);
    for (const x of WHOLE_FILESYSTEM_EXCLUDES) expect(cmd).toContain(`--exclude=.${x}`);
    expect(cmd).toContain('--exclude=./tmp');
    expect(cmd).toContain('--numeric-owner --xattrs --acls');
    expect(cmd).toContain('pipefail');
    expect(tarCreateCommand({ kind: 'dir', serverPath: '/srv/data' }, 'zstd')).not.toContain('--one-file-system');
    expect(tarCreateCommand({ kind: 'file', serverPath: '/srv/data/x' }, 'zstd')).not.toContain('--exclude');
  });

  it("counts tar's exit 1 (file changed as we read it) as success for a whole filesystem, and 2 as failure", () => {
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-shim-'));
    const cmd = tarCreateCommand({ kind: 'dir', serverPath: WHOLE_FILESYSTEM_SOURCE, wholeFilesystem: true }, 'zstd');
    const run = (code: number): number => {
      fs.writeFileSync(path.join(shim, 'tar'), `#!/bin/sh\necho data\nexit ${code}\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(shim, 'zstd'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
      return spawnSync('bash', ['-c', cmd], { env: { ...process.env, PATH: `${shim}:${process.env['PATH']}` } }).status ?? -1;
    };
    expect(run(0)).toBe(0);
    expect(run(1)).toBe(0);
    expect(run(2)).toBe(2);
    expect(cmd).toContain('--warning=no-file-changed');
    expect(tarCreateCommand({ kind: 'dir', serverPath: '/srv/data' }, 'zstd')).not.toContain('rc=');
  });

  it('measures a whole filesystem with du -sxb and find -xdev minus the excludes', () => {
    const script = inventoryScript([{ serverPath: WHOLE_FILESYSTEM_SOURCE, wholeFilesystem: true }, { serverPath: '/srv/data' }]);
    expect(script).toContain('du -sxb');
    expect(script).toContain('-xdev');
    for (const x of WHOLE_FILESYSTEM_EXCLUDES) expect(script).toContain(x);
    expect(script).toContain("printf '%s\\tdir\\t%s\\t%s\\n' '/' ");
    expect(script).toContain('du -sb "$p"');
    // Each exclude on the same file system is measured and subtracted from the du of /.
    for (const x of WHOLE_FILESYSTEM_EXCLUDES) expect(script).toContain(`du -sxb '${x}'`);
    expect(script).toContain('stat -c %d');
    expect(script).toContain('total=$((total - ');
  });

  it('archives a file entry from its directory', () => {
    const cmd = tarCreateCommand({ kind: 'file', serverPath: '/opt/app/.env' }, 'gzip');
    expect(cmd).toContain(`-C '/opt/app'`);
    expect(cmd).toContain(`'.env'`);
    expect(cmd).toContain('gzip');
  });

  it('moves an existing path aside before extracting', () => {
    const script = restoreEntryScript({ entry: entry(), restoreId: 'r1', compression: 'zstd' });
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('.pre-restore-r1');
    expect(script).toContain('-xf -');
  });

  it('resolves a Docker volume on the new server and creates it with its labels when missing', () => {
    const script = restoreEntryScript({
      entry: entry({ source: 'docker-volume:data', dockerVolume: { name: 'app_data', labels: { 'com.docker.compose.project': 'app' } } }),
      restoreId: 'r1',
      compression: 'zstd',
    });
    expect(script).toContain(`docker volume inspect`);
    expect(script).toContain(`docker volume create`);
    expect(script).toContain(`--label 'com.docker.compose.project=app'`);
  });

  it('round-trips SHA256SUMS', () => {
    const entries = [entry({ sha256: 'a'.repeat(64) }), entry({ index: 1, stream: 'data/1.tar.zst', sha256: 'b'.repeat(64) })];
    const sums = parseSha256Sums(sha256SumsText(entries));
    expect(sums.get('data/0.tar.zst')).toBe('a'.repeat(64));
    expect(sums.get('data/1.tar.zst')).toBe('b'.repeat(64));
  });
});

describe('manifest version 2', () => {
  const v1 = {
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
    entries: [entry({ source: '/srv/data', sha256: 'a'.repeat(64) })],
    imageDigests: {},
    appCommit: null,
  };
  const current = {
    provider: 'hetzner' as const,
    configSha256: 'cfg',
    userDataSha256: 'ud',
    dataPaths: ['/srv/data'],
    extraPaths: [] as string[],
    arch: 'x86_64',
    appSteps: 'docker' as const,
  };

  it('normalizeManifest fills v2 fields for a v1 manifest', () => {
    const m = normalizeManifest(v1);
    expect(m.origin).toBe('environment');
    expect(m.localImages).toEqual([]);
    expect(m.instance).toBeNull();
    expect(m.host).toBeNull();
    expect(m.owners).toEqual({ users: {}, groups: {} });
    expect(m.composeProjects).toEqual([]);
  });

  it('checkRestore allows another provider', () => {
    const m = normalizeManifest({ ...v1, provider: 'vultr' });
    expect(checkRestore(m, { ...current, provider: 'hetzner' }).errors).toEqual([]);
  });

  it('checkRestore allows a host archive with no provider', () => {
    const m = normalizeManifest({ ...v1, version: 2, origin: 'host', provider: null, configSha256: null, userDataSha256: null });
    expect(checkRestore(m, current).errors).toEqual([]);
  });

  it('checkRestore warns on a different architecture', () => {
    const m = normalizeManifest({ ...v1, version: 2, origin: 'host', host: { address: '1.2.3.4', user: 'root', arch: 'x86_64' } });
    const r = checkRestore(m, { ...current, arch: 'aarch64' });
    const arch = r.warnings.filter((w) => w.includes('x86_64') && w.includes('aarch64'));
    expect(arch).toHaveLength(1);
  });

  it('checkRestore refuses local images with the Docker defaults, and warns with configured steps', () => {
    const m = normalizeManifest({ ...v1, version: 2, origin: 'host', localImages: ['tidepool_server_production_django'] });
    const docker = checkRestore(m, current);
    expect(docker.errors.join('\n')).toContain('tidepool_server_production_django');
    expect(docker.errors.join('\n')).toContain('start');
    const config = checkRestore(m, { ...current, appSteps: 'config' });
    expect(config.errors).toEqual([]);
    expect(config.warnings.join('\n')).toContain('tidepool_server_production_django');
  });

  it('checkRestore warns for owners missing on the server', () => {
    const m = normalizeManifest({ ...v1, version: 2, origin: 'host', owners: { users: { '1003': 'gitlab', '0': 'root' }, groups: {} } });
    const r = checkRestore(m, { ...current, serverOwners: { uids: new Set(['0']), gids: new Set(['0']) } });
    const owner = r.warnings.filter((w) => w.includes('1003'));
    expect(owner).toHaveLength(1);
    expect(owner[0]).toContain('gitlab');
  });

  it('checkRestore names the commit of an archived Compose directory', () => {
    const m = normalizeManifest({
      ...v1,
      version: 2,
      origin: 'host',
      composeProjects: [{ name: 'tidepool-server', workingDir: '/home/gitlab/tidepool-server', configFiles: [], commit: '1a2b3c4' }],
    });
    expect(checkRestore(m, current).warnings.filter((w) => w.includes('1a2b3c4'))).toHaveLength(1);
  });

  it('checkRestore skips the infra.json and user_data warnings when the manifest has no hashes', () => {
    const m = normalizeManifest({ ...v1, version: 2, origin: 'host', configSha256: null, userDataSha256: null });
    expect(checkRestore(m, { ...current, configSha256: 'other', userDataSha256: 'other' }).warnings).toEqual([]);
  });
});

import { restoreGuide, type ArchiveManifest } from '../src/utils/archive-format';

describe('restoreGuide', () => {
  const manifest = (over: Partial<ArchiveManifest> = {}): ArchiveManifest => ({
    version: 2,
    id: '2026-12-07-abcd1234',
    createdAt: '2026-12-07T10:00:00Z',
    cliVersion: '0.0.1',
    project: 'cleanup',
    environment: 'tidepool-os-a1b2c3d4e5',
    origin: 'host',
    provider: 'vultr',
    instance: { provider: 'vultr', id: 'v2', label: 'tidepool-os-a1b2c3d4e5', region: 'ewr', plan: 'vc2-1c-1gb' },
    host: { address: '192.0.2.10', user: 'root', arch: 'x86_64' },
    region: null,
    size: null,
    image: null,
    osRelease: 'Ubuntu 22.04',
    configSha256: null,
    userDataSha256: null,
    compression: 'zstd',
    entries: [
      { index: 0, source: 'docker-volume:app_pg', role: 'data', kind: 'dir', serverPath: '/var/lib/docker/volumes/app_pg/_data', dockerVolume: { name: 'app_pg', labels: { 'com.docker.compose.project': 'app' } }, bytes: 52 * 1024 ** 2, files: 1200, stream: 'data/0.tar.zst' },
      { index: 1, source: '/srv/app', role: 'extra', kind: 'dir', serverPath: '/srv/app', bytes: 4096, files: 3, stream: 'data/1.tar.zst' },
      { index: 2, source: '/etc/app.conf', role: 'data', kind: 'file', serverPath: '/etc/app.conf', bytes: 200, files: 1, stream: 'data/2.tar.zst' },
    ],
    imageDigests: {},
    appCommit: null,
    owners: { users: {}, groups: {} },
    composeProjects: [],
    localImages: ['app_web'],
    ...over,
  });

  it('names native databases in the restore guide', () => {
    const text = restoreGuide(
      manifest({ nativeDatabases: [{ process: 'postgres', unit: 'postgresql@16-main.service', version: '16.4', dataDir: '/var/lib/postgresql/16/main' }] })
    );
    expect(text).toContain('## Databases that ran outside containers');
    expect(text).toContain('- postgres 16.4 (postgresql@16-main.service), data in /var/lib/postgresql/16/main');
    expect(text).toContain('opens only with the same major version');
    expect(restoreGuide(manifest())).not.toContain('outside containers');
  });

  it('gives the extract command for a Docker volume, a directory and a file', () => {
    const text = restoreGuide(manifest());
    expect(text).toContain("docker volume create --label 'com.docker.compose.project=app' 'app_pg'");
    expect(text).toContain(`zstd -q -d -c data/0.tar.zst | tar --numeric-owner --xattrs '--xattrs-include=*' --acls -C "$(docker volume inspect -f '{{.Mountpoint}}' 'app_pg')" -xf -`);
    expect(text).toContain("mkdir -p '/srv/app'");
    expect(text).toContain("zstd -q -d -c data/1.tar.zst | tar --numeric-owner --xattrs '--xattrs-include=*' --acls -C '/srv/app' -xf -");
    expect(text).toContain("zstd -q -d -c data/2.tar.zst | tar --numeric-owner --xattrs '--xattrs-include=*' --acls -C '/etc' -xf -");
  });

  it('says where the archive came from and how to restore it with boundary', () => {
    const text = restoreGuide(manifest());
    expect(text).toContain('# Restoring archive 2026-12-07-abcd1234');
    expect(text).toContain('tidepool-os-a1b2c3d4e5');
    expect(text).toContain('vc2-1c-1gb');
    expect(text).toContain('x86_64');
    expect(text).toContain('boundary-cli restore <environment> <provider> --archive 2026-12-07-abcd1234 --from cleanup/tidepool-os-a1b2c3d4e5');
    expect(text).toContain('boundary-cli archive tidepool-os-a1b2c3d4e5 --host root@192.0.2.10 --list');
  });

  it('lists the images built on the server', () => {
    expect(restoreGuide(manifest())).toMatch(/app_web/);
  });

  it('extracts a whole-filesystem stream beside the root and says what was excluded', () => {
    const text = restoreGuide(manifest({ wholeFilesystem: true, entries: [{ index: 0, source: '/', role: 'data', kind: 'dir', serverPath: '/', wholeFilesystem: true, bytes: 10, files: 2, stream: 'data/0.tar.zst' }] }));
    expect(text).toContain('-C /mnt/restored-root -xf -');
    expect(text).not.toContain("-C '/' -xf");
    expect(text).toContain('/tmp');
    expect(text).toContain('1777');
  });

  it('uses gzip for a gzip archive', () => {
    const text = restoreGuide(manifest({ compression: 'gzip', entries: [{ ...manifest().entries[1]!, stream: 'data/1.tar.gz' }] }));
    expect(text).toContain('gzip -d -c data/1.tar.gz | tar');
    expect(text).not.toContain('zstd');
  });
});

describe('describeArchiveContents', () => {
  it('says whole filesystem or counts paths', () => {
    expect(describeArchiveContents({ wholeFilesystem: true, entries: [{}] })).toBe('whole filesystem');
    expect(describeArchiveContents({ entries: [{}, {}] })).toBe('2 paths');
    expect(describeArchiveContents({ entries: [{}] })).toBe('1 path');
  });
});
