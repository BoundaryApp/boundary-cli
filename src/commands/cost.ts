import { Command } from 'commander';
import chalk from 'chalk';
import { logger, routeLogsToStderr } from '../utils/logger';
import { backfillCurrent, reportExitCode, runCost, assertMonth } from '../cost/run';
import type { CostReport } from '../cost/report';
import type { Amount, AmountSet, Gap } from '../cost/types';

const SYMBOL: Record<string, string> = { EUR: '€', USD: '$' };
const MARK: Record<string, string> = { billed: '', estimated: '~', backfilled: '≈' };

function money(a: Amount): string {
  return `${MARK[a.source]}${SYMBOL[a.currency] ?? a.currency + ' '}${a.amount.toFixed(2)}`;
}

function amounts(set: AmountSet): string {
  if (set.amounts.length === 0) return set.partial ? 'none (partial)' : '-';
  return set.amounts.map(money).join(' + ') + (set.partial ? ' (partial)' : '');
}

function scopeOf(g: Gap): string {
  const parts = [g.provider, g.project, g.environment].filter(Boolean);
  return parts.length ? ` ${parts.join('/')}` : '';
}

/** Vercel's billing days start at midnight in Los Angeles, so its period dates are shown there. */
const laDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });

/** Projects, then environments and resources, then accounts, then gaps with their fixes. */
export function renderCostTable(report: CostReport, opts: { detail?: boolean } = {}): string {
  const out: string[] = [];
  const { month, complete } = report.period;
  out.push(chalk.bold(`Cost for ${month}${complete ? '' : ' (month to date)'}`));
  out.push('');

  for (const p of report.projects) {
    out.push(chalk.bold(`${p.project}  ${chalk.dim(p.workspace)}`));
    if (p.environments.length === 0 && p.vercel.length === 0) out.push('  no ledger entries');
    for (const e of p.environments) {
      out.push(`  ${e.environment} (${e.provider}${e.account ? `, ${e.account}` : ''})`);
      out.push(`    month ${amounts(e.month)}   lifetime ${amounts(e.lifetime)}`);
      for (const r of e.resources) {
        const gone = r.destroyedAt ? ' [destroyed]' : '';
        out.push(`    ${r.type} ${r.name ?? r.remoteId}${r.region ? ` ${r.region}` : ''}${gone}: month ${amounts(r.month)}   lifetime ${amounts(r.lifetime)}`);
      }
    }
    for (const v of p.vercel) {
      const period = v.period ? `, period ${laDay(v.period.start)} – ${laDay(v.period.end)}` : '';
      out.push(`  vercel ${v.name} (${v.team}${period}): month ${amounts(v.month)}   lifetime ${amounts(v.lifetime)}`);
      if (!opts.detail) continue;
      for (const s of v.services) {
        const usage = amounts(s.usageValue) === amounts(s.month) ? '' : ` (usage ${amounts(s.usageValue)})`;
        out.push(`      ${s.service} ${amounts(s.month)}${usage}`);
      }
    }
    if (p.environments.length + p.vercel.length > 1) out.push(`  total for the project: month ${amounts(p.month)}   lifetime ${amounts(p.lifetime)}`);
    out.push('');
  }

  if (report.accounts.length > 0) {
    out.push(chalk.bold('Accounts'));
    for (const a of report.accounts) {
      const label = a.provider === 'vercel' ? 'not attributed to a linked project' : 'not matched to a resource';
      const extra = a.unattributed ? `   ${label} ${amounts(a.unattributed)}` : '';
      out.push(`  ${a.account}: month ${amounts(a.month)}${extra}`);
    }
    out.push('');
  }

  const unmatched = report.gaps.filter((g) => g.kind === 'unmatched_invoice_line');
  const listed = report.gaps.filter((g) => g.kind !== 'unmatched_invoice_line');
  if (listed.length > 0 || unmatched.length > 0) {
    out.push(chalk.bold('Gaps'));
    for (const g of listed) {
      out.push(`  ${chalk.yellow(g.kind)}${scopeOf(g)}: ${g.message}`);
      if (g.fix) out.push(`    Fix: ${g.fix}`);
    }
    if (unmatched.length > 0) out.push(`  ${unmatched.length} invoice ${unmatched.length === 1 ? 'line' : 'lines'} not matched to a resource`);
    out.push('');
  }

  out.push('~ estimated from list prices   ≈ backfilled from records that predate the ledger');
  return out.join('\n');
}

/**
 * True for `boundary-cli cost ... --json`. Routes logs to stderr when it is, so index.ts can call
 * this before DB init and the preAction hook log at info level, which run before the action.
 */
export function quietForCostJson(argv: string[]): boolean {
  const args = argv.slice(2);
  const i = args.indexOf('cost');
  const yes = i !== -1 && args.slice(i + 1).includes('--json');
  if (yes) routeLogsToStderr();
  return yes;
}

export function costCommand(program: Command): void {
  const cost = program
    .command('cost')
    .description('Report what deployed resources cost, from the resource ledger and provider billing')
    .option('--env <env>', 'Only this environment')
    .option('--month <YYYY-MM>', 'Month to report (default: the current month)')
    .option('--json', 'Print the report as JSON on stdout')
    .option('--refresh', 'Refetch prices and billing data instead of using the cache')
    .option('--all', 'Every workspace in the user-level workspace list')
    .option('--detail', 'Show the service breakdown under each Vercel project')
    .action(async (options: { env?: string; month?: string; json?: boolean; refresh?: boolean; all?: boolean; detail?: boolean }) => {
      if (options.json) routeLogsToStderr();
      try {
        if (options.month !== undefined) assertMonth(options.month);
        const report = await runCost({
          all: !!options.all,
          refresh: !!options.refresh,
          ...(options.env ? { env: options.env } : {}),
          ...(options.month ? { month: options.month } : {}),
        });
        console.log(options.json ? JSON.stringify(report, null, 2) : renderCostTable(report, { detail: !!options.detail }));
        const code = reportExitCode(report);
        if (code !== 0) {
          console.error(chalk.red('No cost amounts could be produced; see the gaps for what to fix.'));
          process.exit(code);
        }
      } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        logger.error('cost failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    });

  cost
    .command('backfill')
    .description("Seed this workspace's resource ledger from Terraform state, past deployments, snapshots and IPs")
    .action(async () => {
      try {
        const r = await backfillCurrent();
        console.log(`Backfilled ${r.inserted} ledger ${r.inserted === 1 ? 'row' : 'rows'}.`);
        for (const g of r.gaps) console.error(chalk.yellow(`${g.kind}: ${g.message}`));
      } catch (error) {
        console.error(chalk.red(`Backfill failed: ${error instanceof Error ? error.message : String(error)}`));
        process.exit(1);
      }
    });
}
