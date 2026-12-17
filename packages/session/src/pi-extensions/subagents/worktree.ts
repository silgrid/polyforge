import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { WORKSPACES_ENV } from '../common.ts';

/**
 * `Agent{isolation: "worktree"}` (PROTOCOL.md §10): the subagent works in a git worktree of the parent session's
 * repository on a branch of its own, so its edits never touch the parent's checkout.
 *
 * - Repository: the checkout that holds the parent's cwd (`git rev-parse --show-toplevel`); a linked worktree is a
 *   checkout too. It must lie inside a registered workspace (the host passes their paths in `PF_STATION_WORKSPACES`)
 *   and must not hold a workspace itself.
 * - Refusals, before anything is written: not a git checkout, no commit yet, a merge/rebase/cherry-pick/revert/bisect
 *   in progress, or tracked changes (staged or not): the worktree starts from HEAD and would not see them. Untracked
 *   files do not count (they stay in the parent and are not copied).
 * - Location: `<root>/.polyforge-worktrees/<repo name>-<id8>` — on the workstation volume, beside the workspaces
 *   (a dot folder: the host's folder list skips it), never inside a repository. Branch `polyforge/agent-<id8>` from
 *   the parent's HEAD commit; the full agent id when that name is taken.
 * - The child's cwd is the worktree's counterpart of the parent's cwd.
 * - When a run ends: a worktree without changes (no commit past its base, nothing modified or untracked) is removed
 *   with its branch; one with changes is kept and reported. The host removes a kept one on request (pi-worktree.ts).
 *
 * The host imports this module too (pi-worktree.ts); it uses only Node built-ins.
 */

export const WORKTREES_DIR = '.polyforge-worktrees';
export const BRANCH_PREFIX = 'polyforge/agent-';
const GIT_TIMEOUT_MS = 60_000;
/** A checkout of a large repository can take minutes. */
const CHECKOUT_TIMEOUT_MS = 5 * 60_000;
const STAT_LINES = 20;
const STAT_MAX_BYTES = 4096;

/** Why a worktree cannot be made (or removed); the message is for the model or the page. */
export class WorktreeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeRefused';
  }
}

/** Where an isolated agent works; kept in its `agent.json` and entries. */
export interface WorktreeInfo {
  /** The parent's checkout (its top level) the worktree was made from. */
  repo: string;
  path: string;
  branch: string;
  /** The commit it started from: the parent's HEAD then. */
  base: string;
  /** The child's cwd: the worktree's counterpart of the parent's cwd. */
  cwd: string;
}

