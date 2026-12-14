import { command, type CmdResult } from '../taskrepo/index.ts';
import { existsSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { PATTERNS } from '@polyforge/kernel';
import type { Run, Tool } from '../guard/index.ts';
import { declarations, matches } from './scope.ts';
import { frozenLane, type Repo } from './snapshot.ts';
import type { ToolInputs, ToolOptions, ToolPrincipal, ProjectSettings } from './index.ts';
import { evidence, handoffs } from './records.ts';

/** The options of one hardened git run: its deadline (timeoutMs, or a signal the caller owns), its environment, extra arguments between the hardening flags and the caller's, its refusal wording, and whether its stdout is trimmed. */
export interface GitRun {
  timeoutMs?: number;
  signal?: AbortSignal | null;
  env?: string[] | null;
  flags?: readonly string[];
  error?: (r: CmdResult, args: readonly string[]) => Error;
  trim?: boolean;
}

/** One hardened git command in dir, run to its end: its stdout, or a rejection as error words the failure; without error the raw result, for a caller that judges the failure itself. */
export async function runGit(dir: string, options: GitRun & { error: (r: CmdResult, args: readonly string[]) => Error }, ...args: string[]): Promise<string>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<CmdResult>;
export async function runGit(dir: string, options: GitRun, ...args: string[]): Promise<string | CmdResult> {
  const cmd = command(options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : options.signal ?? null, options.env ?? null, dir, ...(options.flags ?? []), ...args);
  const r = await cmd.run();
  if (r.err !== null && options.error !== undefined) throw options.error(r, args);
  return options.error === undefined ? r : options.trim ? r.stdout.trim() : r.stdout;
}

/** The refusal the tools word alike: git's own stderr, else the failure's message. */
export const gitStderr = (r: CmdResult): Error => new Error(r.stderr || r.err!.message);

export type ForgeInput = { wi: string; repo: Repo; head: string; base: string };
export type ToolForge = {
  inspect(input: ForgeInput): Promise<{ published?: string; merged?: string; head?: string; closed?: boolean }>;
  /** Push without force and create or update the pull request for this head. */
  publish(input: ForgeInput): Promise<string>;
  /** The forge must compare both revisions at merge time. */
  merge(input: ForgeInput): Promise<string | null>;
  record(input: ForgeInput, commit: string): Promise<void>;
  clean(input: ForgeInput): Promise<void>;
};
export async function git(repo: Repo, ...args: string[]) {
  return runGit(repo.dir, { error: gitStderr }, ...args);
}
async function ref(repo: Repo, rev = 'HEAD') { return (await git(repo, 'rev-parse', '--verify', rev)).trim(); }
async function ancestor(repo: Repo, a: string, b: string) {
  try { await git(repo, 'merge-base', '--is-ancestor', a, b); return true; }
  catch { return false; }
}
async function file(repo: Repo, revision: string, path: string) {
  try { return await git(repo, 'show', `${revision}:${path}`); } catch { return ''; }
}
async function fetchBase(repo: Repo, signal?: AbortSignal) {
  await runGit(repo.dir, { signal, error: gitStderr }, 'fetch', '--no-tags', 'origin', `refs/heads/${repo.target}`);
  return ref(repo, 'FETCH_HEAD');
}
type Conflict = { head: string; base: string; files: string[]; regen: string[] };
type Outcome = {
  name: string; head: string; base: string; status: 'ff' | 'merged' | 'conflict' | 'published' | 'waiting' | 'base-moved' | 'unchanged';
  files?: string[]; regen?: string[]; pr?: string; commit?: string;
};
function lines(body: string) {
  const counts = new Map<string, number>();
  for (const line of body.split('\n')) if (line.trim()) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}
async function resolved(repo: Repo, state: Conflict, path: string) {
  const body = existsSync(join(repo.dir, path)) ? readFileSync(join(repo.dir, path), 'utf8') : '';
  if (/^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/m.test(body)) throw new Error(`Conflict marker in ${path}`);
  const ours = lines(await file(repo, state.head, path));
  const theirs = lines(await file(repo, state.base, path));
  const result = lines(body);
  for (const [line, n] of ours) if ((result.get(line) ?? 0) < Math.min(n, theirs.get(line) ?? 0)) {
    throw new Error(`Resolution dropped a common line in ${path}`);
  }
}
async function conflicts(repo: Repo, head: string, base: string, rules?: string) {
  const common = (await git(repo, 'merge-base', head, base)).trim();
  const conf = declarations(rules ? await file(repo, base, rules) : '');
  const regen = new Set<string>();
  const files: string[] = [];
  for (const path of (await git(repo, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean)) {
    if (conf.all('append_only').includes(path)) {
      const [old, left, right] = await Promise.all([common, head, base].map(rev => file(repo, rev, path)));
      if (left.startsWith(old) && right.startsWith(old)) {
        writeFileSync(join(repo.dir, path), right + left.slice(old.length));
        await git(repo, 'add', '--', path);
        continue;
      }
    }
    for (const rule of conf.all('regen')) {
      const sep = rule.indexOf('|');
      if (sep > 0 && matches(rule.slice(0, sep), path)) regen.add(rule.slice(sep + 1));
    }
    files.push(path);
  }
  return { head, base, files, regen: [...regen] };
}
async function sync(repo: Repo, cont: boolean, rules?: string, signal?: AbortSignal): Promise<Outcome> {
  const { name, dir } = repo;
  const stateFile = join(dir, '.git/pf-sync.json');
  const merging = () => existsSync(join(dir, '.git/MERGE_HEAD'));
  const head = await ref(repo);
  if (!merging() && !existsSync(stateFile)) {
    if (await git(repo, 'status', '--porcelain')) throw new Error(`Dirty repository: ${name}`);
    const base = await fetchBase(repo, signal);
    if (await ancestor(repo, base, head)) return { name, head, base, status: 'ff' };
    if (await ancestor(repo, head, base)) {
      await git(repo, 'merge', '--ff-only', base);
      return { name, head: await ref(repo), base, status: 'ff' };
    }
    try { await git(repo, 'merge', '--no-edit', '--no-ff', base); }
    catch (error) { if (!merging()) throw error; }
    if (!merging()) return { name, head: await ref(repo), base, status: 'merged' };
  }
  if (!existsSync(stateFile)) {
    const state = await conflicts(repo, head, await ref(repo, 'MERGE_HEAD'), rules);
    writeFileSync(stateFile + '.tmp', JSON.stringify(state), { flush: true });
    renameSync(stateFile + '.tmp', stateFile);
  }
  const state: Conflict = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (state.files.length && !cont) return { name, ...state, status: 'conflict' };
  for (const path of state.files) await resolved(repo, state, path);
  if (await git(repo, 'ls-files', '-u') || await git(repo, 'diff', '--name-only')) throw new Error('Stage all conflict resolutions');
  if (merging()) await git(repo, 'commit', '--no-edit');
  const result = await ref(repo);
  if (!await ancestor(repo, state.base, result) || !await ancestor(repo, state.head, result)) throw new Error('Both parents required');
  rmSync(stateFile);
  return { name, head: result, base: state.base, status: 'merged' };
}

async function scan(repo: Repo, base: string, head: string) {
  const patch = await git(repo, 'log', '--no-ext-diff', '-p', '--format=%B', `${base}..${head}`);
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(patch)) throw new Error(`Refusing to publish: ${name} pattern`);
  }
}
function synced(run: Run, options: ToolOptions, repo: Repo) {
  for (const { change } of options.guard.ledger(run.wi).reverse()) {
    if (change.kind !== 'tool.done' || change.tool !== 'sync' || !change.result) continue;
    const result = change.result as { repos: Outcome[] };
    return result.repos.find(r => r.name === repo.name);
  }
}
function verified(dir: string, name: string) {
  const latest = evidence(dir).at(-1) ?? handoffs(dir).at(-1);
  return latest?.heads[name]?.head;
}
async function land(options: ToolOptions, run: Run, repo: Repo, human: boolean, expected?: string, signal?: AbortSignal): Promise<Outcome> {
  const { forge, guard } = options;
  if (!forge) throw new Error('Forge unavailable');
  const { wi } = run;
  const { name } = repo;
  const head = await ref(repo);
  const previous = synced(run, options, repo);
  const base = previous?.base ?? repo.base;
  if (head === base) return { name, base, head, status: 'unchanged' };
  const input = { wi, repo, base, head };
  if (run.tool === 'publish') {
    if (await git(repo, 'status', '--porcelain')) throw new Error('Dirty repository');
    const { published } = await forge.inspect(input);
    if (published && !await ancestor(repo, published, head)) throw new Error('Not a fast-forward');
    await scan(repo, base, head);
    const pr = await forge.publish(input);
    return { name, head, base, pr, status: 'published' };
  }
  if (head !== (expected ?? verified(join(options.root, wi), name))) throw new Error(`Verified head required for ${name}`);
  const current = await forge.inspect(input);
  let commit = current.merged;
  if (current.head && current.head !== head) throw new Error('Pull request head changed');
  if (!commit) {
    if (current.closed) throw new Error('Pull request closed');
    if (human) return { name, head, base, status: 'waiting' };
    if (!previous || previous.status === 'conflict') throw new Error('Sync required');
    await guard.landing.check(wi);
    if (await fetchBase(repo, signal) !== base) return { name, head, base, status: 'base-moved' };
    commit = await forge.merge(input) ?? undefined;
    if (!commit) return { name, head, base, status: 'base-moved' };
  }
  if (human) {
    const target = await fetchBase(repo, signal);
    const side = await ref(repo, `${commit}^2`).catch(() => '');
    if (side !== head || !await ancestor(repo, commit, target)) throw new Error('Merged contents differ: expected verified head as second parent on target');
  }
  await forge.record(input, commit);
  await forge.clean(input);
  return { name, head, base, commit, status: 'merged' };
}
export function gitTool(options: ToolOptions, tool: Tool) {
  return async (input: ToolInputs['/run/sync'] & ToolInputs['/run/merge'], _: ToolPrincipal, signal?: AbortSignal) => {
    const { wi } = input;
    const { guard } = options;
    const start = guard.get(wi);
    const specs = start.lane.header.steps.filter(s => s.run === `tool:${tool}`);
    const step = (specs.find(s => s.id === start.step) ?? specs[0])?.id;
    if (!step) throw new Error(`Missing tool:${tool} step`);
    const run = await guard.apply(wi, { kind: 'tool.started', tool, step }, start);
    const repos: Outcome[] = [];
    try {
      const sources = frozenLane(run.lane).repos;
      if (tool === 'sync') await guard.landing.enter(wi, sources.map(r => r.name), signal);
      for (const repo of sources) {
        signal?.throwIfAborted();
        if ((await git(repo, 'branch', '--show-current')).trim() !== repo.branch) throw new Error(`Wrong branch: ${repo.name}`);
        const human = (run.settings as ProjectSettings).step?.[step]?.by === 'human';
        const result = tool === 'sync' ? await sync(repo, !!input.continue, options.mergeRules, signal) : await land(options, run, repo, human, input.heads?.[repo.name], signal);
        repos.push(result);
        if (result.status === 'base-moved') break;
      }
    } catch (error) {
      await guard.apply(wi, { kind: 'tool.done', tool, cause: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    const status = ['conflict', 'base-moved', 'waiting', 'merged', 'ff', 'published'].find(s => repos.some(r => r.status === s)) ?? 'unchanged';
    const result = { status, repos };
    await guard.apply(wi, { kind: 'tool.done', tool, result });
    return result;
  };
}
