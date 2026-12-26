import { Command } from 'commander';
import chalk from 'chalk';
import { getInfrastructureWorkspaceRoot, getUserConfigDir, readProjectName } from '../utils/paths';
import { resolveListedWorkspaces } from '../cost/workspaces';
import { collectArchiveStatus, type ArchiveGap, type ArchivesReport, type EnvironmentArchives } from '../utils/archive-status';
import { emitJson } from '../utils/json-output';
import { errorMessage } from '../utils/migration-log';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

function environmentLine(e: EnvironmentArchives): string {
  const state = e.state === 'archived' ? chalk.blue(e.state) : e.state === 'active' ? e.state : chalk.yellow(e.state);
  const total = e.archives.reduce((n, a) => n + a.bytes, 0);
  const whole = e.archives.filter((a) => a.wholeFilesystem).length;
  const parts = [
    `  ${e.environment} (${e.provider}): ${state}${e.currentArchiveId ? ` as ${e.currentArchiveId}` : ''}`,
    `${e.archives.length} ${e.archives.length === 1 ? 'archive' : 'archives'}${e.archives.length ? `, ${formatBytes(total)}` : ''}${whole ? `, ${whole} whole filesystem` : ''}`,
  ];
  if (e.snapshotIds.length) parts.push(chalk.yellow(`${e.snapshotIds.length} snapshot${e.snapshotIds.length === 1 ? '' : 's'} billed`));
  if (e.lastRun) parts.push(`last ${e.lastRun.kind} ${e.lastRun.status}${e.lastRun.updatedAt ? ` ${e.lastRun.updatedAt}` : ''}`);
  return parts.join('; ');
}

export function renderArchivesTable(report: ArchivesReport): string {
  const out: string[] = [];
  for (const w of report.workspaces) {
    out.push(chalk.bold(`${w.project}  ${chalk.dim(w.workspace)}`));
    if (w.environments.length === 0) out.push('  no archives or archive runs');
    for (const e of w.environments) {
      out.push(environmentLine(e));
      if (e.lastRun?.error) out.push(chalk.red(`    ${e.lastRun.error}`));
    }
    out.push('');
  }
  for (const g of report.gaps) {
    out.push(`${chalk.yellow(g.kind)}${g.workspace ? ` ${g.workspace}` : ''}: ${g.message}`);
    if (g.fix) out.push(`  Fix: ${g.fix}`);
  }
  return out.join('\n');
}

export function archivesCommand(program: Command): void {
  program
    .command('archives')
    .description('Report archived environments, their archives and their last archive or restore run')
    .option('--all', 'Every workspace in the user-level workspace list')
    .option('--json', 'Print the report as JSON on stdout')
    .action(async (options: { all?: boolean; json?: boolean }) => {
      try {
        let targets: Array<{ root: string; project: string }>;
        const listGaps: ArchiveGap[] = [];
        let listUnreadable = false;
        if (options.all) {
          const listed = resolveListedWorkspaces();
          targets = listed.workspaces;
          for (const p of listed.problems) {
            if (!p.workspace) listUnreadable = true;
            listGaps.push({ kind: 'workspace_missing', ...p });
          }
        } else {
          const root = getInfrastructureWorkspaceRoot();
          targets = [{ root, project: readProjectName(root) }];
        }
        const report = await collectArchiveStatus(targets);
        report.gaps.unshift(...listGaps);
        if (options.json) emitJson(report, { pretty: true });
        else console.log(renderArchivesTable(report));
        if (listUnreadable) {
          console.error(chalk.red(`The workspace list ${getUserConfigDir()}/workspaces.json couldn't be read.`));
          process.exit(1);
        }
      } catch (error) {
        console.error(chalk.red(errorMessage(error)));
        process.exit(1);
      }
    });
}