export interface WorktreeChanges {
  /** Commits on the worktree's HEAD past its base. */
  commits: number;
  /** Tracked paths modified, staged or deleted and not committed. */
  dirty: number;
  /** Untracked paths (not ignored). */
  untracked: number;
  /** `git diff --shortstat <base>` of the working tree: committed and uncommitted changes to tracked files. */
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat <base>` (at most 20 files) and the first untracked names. */
  stat: string;
}

export type WorktreeState = 'active' | 'kept' | 'removed';

/** The worktree part of an agent's record: where, and how its last run left it. */
export interface WorktreeRecord extends WorktreeInfo {
  state: WorktreeState;
  changes?: WorktreeChanges;
  /** A cleanup that failed (the worktree stays). */
  error?: string;
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Git's environment: no prompts, English messages, no repository forced from outside. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_CEILING_DIRECTORIES']) delete env[name];
  return env;
}

class GitFailed extends Error {
  constructor(stderr: string, message: string) {
    super(stderr.trim() || message);
    this.name = 'GitFailed';
  }
}

/** Runs `git -C <cwd> <args>`; rejects with git's own message. */
export function git(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-C', cwd, ...args],
      { env: gitEnv(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new GitFailed(String(stderr ?? ''), (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git is not installed' : error.message));
        else resolve(String(stdout));
      });
  });
}

async function gitOk(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

const firstLine = (text: string) => text.trim().split('\n').slice(0, 3).join(' ').slice(0, 300);

/** The registered workspaces the host handed Pi (`PF_STATION_WORKSPACES`), resolved and existing. */
export function registeredWorkspaces(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[WORKSPACES_ENV];
  let parsed: unknown;
  try { parsed = raw === undefined ? undefined : JSON.parse(raw); } catch { parsed = undefined; }
  if (!Array.isArray(parsed) || !parsed.every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new WorktreeRefused('Agent isolation: the registered workspaces are unavailable here; run the agent without isolation.');
  }
  const roots: string[] = [];
  for (const path of parsed) {
    try {
      const real = realpathSync(path);
      if (statSync(real).isDirectory()) roots.push(real);
    } catch { /* a registered workspace that is gone is skipped */ }
  }
  if (!roots.length) throw new WorktreeRefused('Agent isolation: no registered workspace exists here; run the agent without isolation.');
  return roots;
}

/** A short, path-safe form of the repository's folder name. */
function repoLabel(toplevel: string): string {
  const name = basename(toplevel).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|-+$/g, '').slice(0, 48);
  return name || 'repo';
}

const OPERATIONS: [string, string][] = [
  ['MERGE_HEAD', 'a merge'], ['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase or am'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'], ['BISECT_LOG', 'a bisect'],
];

/**
 * Makes the worktree for agent `agentId` from the checkout holding `cwd`. Throws WorktreeRefused (nothing written)
 * when the checkout cannot be isolated.
 */
export async function createWorktree(input: { cwd: string; agentId: string; root?: string; workspaces?: readonly string[] }): Promise<WorktreeInfo> {
  const workspaces = (input.workspaces ?? (input.root ? [input.root] : [])).flatMap(path => {
    try {
      const real = realpathSync(path);
      return statSync(real).isDirectory() ? [real] : [];
    } catch { return []; }
  });
  if (!workspaces.length) throw new WorktreeRefused('Agent isolation: no registered workspace exists here; run the agent without isolation.');
  let cwd: string;
  try {
    cwd = realpathSync(input.cwd);
  } catch {
    throw new WorktreeRefused(`Agent isolation: the session's directory ${input.cwd} does not exist.`);
  }
  let toplevel: string;
  let gitDir: string;
  try {
    if ((await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() !== 'true') throw new Error('not a work tree');
    const lines = (await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir'])).trim().split('\n');
    toplevel = realpathSync(lines[0]);
    gitDir = lines[1];
  } catch (error) {
    const detail = error instanceof GitFailed && /dubious ownership/.test(error.message) ? ` (${firstLine(error.message)})` : '';
    throw new WorktreeRefused(`Agent isolation: the session's directory ${input.cwd} is not inside a git checkout${detail}; isolation needs a git repository. Run the agent without isolation.`);
  }
  const workspace = workspaces.filter(path => contains(path, toplevel)).sort((a, b) => b.length - a.length)[0];
  if (!workspace) {
    throw new WorktreeRefused(workspaces.some(path => toplevel === path || contains(toplevel, path))
      ? `Agent isolation: the git repository ${toplevel} holds the whole registered workspace; isolation needs a repository inside a workspace.`
      : `Agent isolation: the git repository ${toplevel} is outside the registered workspace${workspaces.length === 1 ? ` ${workspaces[0]}` : 's'}.`);
  }
  let base: string;
  try {
    base = (await git(toplevel, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim();
  } catch {
    throw new WorktreeRefused(`Agent isolation: the repository ${toplevel} has no commit yet; commit first or run the agent without isolation.`);
  }
  for (const [name, what] of OPERATIONS) {
    if (existsSync(join(gitDir, name))) {
      throw new WorktreeRefused(`Agent isolation: ${what} is in progress in ${toplevel}; finish or abort it first, or run the agent without isolation.`);
    }
  }
  const status = await git(toplevel, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=dirty']);
  const changed: string[] = [];
  const fields = status.split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    if (!fields[index]) continue;
    changed.push(fields[index].slice(3));
    // A rename or copy carries its source as the next field.
    if (/^[RC]/.test(fields[index])) index += 1;
  }
  if (changed.length) {
    const shown = changed.slice(0, 5).join(', ');
    throw new WorktreeRefused(`Agent isolation: ${toplevel} has uncommitted changes to tracked files (${shown}${changed.length > 5 ? `, … ${changed.length} in all` : ''}). The worktree starts from the last commit and would not see them: commit or stash them first, or run the agent without isolation.`);
  }

  const id8 = input.agentId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
  let branch = `${BRANCH_PREFIX}${id8}`;
  if (await gitOk(toplevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) branch = `${BRANCH_PREFIX}${input.agentId}`;
  if (await gitOk(toplevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) {
    throw new WorktreeRefused(`Agent isolation: the branch ${branch} already exists in ${toplevel}.`);
  }
  const dir = join(workspace, WORKTREES_DIR);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    if (realpathSync(dir) !== dir) throw new Error('moved');
  } catch {
    throw new WorktreeRefused(`Agent isolation: cannot use ${dir} for worktrees (missing, not writable, or a link).`);
  }
  let path = join(dir, `${repoLabel(toplevel)}-${id8}`);
  if (existsSync(path)) path = join(dir, `${repoLabel(toplevel)}-${input.agentId}`);
  if (existsSync(path)) throw new WorktreeRefused(`Agent isolation: ${path} already exists.`);
  try {
    await git(toplevel, ['worktree', 'add', '--quiet', '-b', branch, '--', path, base], CHECKOUT_TIMEOUT_MS);
  } catch (error) {
    throw new WorktreeRefused(`Agent isolation: git could not create the worktree: ${firstLine(error instanceof Error ? error.message : String(error))}`);
  }
  const info: WorktreeInfo = { repo: toplevel, path, branch, base, cwd: join(path, relative(toplevel, cwd)) };
  let cwdOk = false;
  try { cwdOk = statSync(info.cwd).isDirectory(); } catch { cwdOk = false; }
  if (!cwdOk) {
    await discardWorktree(info);
    throw new WorktreeRefused(`Agent isolation: the session's directory ${relative(toplevel, cwd)} is not in the last commit of ${toplevel}, so the worktree has no such directory; commit it first or run the agent without isolation.`);
  }
  return info;
}

/** Removes a worktree this module just made (and its branch), for a run that never started. Never throws. */
export async function discardWorktree(info: WorktreeInfo): Promise<void> {
  await git(info.repo, ['worktree', 'remove', '--force', '--', info.path]).catch(() => undefined);
  if ((await git(info.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${info.branch}`]).catch(() => '')).trim() === info.base) {
    await git(info.repo, ['branch', '-D', info.branch]).catch(() => undefined);
  }
}

function count(text: string, pattern: RegExp): number {
  const match = pattern.exec(text);
  return match ? Number(match[1]) : 0;
}

/** What the worktree holds that its base does not: commits, uncommitted and untracked paths, and a diff stat. */
export async function worktreeChanges(info: WorktreeInfo): Promise<WorktreeChanges> {
  const path = info.path;
  const commits = Number((await git(path, ['rev-list', '--count', `${info.base}..HEAD`])).trim()) || 0;
  const entries = (await git(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
  let dirty = 0;
  const untrackedNames: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.startsWith('??')) untrackedNames.push(entry.slice(3));
    else if (!entry.startsWith('!!')) dirty += 1;
    // A rename or copy carries its source as the next field.
    if (/^[RC]/.test(entry)) index += 1;
  }
  const short = await git(path, ['diff', '--shortstat', info.base]);
  const stat = (await git(path, ['diff', `--stat=100`, `--stat-count=${STAT_LINES}`, info.base])).trimEnd();
  const untrackedLine = untrackedNames.length
    ? `untracked: ${untrackedNames.slice(0, 10).join(', ')}${untrackedNames.length > 10 ? `, … (${untrackedNames.length})` : ''}`
    : '';
  let text = [stat, untrackedLine].filter(Boolean).join('\n');
  if (Buffer.byteLength(text) > STAT_MAX_BYTES) text = `${Buffer.from(text).subarray(0, STAT_MAX_BYTES).toString('utf8').replace(/\uFFFD*$/, '')}\n…`;
  return {
    commits, dirty, untracked: untrackedNames.length,
    files: count(short, /(\d+) files? changed/), insertions: count(short, /(\d+) insertions?\(\+\)/), deletions: count(short, /(\d+) deletions?\(-\)/),
    stat: text,
  };
}

export const hasChanges = (changes: WorktreeChanges) => changes.commits > 0 || changes.dirty > 0 || changes.untracked > 0;

/** One line: what changed. */
export function changesSummary(changes: WorktreeChanges): string {
  const parts: string[] = [];
  if (changes.files) {
    parts.push(`${changes.files} file${changes.files === 1 ? '' : 's'} changed, ${changes.insertions} insertion${changes.insertions === 1 ? '' : 's'}(+), ${changes.deletions} deletion${changes.deletions === 1 ? '' : 's'}(-)`);
  }
  if (changes.untracked) parts.push(`${changes.untracked} untracked file${changes.untracked === 1 ? '' : 's'}`);
  if (changes.commits) parts.push(`${changes.commits} commit${changes.commits === 1 ? '' : 's'} on the branch`);
  return parts.join('; ') || 'no changes';
}

/**
 * The end of a run: a worktree without changes is removed with its branch (`removed`); one with changes is `kept`.
 * A failed check or removal keeps it and says why. Never throws.
 */
export async function finishWorktree(info: WorktreeInfo): Promise<Pick<WorktreeRecord, 'state' | 'changes' | 'error'>> {
  if (!existsSync(info.path)) return { state: 'removed' };
  let changes: WorktreeChanges;
  try {
    changes = await worktreeChanges(info);
  } catch (error) {
    return { state: 'kept', error: `its changes could not be read: ${firstLine(error instanceof Error ? error.message : String(error))}` };
  }
  if (hasChanges(changes)) return { state: 'kept', changes };
  try {
    await git(info.repo, ['worktree', 'remove', '--', info.path]);
  } catch (error) {
    return { state: 'kept', changes, error: `removing it failed: ${firstLine(error instanceof Error ? error.message : String(error))}` };
  }
  // The branch never moved past its base: nothing is lost with it.
  if ((await git(info.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${info.branch}`]).catch(() => '')).trim() === info.base) {
    await git(info.repo, ['branch', '-D', info.branch]).catch(() => undefined);
  }
  return { state: 'removed', changes };
}

/** The text the model reads about an agent's worktree. */
export function worktreeText(record: WorktreeRecord): string {
  const where = `${record.path} (branch ${record.branch}, from ${record.base.slice(0, 12)})`;
  if (record.state === 'active') return `Isolated in a git worktree: ${where}.`;
  if (record.state === 'removed') return `Its git worktree had no changes and was removed with its branch ${record.branch}.`;
  const lines = [`Its git worktree was kept: ${where}.`];
  if (record.changes) lines.push(`Changes: ${changesSummary(record.changes)}.`);
  if (record.error) lines.push(`Note: ${record.error}.`);
  if (record.changes?.stat) lines.push(record.changes.stat);
  lines.push(`Review or merge branch ${record.branch} from ${record.repo}; Polyforge's page can remove the worktree. A resume continues in it.`);
  return lines.join('\n');
}

/** The note that starts an isolated child's first prompt. */
export function isolationNote(info: WorktreeInfo, parentCwd: string): string {
  return [
    `You work in an isolated git worktree of ${info.repo}: ${info.path}, on branch ${info.branch} (created from ${info.base.slice(0, 12)}).`,
    `Your current directory ${info.cwd} is the worktree's copy of ${parentCwd}. Paths under ${info.repo} in the task mean the same files under ${info.path}: make every change inside the worktree and never edit ${info.repo} itself.`,
    'You may commit on your branch; uncommitted changes are kept too.',
  ].join('\n');
}

/** A worktree record read back from disk (agent.json), or undefined when it is malformed. */
export function readWorktreeRecord(value: unknown): WorktreeRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  const text = (key: string) => typeof item[key] === 'string' && (item[key] as string).length > 0 && (item[key] as string).length <= 4096;
  if (!['repo', 'path', 'branch', 'base', 'cwd'].every(text) || !['active', 'kept', 'removed'].includes(item.state as string)) return undefined;
  return item as unknown as WorktreeRecord;
}

/**
 * Whether `record` names a worktree this module made under `root`: its path one folder in `<root>/.polyforge-worktrees`,
 * its branch `polyforge/agent-…`, its repository inside the root. The host checks this before it touches anything.
 */
export function plausibleWorktree(record: WorktreeInfo, root: string): boolean {
  const dir = join(root, WORKTREES_DIR);
  return relative(dir, record.path).split(sep).length === 1 && contains(dir, record.path) &&
    /^polyforge\/agent-[A-Za-z0-9-]{1,64}$/.test(record.branch) && /^[0-9a-f]{40,64}$/.test(record.base) &&
    contains(root, record.repo) && !contains(dir, record.repo) && (record.cwd === record.path || contains(record.path, record.cwd));
}

/** Whether git still lists `path` among the worktrees of `repo`. */
export async function registeredWorktree(repo: string, path: string): Promise<boolean> {
  let listing: string;
  try {
    listing = await git(repo, ['worktree', 'list', '--porcelain']);
  } catch {
    return false;
  }
  return listing.split('\n').some(line => line === `worktree ${path}`);
}

/**
 * Removes a kept worktree on the owner's request (its uncommitted changes go with it) and deletes its branch when it
 * holds no commit past its base; a branch with commits is kept. Throws WorktreeRefused when git refuses.
 */
export async function removeWorktree(info: WorktreeInfo): Promise<{ branchDeleted: boolean; branchCommits: number }> {
  if (existsSync(info.path)) {
    if (!await registeredWorktree(info.repo, info.path)) {
      throw new WorktreeRefused(`${info.path} is not a worktree of ${info.repo}.`);
    }
    try {
      await git(info.repo, ['worktree', 'remove', '--force', '--', info.path]);
    } catch (error) {
      throw new WorktreeRefused(`git could not remove the worktree: ${firstLine(error instanceof Error ? error.message : String(error))}`);
    }
  }
  const tip = (await git(info.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${info.branch}`]).catch(() => '')).trim();
  if (!tip) return { branchDeleted: false, branchCommits: 0 };
  const branchCommits = Number((await git(info.repo, ['rev-list', '--count', `${info.base}..${tip}`]).catch(() => '1')).trim()) || 0;
  if (branchCommits > 0) return { branchDeleted: false, branchCommits };
  await git(info.repo, ['branch', '-D', info.branch]).catch(() => undefined);
  return { branchDeleted: true, branchCommits: 0 };
}
