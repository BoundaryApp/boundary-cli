/**
 * True for `boundary-cli cost ... --all`. That command reads other workspaces' databases and has no
 * use for the current directory's, so database init and file logging are skipped for it:
 * both would create `<cwd>/.boundary/`.
 */
export function isCostAll(argv: string[]): boolean {
  const args = argv.slice(2);
  const i = args.indexOf('cost');
  return i !== -1 && args.slice(i + 1).includes('--all');
}
