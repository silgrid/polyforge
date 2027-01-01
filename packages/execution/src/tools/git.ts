import { gitStderr, runGit } from '../taskrepo/index.ts';
import { existsSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { TICKET_ACTIONS } from '@polyforge/contract';
import { errorText, PATTERNS } from '@polyforge/kernel';
import type { Run } from '../guard/index.ts';
import { declarations, matches } from './scope.ts';
import { frozenLane, headOf, type Repo } from './snapshot.ts';
import type { ToolInputs, ToolOptions, ProjectSettings } from './index.ts';
import { evidence, handoffs, passed, type Action } from '@polyforge/workflow/host';
import { checkMerge, scriptSteps } from './done.ts';
import { hardenedRemote } from './remote.ts';

export const MERGE_WAIT_MS = 90_000;
export type ForgeCheck = { name: string; state: string };
export type MergeResult = { commit: string | null; checks?: ForgeCheck[] };
export type ForgeInput = { wi: string; repo: Repo; head: string; base: string; title: string; deadline?: number; recheck?: () => Promise<void> };
export type ToolForge = {
  inspect(input: ForgeInput): Promise<{ published?: string; merged?: string; head?: string; closed?: boolean }>;
  publish(input: ForgeInput): Promise<string>;
  merge(input: ForgeInput, signal?: AbortSignal): Promise<MergeResult>;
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
  const target = `refs/heads/${repo.target}`;
  await hardenedRemote(repo, signal, 'ls-remote', 'origin', target);
  await hardenedRemote(repo, signal, 'fetch', '--no-tags', 'origin', target);
  return ref(repo, 'FETCH_HEAD');
}
type Conflict = { head: string; base: string; files: string[]; regen: string[] };
type Outcome = {
  name: string; head: string; base: string; status: 'ff' | 'merged' | 'conflict' | 'published' | 'waiting' | 'base-moved' | 'unchanged';
  files?: string[]; regen?: string[]; pr?: string; commit?: string; checks?: ForgeCheck[]; cleanup?: string;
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

// Without this, every image pinned by digest would read as a hex64 secret.
const digestRe = /sha256:[0-9a-fA-F]{64}(?![0-9A-Za-z_])/g;

function secretShape(text: string): string {
  const t = text.replace(digestRe, 'sha256:');
  for (const p of PATTERNS) if (p.re.test(t)) return p.name;
  return '';
}
async function scan(repo: Repo, base: string, head: string) {
  const patch = await git(repo, 'log', '--no-ext-diff', '-p', '--format=%B', `${base}..${head}`);
  const name = secretShape(patch);
  if (name) throw new Error(`Refusing to publish: ${name} pattern`);
}
function synced(run: Run, options: ToolOptions, repo: Repo) {
  for (const { change } of options.guard.ledger(run.wi).reverse()) {
    if (change.kind !== 'tool.done' || change.tool !== 'sync' || !change.result) continue;
    const result = change.result as { repos: Outcome[] };
    return result.repos.find(r => r.name === repo.name);
  }
}
function verified(run: Run, dir: string, name: string) {
  const scripts = scriptSteps(run);
  const last = evidence(dir).filter(row => !row.synthetic).at(-1);
  if (last && !passed(last)) return;
  return headOf(last ?? handoffs(dir).findLast(({ step, status }) => status === 'done' && !scripts.has(step)), name);
}
function pullRequestTitle(root: string, wi: string, slug: string | undefined) {
  const goal = readFileSync(join(root, wi, 'work-item.goal'), 'utf8').split(/\r?\n/, 1)[0] ?? '';
  const points = [...goal];
  return `${slug || wi}: ${points.length > 120 ? points.slice(0, 120).join('') + '…' : goal}`;
}
async function candidate(options: ToolOptions, run: Run, repo: Repo) {
  const { wi } = run;
  const head = await ref(repo);
  const previous = synced(run, options, repo);
  const base = previous?.base ?? repo.base;
  return { previous, input: { wi, repo, base, head, title: pullRequestTitle(options.root, wi, frozenLane(run.lane).slug) } };
}
async function unmerged(options: ToolOptions, run: Run) {
  const names: string[] = [];
  for (const repo of frozenLane(run.lane).repos) {
    const { input } = await candidate(options, run, repo);
    if (input.head !== input.base && !(await options.forge?.inspect(input))?.merged) names.push(repo.name);
  }
  return names;
}
async function land(options: ToolOptions, run: Run, repo: Repo, human: boolean, { heads, perOwner }: ToolInputs['/run/merge'], signal?: AbortSignal, deadline?: number): Promise<Outcome> {
  const { forge, guard } = options;
  if (!forge) throw new Error('Forge unavailable');
  const { wi } = run;
  const { name } = repo;
  const { previous, input } = await candidate(options, run, repo);
  const { head, base } = input;
  if (head === base) return { name, base, head, status: 'unchanged' };
  if (run.tool === 'publish') {
    if (await git(repo, 'status', '--porcelain')) throw new Error('Dirty repository');
    const { published } = await forge.inspect(input);
    if (published && !await ancestor(repo, published, head)) throw new Error('Not a fast-forward');
    await scan(repo, base, head);
    const pr = await forge.publish(input);
    return { name, head, base, pr, status: 'published' };
  }
  const expected = heads?.[name];
  if (head !== (expected ?? verified(run, join(options.root, wi), name))) {
    throw new Error(`Verified head required for ${name}${perOwner && !expected ? ': pass --heads together with --per-owner' : ''}`);
  }
  const current = await forge.inspect(input);
  let commit = current.merged;
  let checks: ForgeCheck[] | undefined;
  if (current.head && current.head !== head) throw new Error('Pull request head changed');
  if (!commit) {
    if (current.closed) throw new Error('Pull request closed');
    if (human) return { name, head, base, status: 'waiting' };
    if (!previous || previous.status === 'conflict') throw new Error('Sync required');
    await guard.landing.check(wi);
    if (await fetchBase(repo, signal) !== base) return { name, head, base, status: 'base-moved' };
    const merged = await forge.merge({ ...input, deadline, recheck: async () => { await guard.landing.check(wi); } }, signal);
    if (!merged.commit) return { name, head, base, status: 'base-moved' };
    commit = merged.commit;
    checks = merged.checks;
  }
  let cleanup: string | undefined;
  const left = (error: unknown) => { cleanup ??= errorText(error); };
  if (human) {
    const target = await fetchBase(repo, signal);
    const side = await ref(repo, `${commit}^2`).catch(() => '');
    if (side !== head || !await ancestor(repo, commit, target)) throw new Error('Merged contents differ: expected verified head as second parent on target');
  } else await fetchBase(repo, signal).catch(left);
  await forge.record(input, commit);
  await forge.clean(input).catch(left);
  return { name, head, base, commit, status: 'merged', ...(checks?.length ? { checks } : {}), ...(cleanup && { cleanup }) };
}
export type GitToolResult = {
  status: string;
  repos: Outcome[];
  stopped?: string[];
  waived?: string[];
};
type GitToolInput = Partial<ToolInputs['/run/sync'] & ToolInputs['/run/merge']>;

export function gitActions(options: ToolOptions): Record<'sync' | 'publish' | 'merge', Action<GitToolInput, GitToolResult, string[]>> {
  const { guard } = options;
  const runFor = (tool: 'sync' | 'publish' | 'merge'): NonNullable<Action<GitToolInput, GitToolResult, string[]>['run']> =>
    async ({ run, step, input, stopped, prepared: waived = [], signal }) => {
      const repos: Outcome[] = [];
      const sources = frozenLane(run.lane).repos;
      const deadline = tool === 'merge' ? Date.now() + MERGE_WAIT_MS : undefined;
      const queued = tool === 'sync' && !await guard.landing.enter(run.wi, sources.map(r => r.name), signal);
      if (!queued) {
        for (const repo of sources) {
          signal?.throwIfAborted();
          if ((await git(repo, 'branch', '--show-current')).trim() !== repo.branch) throw new Error(`Wrong branch: ${repo.name}`);
          const human = (run.settings as ProjectSettings).step?.[step]?.by === 'human';
          const result = tool === 'sync'
            ? await sync(repo, !!input.continue, options.mergeRules, signal)
            : await land(options, run, repo, human, input as ToolInputs['/run/merge'], signal, deadline);
          repos.push(result);
          if (result.status === 'base-moved') break;
        }
      }
      const status = queued ? 'waiting'
        : ['conflict', 'base-moved', 'waiting', 'merged', 'ff', 'published'].find(s => repos.some(r => r.status === s)) ?? 'unchanged';
      return { status, repos, ...(stopped.length > 0 && { stopped }), ...(waived.length > 0 && { waived }) };
    };

  return {
    sync: { ...TICKET_ACTIONS.sync, inline: true, run: runFor('sync') },
    publish: { ...TICKET_ACTIONS.publish, inline: true, run: runFor('publish') },
    merge: {
      ...TICKET_ACTIONS.merge,
      inline: true,
      before: async ({ run, step, input, recordFailure }) => checkMerge(options, run, {
        step,
        perOwner: input.perOwner,
        repos: await unmerged(options, run).catch(recordFailure),
      }),
      run: runFor('merge'),
    },
  };
}
