import { describe, it, expect } from 'vitest';
import { archivePlanDocument, restorePlanDocument, stateResources, refusedHostPlan, type PlanPath } from '../src/utils/archive-plan-json';
import type { ArchiveManifest } from '../src/utils/archive-format';

const res = (type: string, name: string, values: Record<string, unknown>) => ({ address: `${type}.${name}`, mode: 'managed', type, name, values });
const state = {
  values: {
    root_module: {
      resources: [
        res('hcloud_server', 'instance', { id: '51234567', name: 'atlas-production' }),
        res('hcloud_volume', 'data', { id: '100200', name: 'atlas-production-data' }),
        res('cloudflare_record', 'root', { id: 'c0ffee', name: 'atlas.example.com' }),
        res('aws_s3_bucket', 'backups', { id: 'atlas-backups', bucket: 'atlas-backups' }),
      ],
    },
  },
};

const paths: PlanPath[] = [
  { source: '/home/app/app/uploads', serverPath: '/home/app/app/uploads', role: 'data', kind: 'dir', bytes: 734003200, files: 18233, dockerVolume: null },
  { source: 'docker-volume:pgdata', serverPath: '/var/lib/docker/volumes/pgdata/_data', role: 'data', kind: 'dir', bytes: 52428800, files: 1650, dockerVolume: 'pgdata' },
  { source: '/etc/letsencrypt', serverPath: '/etc/letsencrypt', role: 'extra', kind: 'dir', bytes: 40960, files: 41, dockerVolume: null },
];

const key = { project: 'atlas', environment: 'production', provider: 'hetzner' };

describe('stateResources', () => {
  it('reads each resource type, name and remote id from state', () => {
    expect(stateResources(state, ['hcloud_server.instance', 'aws_s3_bucket.backups'])).toEqual([
      { address: 'hcloud_server.instance', type: 'hcloud_server', name: 'atlas-production', remoteId: '51234567' },
      { address: 'aws_s3_bucket.backups', type: 'aws_s3_bucket', name: 'atlas-backups', remoteId: 'atlas-backups' },
    ]);
  });
});

describe('archivePlanDocument', () => {
  it('describes a plan with what is destroyed and what keeps billing', async () => {
    const doc = archivePlanDocument({
      ...key,
      archiveId: '2026-12-04-ab12cd34',
      store: { root: '/Users/example/boundary-archives', freeBytes: 412316860416 },
      paths,
      snapshot: true,
      destroy: ['hcloud_server.instance', 'hcloud_volume.data', 'cloudflare_record.root'],
      keep: ['aws_s3_bucket.backups'],
      state,
      warnings: ['ghcr.io/example/app:1.4 is no longer served by its registry; a restore can\'t pull it.'],
      refusals: [],
    });
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'archive', totalBytes: 786472960, snapshot: true, refusals: [] });
    expect(doc.keep).toEqual([{ address: 'aws_s3_bucket.backups', type: 'aws_s3_bucket', name: 'atlas-backups', remoteId: 'atlas-backups' }]);
    expect(doc.destroy.map((r) => r.remoteId)).toEqual(['51234567', '100200', 'c0ffee']);
    await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/archive-plan.json');
  });

  it('still describes what it measured when it refuses', async () => {
    const doc = archivePlanDocument({
      ...key,
      archiveId: null,
      store: { root: '/Users/example/boundary-archives', freeBytes: 412316860416 },
      paths: [paths[0]!, { source: '/srv/missing', serverPath: '/srv/missing', role: 'data', kind: 'missing', bytes: 0, files: 0, dockerVolume: null }],
      snapshot: true,
      destroy: [],
      keep: [],
      state: null,
      warnings: [],
      refusals: ["These paths don't exist on the server:\n  /srv/missing"],
    });
    expect(doc.archiveId).toBeNull();
    expect(doc.refusals).toHaveLength(1);
    expect(doc.paths[1]!.kind).toBe('missing');
    await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/archive-plan-refused.json');
  });
});

describe('restorePlanDocument', () => {
  const manifest = {
    version: 1, id: '2026-12-02-bbbb', createdAt: '2026-12-02T10:00:00.000Z', cliVersion: '0.0.1', project: 'atlas',
    environment: 'production', provider: 'digitalocean', region: 'fra1', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64',
    osRelease: 'Ubuntu 24.04.1 LTS', configSha256: 'x', userDataSha256: null, compression: 'zstd', appCommit: null,
    imageDigests: { 'ghcr.io/example/app:1.4': 'ghcr.io/example/app@sha256:1111' },
    entries: [
      { index: 0, source: '/home/app/app/uploads', role: 'data', kind: 'dir', serverPath: '/home/app/app/uploads', bytes: 734003200, files: 18233, stream: 'data/0.tar.zst', sha256: 'a' },
    ],
  } as unknown as ArchiveManifest;

  it('lists a refusal for an archive from another provider', async () => {
    const doc = restorePlanDocument({
      ...key,
      manifest,
      phases: ['deploy', 'wait', 'stop', 'extract', 'start', 'record'],
      streamCheck: [{ stream: 'data/0.tar.zst', ok: true, problems: [] }],
      warnings: [],
      refusals: ["Archive 2026-12-02-bbbb is from digitalocean; restoring to another provider (hetzner) isn't supported yet."],
    });
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'restore', archive: { id: '2026-12-02-bbbb', bytes: 734003200, files: 18233 } });
    expect(doc.images).toEqual(['ghcr.io/example/app:1.4']);
    await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot('../docs/samples/archive-json/restore-plan-refused.json');
  });

  it('has no archive when there is none to restore', () => {
    const doc = restorePlanDocument({ ...key, manifest: null, phases: [], streamCheck: [], warnings: [], refusals: ["production on hetzner isn't archived, so there is nothing to restore it from."] });
    expect(doc.archive).toBeNull();
    expect(doc.paths).toEqual([]);
  });
});

describe('refusedHostPlan', () => {
  const key = { project: 'tidepool', environment: 'old-app-2019', provider: 'digitalocean' };
  it('is a refused plan with origin host', () => {
    const doc = refusedHostPlan(key, 'no SSH') as Record<string, unknown>;
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'archive', origin: 'host', archiveId: null, refusals: ['no SSH'] });
    expect('sourceSnapshot' in doc).toBe(false);
    expect(doc['nativeDatabases']).toEqual([]);
  });
  it('adds the snapshot fields for a snapshot run', () => {
    const snapshot = {
      sourceSnapshot: { provider: 'digitalocean' as const, id: '111', name: 'old-app-2019' },
      temporaryServer: null,
      earlierRunLeftovers: [{ kind: 'sshKey' as const, id: 'k1', name: 'boundary-snapshot-0ldrun00', billing: false }],
    };
    expect(refusedHostPlan(key, 'no SSH', snapshot)).toMatchObject(snapshot);
  });
});
