// gitfacts.ts — Go: internal/polyforge/driver/gitfacts.go (polyforge#286 dev.29 D2a). The driver's read-only git
// reads of the task repos: the task repos are agent-controlled, so every read is the taskrepo module's hardened
// one (repo-local fsmonitor and hooks disabled, system config ignored, inherited GIT_* stripped, a hard timeout).
// The free function repoHeads is not ported (cut-list review §9.1 E-7: no production caller).

import { git, names } from '../../../../execution/src/taskrepo/index.ts';

/** Go: taskRepoNames — the task repos under reposDir (sorted). */
export async function taskRepoNames(reposDir: string): Promise<string[]> {
  return names(reposDir);
}

/** Go: repoGit — one hardened git read in dir. */
export async function repoGit(dir: string, ...args: string[]): Promise<string> {
  return git(dir, ...args);
}
