import { join } from 'node:path';
import { gitIn } from './isolation-helpers.ts';

// The route needs a real linked checkout matching the extension's on-disk record.
export async function createWorktree({ cwd, root, agentId }: { cwd: string; root: string; agentId: string }) {
  const suffix = agentId.slice(0, 8);
  const path = join(root, '.polyforge-worktrees', `repo-${suffix}`);
  const branch = `polyforge/agent-${suffix}`;
  const base = gitIn(cwd, 'rev-parse', 'HEAD');
  gitIn(cwd, 'worktree', 'add', '--quiet', '-b', branch, '--', path, base);
  return { repo: cwd, path, branch, base, cwd: path };
}
