/**
 * Where archives live. Step 1 has one store type: a local directory, laid out as
 * `<root>/<project>/<environment>/<archive id>/`.
 */
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { pipeline } from 'stream/promises';
import { Transform, Writable } from 'stream';
import { extractLifecycleArchiveFromConfig } from './lifecycle-update';
import { archiveDir, normalizeManifest, type ArchiveEntry, type ArchiveManifest, type Compression } from './archive-format';

export class LocalArchiveStore {
  constructor(readonly root: string) {}

  dir(project: string, environment: string, id: string): string {
    return archiveDir(this.root, project, environment, id);
  }

  /** Free bytes on the filesystem the store is on (its nearest existing ancestor, before first use). */
  async freeBytes(): Promise<number> {
    let p = path.resolve(this.root);
    while (!(await fs.pathExists(p))) p = path.dirname(p);
    const s = await fs.promises.statfs(p);
    return s.bavail * s.bsize;
  }

  /**
   * Write `source` to `<stream>.partial`, hashing as it goes, then rename it into place. On any
   * error the partial file is removed and the error rethrown, so a stream file only exists once
   * all of it arrived.
   */
  async writeStream(
    project: string,
    environment: string,
    id: string,
    stream: string,
    source: NodeJS.ReadableStream,
    onBytes?: (bytes: number) => void
  ): Promise<{ sha256: string; bytes: number }> {
    const file = path.join(this.dir(project, environment, id), stream);
    const partial = `${file}.partial`;
    await fs.mkdirp(path.dirname(file));
    const hash = createHash('sha256');
    let bytes = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        bytes += chunk.length;
        onBytes?.(bytes);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(source, tap, fs.createWriteStream(partial, { mode: 0o600 }));
      await fs.rename(partial, file);
    } catch (err) {
      await fs.remove(partial);
      throw err;
    }
    return { sha256: hash.digest('hex'), bytes };
  }

  async writeFile(project: string, environment: string, id: string, name: string, content: string): Promise<void> {
    const file = path.join(this.dir(project, environment, id), name);
    await fs.mkdirp(path.dirname(file));
    await fs.writeFile(file, content, { mode: 0o600 });
  }

  async readFile(project: string, environment: string, id: string, name: string): Promise<string> {
    return fs.readFile(path.join(this.dir(project, environment, id), name), 'utf8');
  }

  async readManifest(project: string, environment: string, id: string): Promise<ArchiveManifest> {
    return normalizeManifest(JSON.parse(await this.readFile(project, environment, id, 'manifest.json')));
  }

  /** Archives that have a manifest, newest first. Directories without one are unfinished runs. */
  async list(project: string, environment?: string): Promise<ArchiveManifest[]> {
    const base = path.join(this.root, project);
    if (!(await fs.pathExists(base))) return [];
    const envs = environment ? [environment] : await fs.readdir(base);
    const out: ArchiveManifest[] = [];
    for (const env of envs) {
      const envDir = path.join(base, env);
      if (!(await fs.pathExists(envDir))) continue;
      for (const id of await fs.readdir(envDir)) {
        if (await fs.pathExists(path.join(envDir, id, 'manifest.json'))) {
          out.push(await this.readManifest(project, env, id));
        }
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Read a stream file; `onBytes` gets the running total of bytes read. */
  openStream(project: string, environment: string, id: string, stream: string, onBytes?: (bytes: number) => void): NodeJS.ReadableStream {
    const file = fs.createReadStream(path.join(this.dir(project, environment, id), stream));
    if (onBytes) {
      let bytes = 0;
      file.on('data', (chunk: Buffer | string) => {
        bytes += chunk.length;
        onBytes(bytes);
      });
    }
    return file;
  }

  async remove(project: string, environment: string, id: string): Promise<void> {
    await fs.remove(this.dir(project, environment, id));
  }
}

/**
 * Re-read a stream from the store and check it: its sha256 against the one recorded when it was
 * written, that it decompresses, that it parses as tar, and that it holds as many entries as the
 * server counted. Returns the problems found; empty when the stream checks out.
 */
export async function verifyStream(
  store: LocalArchiveStore,
  project: string,
  environment: string,
  id: string,
  entry: ArchiveEntry,
  compression: Compression
): Promise<string[]> {
  const problems: string[] = [];
  const hash = createHash('sha256');
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const decompress = compression === 'zstd' ? zlib.createZstdDecompress() : zlib.createGunzip();
  const tar = spawn('tar', ['-tf', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let entries = 0;
  let partialLine = '';
  tar.stdout.on('data', (c: Buffer) => {
    const text = partialLine + c.toString('utf8');
    const lines = text.split('\n');
    partialLine = lines.pop() ?? '';
    entries += lines.length;
  });
  let tarErr = '';
  tar.stderr.on('data', (c: Buffer) => (tarErr += c.toString('utf8')));
  const tarExit = new Promise<number | null>((resolve) => tar.on('close', resolve));
  tar.stdin.on('error', () => undefined);
  // tar -t exits at the end-of-archive blocks without reading the record padding after them,
  // so the rest of the stream is still read, hashed and decompressed, and dropped here.
  const toTar = new Writable({
    write(chunk: Buffer, _enc, cb) {
      if (!tar.stdin.writable) return cb();
      const done = () => {
        tar.stdin.off('drain', done);
        tar.stdin.off('close', done);
        cb();
      };
      if (tar.stdin.write(chunk)) return cb();
      tar.stdin.once('drain', done);
      tar.stdin.once('close', done);
    },
    final(cb) {
      if (tar.stdin.writable) tar.stdin.end();
      cb();
    },
  });

  try {
    await pipeline(store.openStream(project, environment, id, entry.stream), tap, decompress, toTar);
  } catch (err) {
    problems.push(`${entry.stream} doesn't decompress: ${err instanceof Error ? err.message : String(err)}`);
    tar.kill();
  }
  const code = await tarExit;
  if (partialLine) entries += 1;

  const sha256 = hash.digest('hex');
  if (entry.sha256 && sha256 !== entry.sha256) {
    problems.push(`${entry.stream} sha256 is ${sha256}, expected ${entry.sha256}`);
  }
  if (problems.length === 0 && code !== 0) {
    problems.push(`${entry.stream} isn't a readable tar: ${tarErr.trim() || `tar exited ${code}`}`);
  }
  // A whole filesystem is a live root: files appear and go between the count and the copy, so the
  // archive's own count is recorded instead. Decompression, sha256 and tar still have to pass.
  if (problems.length === 0 && entry.wholeFilesystem) {
    entry.files = entries;
  } else if (problems.length === 0 && entries !== entry.files) {
    problems.push(`${entry.stream} holds ${entries} entries; the server counted ${entry.files}`);
  }
  return problems;
}

/** The archive store `lifecycle.archive.store` names, default `<workspace>/.boundary/archives`. */
export function resolveStore(workspaceRoot: string, config: unknown): LocalArchiveStore {
  const archive = extractLifecycleArchiveFromConfig(config);
  const configured = archive.store.path;
  if (!configured) return new LocalArchiveStore(path.join(workspaceRoot, '.boundary', 'archives'));
  const expanded = configured.startsWith('~/') ? path.join(os.homedir(), configured.slice(2)) : configured;
  return new LocalArchiveStore(path.resolve(workspaceRoot, expanded));
}
