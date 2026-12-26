import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { Readable } from 'stream';
import { LocalArchiveStore, verifyStream } from '../src/utils/archive-store';
import type { ArchiveEntry } from '../src/utils/archive-format';

let tmp: string;
let store: LocalArchiveStore;

/** A zstd-compressed tar of a directory holding two files: three entries with `./`. */
function fixtureStream(): Buffer {
  const src = path.join(tmp, 'src');
  fs.mkdirpSync(src);
  fs.writeFileSync(path.join(src, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(src, 'b.txt'), 'beta\n');
  const tar = execFileSync('tar', ['-C', src, '-cf', '-', '.']);
  return zlib.zstdCompressSync(tar);
}

function entry(over: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return {
    index: 0,
    source: '/srv/data',
    role: 'data',
    kind: 'dir',
    serverPath: '/srv/data',
    bytes: 11,
    files: 3,
    stream: 'data/0.tar.zst',
    ...over,
  };
}

function manifest(id: string, createdAt: string): Record<string, unknown> {
  return {
    version: 1,
    id,
    createdAt,
    cliVersion: '0.0.0',
    project: 'proj',
    environment: 'prod',
    provider: 'hetzner',
    region: null,
    size: null,
    image: null,
    osRelease: null,
    configSha256: 'x',
    userDataSha256: null,
    compression: 'zstd',
    entries: [],
    imageDigests: {},
    appCommit: null,
  };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-store-'));
  store = new LocalArchiveStore(path.join(tmp, 'store'));
});

afterEach(async () => {
  await fs.remove(tmp);
});

describe('LocalArchiveStore', () => {
  it('writes a stream, returns its sha256, and leaves no partial file', async () => {
    const bytes = fixtureStream();
    const result = await store.writeStream('proj', 'prod', 'a1', 'data/0.tar.zst', Readable.from([bytes]));
    expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(result.bytes).toBe(bytes.length);
    const dir = store.dir('proj', 'prod', 'a1');
    expect(await fs.pathExists(path.join(dir, 'data/0.tar.zst'))).toBe(true);
    expect(await fs.pathExists(path.join(dir, 'data/0.tar.zst.partial'))).toBe(false);
  });

  it('removes the partial file and keeps no stream when the source fails halfway', async () => {
    const failing = new Readable({
      read() {
        this.push(Buffer.from('some bytes'));
        this.destroy(new Error('ssh dropped'));
      },
    });
    await expect(store.writeStream('proj', 'prod', 'a1', 'data/0.tar.zst', failing)).rejects.toThrow('ssh dropped');
    const dir = store.dir('proj', 'prod', 'a1');
    expect(await fs.pathExists(path.join(dir, 'data/0.tar.zst'))).toBe(false);
    expect(await fs.pathExists(path.join(dir, 'data/0.tar.zst.partial'))).toBe(false);
  });

  it('lists only directories with a manifest, newest first', async () => {
    await store.writeFile('proj', 'prod', 'old', 'manifest.json', JSON.stringify(manifest('old', '2026-01-01T00:00:00Z')));
    await store.writeFile('proj', 'prod', 'new', 'manifest.json', JSON.stringify(manifest('new', '2026-06-01T00:00:00Z')));
    await fs.mkdirp(path.join(store.dir('proj', 'prod', 'half'), 'data'));
    expect((await store.list('proj', 'prod')).map((m) => m.id)).toEqual(['new', 'old']);
    expect((await store.list('proj')).map((m) => m.id)).toEqual(['new', 'old']);
  });

  it('reports the running byte total while writing a stream', async () => {
    const seen: number[] = [];
    const source = Readable.from([Buffer.alloc(10), Buffer.alloc(20), Buffer.alloc(30)]);
    const r = await store.writeStream('p', 'prod', 'a1', 'data/0.tar.zst', source, (b) => seen.push(b));
    expect(seen).toEqual([10, 30, 60]);
    expect(r.bytes).toBe(60);
  });

  it('reports bytes read while reading a stream back', async () => {
    await store.writeStream('p', 'prod', 'a1', 'data/0.tar.zst', Readable.from([Buffer.alloc(100)]));
    let last = 0;
    const stream = store.openStream('p', 'prod', 'a1', 'data/0.tar.zst', (b) => (last = b));
    for await (const _ of stream) { /* drain */ }
    expect(last).toBe(100);
  });

  it('readManifest returns a normalized v1 manifest', async () => {
    await store.writeFile('proj', 'prod', 'old', 'manifest.json', JSON.stringify(manifest('old', '2026-01-01T00:00:00Z')));
    const m = await store.readManifest('proj', 'prod', 'old');
    expect(m.origin).toBe('environment');
    expect(m.localImages).toEqual([]);
    expect(m.instance).toBeNull();
  });

  it('reports free space on the store filesystem', async () => {
    expect(await store.freeBytes()).toBeGreaterThan(0);
  });
});

