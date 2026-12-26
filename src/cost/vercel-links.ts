import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { loadProjectEnv } from '../utils/env';
import { getUserConfigDir, getWorkspaceConfigPaths } from '../utils/paths';
import type { Gap } from './types';

export interface VercelLink {
  team: string;
  projects: string[];
  teamCharges: boolean;
}

const LinkSchema = z.object({
  team: z.string().min(1),
  projects: z.array(z.string().min(1)).default([]),
  teamCharges: z.boolean().default(false),
});

/**
 * The `vercel` section of the workspace's infra.json (or infrastructure-config.json).
 * No file or no section is no link. A section that doesn't parse is an `invalid_config` gap.
 */
export function readVercelLink(root: string): { link: VercelLink | null; gap?: Gap } {
  for (const file of getWorkspaceConfigPaths(root)) {
    if (!existsSync(file)) continue;
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(file, 'utf-8'));
    } catch (e) {
      return { link: null, gap: invalid(root, file, e instanceof Error ? e.message : String(e)) };
    }
    const section = (config as Record<string, unknown> | null)?.['vercel'];
    if (section === undefined) return { link: null };
    const parsed = LinkSchema.safeParse(section);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${['vercel', ...i.path].join('.')}: ${i.message}`).join('; ');
      return { link: null, gap: invalid(root, file, detail) };
    }
    return { link: parsed.data };
  }
  return { link: null };
}

function invalid(root: string, file: string, detail: string): Gap {
  return {
    kind: 'invalid_config',
    provider: 'vercel',
    workspace: root,
    message: `The vercel section of ${file} is invalid (${detail}); its Vercel charges are left out.`,
    fix: `Set vercel.team to a team id or slug, vercel.projects to a list of project ids or names, and vercel.teamCharges to true or false in ${file}.`,
  };
}

const TOKEN_VARS = ['VERCEL_BILLING_TOKEN', 'VERCEL_TOKEN', 'VERCEL_API_TOKEN'];

/** The first set token variable from the user-level and workspace `.env` and `.env.vercel` files. */
export function resolveVercelToken(root: string): string | null {
  const env = loadProjectEnv(root, undefined, 'vercel');
  for (const name of TOKEN_VARS) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return null;
}

export function vercelKeyFix(): string {
  return `Set VERCEL_BILLING_TOKEN (a Vercel token whose account can read the team's billing) in ${join(getUserConfigDir(), '.env.vercel')} or the workspace's .env.vercel.`;
}

const TZ = 'America/Los_Angeles';
const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** LA wall-clock fields of an instant. */
function laFields(t: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const x of parts.formatToParts(new Date(t))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p['year']!, m: p['month']!, d: p['day']!, h: p['hour']!, mi: p['minute']!, s: p['second']! };
}

/** The UTC instant of midnight LA on the 1st of month `m` (1-based, may be 13) of year `y`. */
function laMonthStart(y: number, m: number): number {
  const guess = Date.UTC(y, m - 1, 1);
  // The offset at the guess is within the hour of the right one; apply it twice to settle on a DST day.
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const f = laFields(t);
    const wall = Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s);
    t = guess - (wall - t);
  }
  return t;
}

const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function vercelMonthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: iso(laMonthStart(y, m)), to: iso(laMonthStart(y, m + 1)) };
}

export function vercelMonthOf(instant: string): string {
  const f = laFields(Date.parse(instant));
  return `${f.y}-${String(f.m).padStart(2, '0')}`;
}

const SETTLE_MS = 3 * 24 * 60 * 60 * 1000;

export function vercelMonthClosed(month: string, now: Date): boolean {
  return now.getTime() >= Date.parse(vercelMonthRange(month).to) + SETTLE_MS;
}
