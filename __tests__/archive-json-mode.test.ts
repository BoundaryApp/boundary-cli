import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';

describe('archive and restore runs in JSON mode', () => {
  it('print only JSON lines on stdout, whatever the phases and their children write', () => {
    const r = spawnSync('npx', ['tsx', path.join('fixtures', 'json-mode-run.ts')], {
      cwd: __dirname,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(__dirname, 'fixtures', 'fake-bin')}:${process.env['PATH']}` },
    });
    expect(r.status).toBe(0);
    const lines = r.stdout.split('\n').filter(Boolean);
    const events = lines.map((l) => JSON.parse(l) as { type: string });
    expect(events.map((e) => e.type)).toEqual([
      'run.start', 'phase.start', 'phase.end', 'phase.start', 'phase.end', 'phase.start', 'phase.end', 'run.end',
    ]);
    for (const text of ['console.log in stop', 'stdout write in copy', 'remote stdout line', 'local child', 'terraform output line']) {
      expect(r.stderr).toContain(text);
    }
  });
});