describe('verifyStream', () => {
  async function written(): Promise<ArchiveEntry> {
    const bytes = fixtureStream();
    const { sha256 } = await store.writeStream('proj', 'prod', 'a1', 'data/0.tar.zst', Readable.from([bytes]));
    return entry({ sha256 });
  }

  it('passes a good stream', async () => {
    const e = await written();
    expect(await verifyStream(store, 'proj', 'prod', 'a1', e, 'zstd')).toEqual([]);
  });

  it('reports a checksum mismatch after a byte changes', async () => {
    const e = await written();
    const file = path.join(store.dir('proj', 'prod', 'a1'), e.stream);
    const buf = await fs.readFile(file);
    buf[buf.length - 1] = buf[buf.length - 1]! ^ 0xff;
    await fs.writeFile(file, buf);
    const problems = await verifyStream(store, 'proj', 'prod', 'a1', e, 'zstd');
    expect(problems.join('\n')).toMatch(/sha256/);
  });

  it('records the archived count for a whole filesystem instead of failing on a different one', async () => {
    const e = { ...(await written()), files: 4, wholeFilesystem: true as const };
    expect(await verifyStream(store, 'proj', 'prod', 'a1', e, 'zstd')).toEqual([]);
    expect(e.files).toBe(3);
  });

  it('still fails a whole filesystem whose checksum differs', async () => {
    const e = { ...(await written()), wholeFilesystem: true as const, sha256: '0'.repeat(64) };
    expect((await verifyStream(store, 'proj', 'prod', 'a1', e, 'zstd')).join('\n')).toMatch(/sha256/);
  });

  it('reports a file count that differs from the server count', async () => {
    const e = await written();
    const problems = await verifyStream(store, 'proj', 'prod', 'a1', { ...e, files: 4 }, 'zstd');
    expect(problems.join('\n')).toMatch(/3 entries.*4/);
  });

  it('passes a stream whose tar stops reading before the padding after the end-of-archive blocks', async () => {
    const src = path.join(tmp, 'src');
    fs.mkdirpSync(src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'alpha\n');
    // tar -t exits at the end-of-archive blocks; the zeros after them stay unread, as with
    // the record padding of a small archive written by GNU tar.
    const tar = Buffer.concat([execFileSync('tar', ['-C', src, '-cf', '-', '.']), Buffer.alloc(4 * 1024 * 1024)]);
    const { sha256 } = await store.writeStream('proj', 'prod', 'a1', 'data/0.tar.zst', Readable.from([zlib.zstdCompressSync(tar)]));
    expect(await verifyStream(store, 'proj', 'prod', 'a1', entry({ sha256, files: 2 }), 'zstd')).toEqual([]);
  });

  it('reports a stream that is not compressed tar', async () => {
    const { sha256 } = await store.writeStream('proj', 'prod', 'a1', 'data/0.tar.zst', Readable.from([Buffer.from('not zstd')]));
    const problems = await verifyStream(store, 'proj', 'prod', 'a1', entry({ sha256 }), 'zstd');
    expect(problems.length).toBeGreaterThan(0);
  });
});
