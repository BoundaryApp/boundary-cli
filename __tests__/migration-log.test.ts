import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MigrationRunLog, secretValues, formatMs } from '../src/utils/migration-log';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-log-'));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const events = (log: MigrationRunLog) =>
  fs
    .readFileSync(path.join(log.dir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

const output = (log: MigrationRunLog) => fs.readFileSync(path.join(log.dir, 'output.log'), 'utf8');

describe('secretValues', () => {
  it('picks values of secret-looking names, longest first, ignoring short ones', () => {
    expect(
      secretValues({ TF_VAR_vultr_api_key: 'abcdefgh1234', sudo_password: 'hunter2hunter2', vultr_region: 'ewr', X_TOKEN: 'short' })
    ).toEqual(['hunter2hunter2', 'abcdefgh1234']);
  });
});

describe('formatMs', () => {
  it('formats milliseconds, seconds and minutes', () => {
    expect(formatMs(250)).toBe('250ms');
    expect(formatMs(12_340)).toBe('12.3s');
    expect(formatMs(185_000)).toBe('3m05s');
  });
});

describe('MigrationRunLog', () => {
  it('creates a private run directory under migrate/', () => {
    const log = MigrationRunLog.create(root, 'dev-vultr-run', []);
    expect(path.dirname(log.dir)).toBe(path.join(root, 'migrate'));
    expect(path.basename(log.dir)).toMatch(/^\d{8}-\d{6}-dev-vultr-run$/);
    expect(fs.statSync(log.dir).mode & 0o777).toBe(0o700);
  });

  it('records nested spans with durations and failures', async () => {
    const log = new MigrationRunLog(path.join(root, 'r'), []);
    await log.span('copy', async () => {
      await log.span('ssh root: copy', async () => undefined);
    });
    await expect(log.span('sync', async () => Promise.reject(new Error('rsync exited 23')))).rejects.toThrow();

    expect(log.spans.map((s) => [s.path, s.depth, s.ok])).toEqual([
      ['copy > ssh root: copy', 1, true],
      ['copy', 0, true],
      ['sync', 0, false],
    ]);
    const end = events(log).find((e) => e.type === 'span.end' && e.name === 'sync');
    expect(end.error).toBe('rsync exited 23');
    expect(end.stack).toContain('rsync exited 23');
    expect(Object.keys(log.topLevelMs())).toEqual(['copy', 'sync']);
    expect(log.summaryLines().map((l) => l.trim().replace(/^\S+\s+/, ''))).toEqual([
      'copy',
      'ssh root: copy',
      'sync  (failed)',
    ]);
  });

  it('splits child output into timestamped lines across chunks and echoes it', () => {
    const log = new MigrationRunLog(path.join(root, 'r'), []);
    const sink = log.sink('root copy');
    sink('stdout', Buffer.from('first li'));
    sink('stdout', Buffer.from('ne\nsecond\r\nthi'));
    sink('stderr', 'oops\n');
    sink.flush();
    const lines = output(log).trim().split('\n');
    expect(lines.map((l) => l.replace(/^\S+ /, ''))).toEqual([
      '[root copy] first line',
      '[root copy] second',
      '[root copy !] oops',
      '[root copy] thi',
    ]);
    expect(process.stdout.write).toHaveBeenCalledWith('first line\n');
    expect(process.stderr.write).toHaveBeenCalledWith('oops\n');
  });

  it('keeps output out of the console when echo is off', () => {
    const log = new MigrationRunLog(path.join(root, 'r'), []);
    const sink = log.sink('state', { echo: false });
    sink('stdout', '== cpus\n2\n');
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(output(log)).toContain('[state] 2');
  });

  it('turns @@boundary markers into sub-spans and closes unfinished ones as failed', async () => {
    const log = new MigrationRunLog(path.join(root, 'r'), []);
    await log.span('copy', async () => {
      const sink = log.sink('root copy');
      sink('stdout', '@@boundary begin rsync /srv/a\nsent 10 bytes\n@@boundary end rsync /srv/a\n');
      sink('stdout', '@@boundary begin rsync /srv/b\n');
      sink.flush();
    });
    expect(log.spans.map((s) => [s.path, s.ok])).toEqual([
      ['copy > rsync /srv/a', true],
      ['copy > rsync /srv/b', false],
      ['copy', true],
    ]);
    expect(output(log)).not.toContain('@@boundary');
  });

  it('replaces secret values in events, output and files other processes wrote', () => {
    const log = new MigrationRunLog(path.join(root, 'r'), secretValues({ vultr_api_key: 'SECRETKEY123' }));
    log.addSecrets(['s3cr3t-password']);
    log.event('http', { headers: 'Authorization: Bearer SECRETKEY123' });
    log.sink('x')('stdout', 'pw=s3cr3t-password\n');
    const tf = log.nextTerraformLogPath('apply');
    fs.writeFileSync(tf, 'Authorization: Bearer SECRETKEY123\n');
    log.scrubFile(tf);

    const all = [fs.readFileSync(path.join(log.dir, 'events.jsonl'), 'utf8'), output(log), fs.readFileSync(tf, 'utf8')].join('');
    expect(all).not.toContain('SECRETKEY123');
    expect(all).not.toContain('s3cr3t-password');
    expect(all.match(/\[redacted\]/g)).toHaveLength(3);
    expect(path.basename(tf)).toBe('terraform-01-apply.log');
    expect(fs.statSync(tf).mode & 0o777).toBe(0o600);
  });

  it('adds up time the app was stopped', () => {
    vi.useFakeTimers();
    try {
      const log = new MigrationRunLog(path.join(root, 'r'), []);
      log.appDown();
      vi.advanceTimersByTime(5_000);
      log.appUp();
      vi.advanceTimersByTime(60_000);
      log.appDown();
      vi.advanceTimersByTime(2_000);
      expect(log.downtimeMs()).toBe(7_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prints a heartbeat when the innermost span is quiet', async () => {
    vi.useFakeTimers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const log = new MigrationRunLog(path.join(root, 'r'), [], 1_000);
      let finish!: () => void;
      const running = log.span('terraform apply', () => new Promise<void>((r) => (finish = r)));
      await vi.advanceTimersByTimeAsync(2_500);
      finish();
      await running;
      expect(logSpy.mock.calls.some(([m]) => String(m).includes('still running terraform apply'))).toBe(true);
      expect(events(log).some((e) => e.type === 'heartbeat')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
