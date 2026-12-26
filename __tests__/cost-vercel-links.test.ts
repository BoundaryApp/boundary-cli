import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readVercelLink,
  resolveVercelToken,
  vercelKeyFix,
  vercelMonthRange,
  vercelMonthOf,
  vercelMonthClosed,
} from '../src/cost/vercel-links';

describe('vercel links', () => {
  let root: string;
  let xdg: string;
  let prevXdg: string | undefined;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vercel-ws-'));
    xdg = mkdtempSync(join(tmpdir(), 'vercel-xdg-'));
    prevXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = xdg;
  });
  afterEach(() => {
    if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = prevXdg;
    rmSync(root, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  });
  const infra = (config: unknown) => writeFileSync(join(root, 'infra.json'), JSON.stringify(config));

  it('reads a link with defaults', () => {
    infra({ project: 'atlas', vercel: { team: 'team_a', projects: ['prj_1', 'site'] } });
    expect(readVercelLink(root)).toEqual({ link: { team: 'team_a', projects: ['prj_1', 'site'], teamCharges: false } });
  });

  it('reads teamCharges', () => {
    infra({ vercel: { team: 'team_a', teamCharges: true } });
    expect(readVercelLink(root)).toEqual({ link: { team: 'team_a', projects: [], teamCharges: true } });
  });

  it('accepts and ignores vercel.target, which projects --json reads', () => {
    infra({ vercel: { team: 'team_a', projects: ['prj_1'], target: 'staging' } });
    expect(readVercelLink(root)).toEqual({ link: { team: 'team_a', projects: ['prj_1'], teamCharges: false } });
  });

  it('no vercel section is no link and no gap', () => {
    infra({ project: 'atlas' });
    expect(readVercelLink(root)).toEqual({ link: null });
  });

  it('no infra.json is no link and no gap', () => {
    expect(readVercelLink(root)).toEqual({ link: null });
  });

  it('malformed section is an invalid_config gap', () => {
    infra({ vercel: { team: 'team_a', projects: 'prj_1' } });
    const r = readVercelLink(root);
    expect(r.link).toBeNull();
    expect(r.gap).toMatchObject({ kind: 'invalid_config', workspace: root });
    expect(r.gap?.message).toContain(join(root, 'infra.json'));
  });

  it('prefers the billing token, then VERCEL_TOKEN, then VERCEL_API_TOKEN', () => {
    writeFileSync(join(root, '.env.vercel'), 'VERCEL_TOKEN=b\nVERCEL_BILLING_TOKEN=a\n');
    expect(resolveVercelToken(root)).toBe('a');
    writeFileSync(join(root, '.env.vercel'), 'VERCEL_API_TOKEN=c\n');
    expect(resolveVercelToken(root)).toBe('c');
    writeFileSync(join(root, '.env.vercel'), '');
    expect(resolveVercelToken(root)).toBeNull();
  });

  it('reads the user-level file', () => {
    const dir = join(xdg, 'boundary');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.env.vercel'), 'VERCEL_BILLING_TOKEN=u\n');
    expect(resolveVercelToken(root)).toBe('u');
  });

  it('key fix names the variable and both files', () => {
    const fix = vercelKeyFix();
    expect(fix).toContain('VERCEL_BILLING_TOKEN');
    expect(fix).toContain(join(xdg, 'boundary', '.env.vercel'));
    expect(fix).toContain(".env.vercel");
  });

  it('November 2026 crosses the DST change', () => {
    expect(vercelMonthRange('2026-11')).toEqual({ from: '2026-11-01T07:00:00Z', to: '2026-12-01T08:00:00Z' });
    expect(vercelMonthOf('2026-12-01T07:30:00Z')).toBe('2026-11');
    expect(vercelMonthOf('2026-12-01T08:00:00Z')).toBe('2026-12');
  });

  it('December runs into the next year', () => {
    expect(vercelMonthRange('2026-12')).toEqual({ from: '2026-12-01T08:00:00Z', to: '2027-01-01T08:00:00Z' });
  });

  it('closed after 3 days', () => {
    expect(vercelMonthClosed('2026-11', new Date('2026-12-04T07:59:59Z'))).toBe(false);
    expect(vercelMonthClosed('2026-11', new Date('2026-12-04T08:00:00Z'))).toBe(true);
  });
});
