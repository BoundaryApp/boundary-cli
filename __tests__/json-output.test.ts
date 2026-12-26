import { describe, it, expect, afterEach } from 'vitest';
import { Writable } from 'stream';
import { spawnSync } from 'child_process';
import path from 'path';
import { enterJsonMode, emitJson, childStdout, isJsonMode, jsonModeFor, resetJsonModeForTests } from '../src/utils/json-output';

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  }) as unknown as NodeJS.WriteStream;
  return { stream, text: () => chunks.join('') };
}

afterEach(() => resetJsonModeForTests());

describe('JSON output mode', () => {
  it('sends ordinary stdout writes to stderr and emitJson to stdout', () => {
    const out = capture();
    const err = capture();
    enterJsonMode({ stdout: out.stream, stderr: err.stream });
    out.stream.write('human\n');
    emitJson({ type: 'x' });
    expect(out.text()).toBe('{"type":"x"}\n');
    expect(err.text()).toContain('human');
    expect(isJsonMode()).toBe(true);
  });

  it('pretty-prints a document when asked', () => {
    const out = capture();
    enterJsonMode({ stdout: out.stream, stderr: capture().stream });
    emitJson({ a: 1 }, { pretty: true });
    expect(out.text()).toBe('{\n  "a": 1\n}\n');
  });

  it('gives children fd 2 for stdout in JSON mode', () => {
    expect(childStdout()).toBe('inherit');
    enterJsonMode({ stdout: capture().stream, stderr: capture().stream });
    expect(childStdout()).toBe(2);
  });

  it('keeps a child spawned by localSpawn off stdout', () => {
    const r = spawnSync('npx', ['tsx', path.join('fixtures', 'json-mode-child.ts')], { cwd: __dirname, encoding: 'utf8' });
    expect(r.stdout).toBe('{"done":true}\n');
    expect(r.stderr).toContain('child');
    expect(r.stderr).toContain('console line');
  });
});

describe('jsonModeFor', () => {
  const argv = (...a: string[]) => ['node', 'boundary', ...a];
  it('is true for archive and restore with --json', () => {
    expect(jsonModeFor(argv('archive', 'production', 'hetzner', '--json'))).toBe(true);
    expect(jsonModeFor(argv('restore', 'production', '--resume', '--json'))).toBe(true);
    expect(jsonModeFor(argv('archives', '--all', '--json'))).toBe(true);
    expect(jsonModeFor(argv('projects', '--json'))).toBe(true);
    expect(jsonModeFor(argv('projects', '--all', '--json'))).toBe(true);
    expect(jsonModeFor(argv('snapshots', 'vultr', '--json'))).toBe(true);
    expect(jsonModeFor(argv('snapshots', 'vultr', '--delete', 's1', '--confirm', 'x', '--json'))).toBe(true);
  });
  it('is false otherwise', () => {
    expect(jsonModeFor(argv('archive', 'production', 'hetzner'))).toBe(false);
    expect(jsonModeFor(argv('deploy', 'production', '--json'))).toBe(false);
    expect(jsonModeFor(argv('cost', '--json'))).toBe(false);
    expect(jsonModeFor(argv('projects'))).toBe(false);
  });
});
