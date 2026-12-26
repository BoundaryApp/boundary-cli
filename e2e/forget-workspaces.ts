/**
 * Removes a smoke run's workspaces from the user's workspace list (~/.config/boundary/workspaces.json),
 * which every boundary command run in them adds to. Usage: npx tsx e2e/forget-workspaces.ts <run dir>
 */
import { forgetWorkspaces } from '../src/cost/workspaces';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: npx tsx e2e/forget-workspaces.ts <run dir>');
  process.exit(2);
}
const removed = forgetWorkspaces(dir);
console.log(`    Removed ${removed} workspace ${removed === 1 ? 'entry' : 'entries'} from the workspace list.`);
