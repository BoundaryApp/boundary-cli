import { isCostAll } from './cost-argv';

/** Root options that take a value, so their value isn't mistaken for the command name. */
const ROOT_OPTIONS_WITH_VALUE = new Set(['--log-file', '--workspace-root']);

export function commandName(argv: string[]): string | undefined {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (ROOT_OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}

/**
 * True for commands that need no workspace database or log files: `cost --all`, `archives --all`,
 * `projects --all` and every `user-data` subcommand. Database init and file logging are skipped for them, because both
 * create `<workspace>/.boundary/`, which is the current directory when no workspace is found.
 */
export function skipsLocalState(argv: string[]): boolean {
  const name = commandName(argv);
  const all = argv.slice(2).includes('--all');
  return isCostAll(argv) || name === 'user-data' || ((name === 'archives' || name === 'projects') && all);
}
