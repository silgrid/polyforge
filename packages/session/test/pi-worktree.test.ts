// carries: packages/session/src/pi-worktree.ts apps/station/src/station.ts packages/session/src/pi-extensions.ts packages/session/src/tool-projection.ts packages/session/src/host.ts packages/session/src/adapters/pi.ts packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { subagentWorktree } from '@polyforge/contract';
import { agentEvent, backgroundTask as pageTask, historyTool, subagentWorktreeState } from '@polyforge/contract';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { SessionHost } from '../src/host.ts';
import { piAgentWorktree, piBackgroundTask } from '../src/pi-extensions.ts';
import { macPs } from '../src/pi-extensions/common.ts';
import { createWorktree } from '../src/pi-extensions/subagents/worktree.ts';
import type { WorktreeInfo } from '../src/pi-extensions/subagents/worktree.ts';
import { gitIn, workstation } from '../src/pi-extensions/test/isolation-helpers.ts';
import { piSubagentWorktree, removePiSubagentWorktree } from '../src/pi-worktree.ts';
import { SessionStore } from '../src/store.ts';
import { backgroundTask } from '../src/tool-projection.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const startTime = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
};

/** A private HOME and a workstation root with one isolated agent's record (its worktree made by the extension's code). */
async function isolated(t: TestContext, record: Record<string, unknown> = {}, workspaces?: (root: string) => readonly string[]) {
  const { root, repo, head } = await workstation(t);
  const home = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-home-'));
  const old = process.env.HOME;
  process.env.HOME = home;
  later(t, async () => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const info = await createWorktree({ cwd: repo, agentId, workspaces: workspaces ? workspaces(root) : [root] });
  const dir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, agentId);
  await mkdir(dir, { recursive: true });
  const write = (extra: Record<string, unknown>) => writeFileSync(join(dir, 'agent.json'), JSON.stringify({
    agentId, sessionId, status: 'completed', childPid: 0, childStart: null, worktree: { ...info, state: 'kept' }, ...record, ...extra,
  }));
  write({});
  return { root, repo, head, home, sessionId, agentId, info, dir, write };
}

test('the state of a kept worktree: where, on which branch, what it holds; a running agent\'s is active', async t => {
  const { root, repo, head, sessionId, agentId, info, write } = await isolated(t);
  writeFileSync(join(info.path, 'README.md'), 'child\n');
  const view = await piSubagentWorktree(sessionId, agentId, root);
  assert.deepEqual({ ...view, changes: undefined }, { agentId, path: info.path, branch: info.branch, base: head, state: 'kept', changes: undefined });
  assert.equal(view.changes?.dirty, 1);
  assert.equal(view.changes?.files, 1);
  // The page's parse of it.
  assert.deepEqual(subagentWorktreeState(view, agentId)?.changes?.files, 1);
  assert.equal(subagentWorktreeState(view, randomUUID()), undefined);

  const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  later(t, () => sleeper.kill('SIGKILL'));
  await once(sleeper, 'spawn');
  write({ status: 'running', childPid: sleeper.pid, childStart: startTime(sleeper.pid!) });
  assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'active');
  await assert.rejects(removePiSubagentWorktree(sessionId, agentId, root), (error: { httpStatus?: number; message: string }) =>
    error.httpStatus === 409 && /还在运行/.test(error.message));
  assert.ok(existsSync(info.path));
  // A running record whose process is gone counts as ended.
  write({ status: 'running', childPid: 999_999_999, childStart: 1 });
  assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'kept');
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
});

test('on a Mac the worktree of a running agent stays; once its pid is another process it can go', async t => {
  const { root, sessionId, agentId, info, write } = await isolated(t);
  writeFileSync(join(info.path, 'new.txt'), 'uncommitted\n');
  write({ status: 'running', childPid: 4321, childStart: Date.UTC(2026, 11, 24, 9, 12, 33) / 1000 });
  t.mock.property(process, 'platform', 'darwin');
  let row = 'Ss   Thu Dec 24 09:12:33 2026    \n';
  t.mock.method(macPs, 'read', () => row);
  assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'active');
  await assert.rejects(removePiSubagentWorktree(sessionId, agentId, root), { httpStatus: 409 });
  assert.ok(existsSync(join(info.path, 'new.txt')));
  row = 'S    Thu Dec 24 10:00:00 2026    \n';
  assert.equal((await removePiSubagentWorktree(sessionId, agentId, root)).state, 'removed');
});

test('on a Mac a ps that fails removes nothing: only a process that is gone counts as ended', async t => {
  const { root, sessionId, agentId, info, write } = await isolated(t);
  const file = join(info.path, 'new.txt');
  writeFileSync(file, 'uncommitted\n');
  const childStart = Date.UTC(2026, 11, 24, 9, 12, 33) / 1000;
  write({ status: 'running', childPid: 4321, childStart });
  t.mock.property(process, 'platform', 'darwin');
  let answer: () => string;
  t.mock.method(macPs, 'read', () => answer());
  const fails = (error: object) => () => { throw Object.assign(new Error('fixture'), error); };
  const refused = async (what: string) => {
    assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'active', what);
    await assert.rejects(removePiSubagentWorktree(sessionId, agentId, root), (error: { httpStatus?: number; message: string }) =>
      error.httpStatus === 409 && /读不出子 Agent 的进程状态/.test(error.message), what);
    assert.ok(existsSync(file), what);
  };
  for (const error of [{ code: 'EAGAIN' }, { code: 'EMFILE' }, { code: 'ETIMEDOUT', status: null, signal: 'SIGKILL' }, { status: 2 }]) {
    answer = fails(error);
    await refused(JSON.stringify(error));
  }
  answer = () => 'garbage';
  await refused('an unreadable row');
  // ps failed when the agent started: its start is not on record, and its pid is alive.
  write({ status: 'running', childPid: 4321, childStart: null });
  answer = () => 'Ss   Thu Dec 24 09:12:33 2026    \n';
  await refused('no recorded start');
  write({ status: 'running', childPid: 4321, childStart });
  answer = fails({ status: 1 });
  assert.equal((await removePiSubagentWorktree(sessionId, agentId, root)).state, 'removed');
});

test('the host trusts a worktree under the registered workspace holding its repository', async t => {
  const { root, sessionId, agentId, info } = await isolated(t, {}, root => [join(root, 'ws')]);
  assert.equal(info.path, join(root, 'ws', '.polyforge-worktrees', `repo-${agentId.replace(/-/g, '').slice(0, 8)}`));
  assert.equal((await piSubagentWorktree(sessionId, agentId, [join(root, 'ws'), join(root, 'other')])).state, 'kept');
  await assert.rejects(piSubagentWorktree(sessionId, agentId, [join(root, 'other')]), (error: { httpStatus?: number }) => error.httpStatus === 404);
});

test('the owner removes a kept worktree; its branch goes unless it holds commits; removing again answers removed', async t => {
  const { root, repo, sessionId, agentId, info } = await isolated(t);
  writeFileSync(join(info.path, 'new.txt'), 'x\n');
  const removed = await removePiSubagentWorktree(sessionId, agentId, root);
  assert.deepEqual(removed, { agentId, path: info.path, branch: info.branch, base: info.base, state: 'removed', branchDeleted: true, branchCommits: 0 });
  assert.equal(existsSync(info.path), false);
  assert.equal(gitIn(repo, 'branch', '--list', info.branch), '');
  assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'removed');
  assert.deepEqual(await removePiSubagentWorktree(sessionId, agentId, root),
    { agentId, path: info.path, branch: info.branch, base: info.base, state: 'removed', branchDeleted: false, branchCommits: 0 });

  const other = await isolated(t);
  writeFileSync(join(other.info.path, 'c.txt'), 'c\n');
  gitIn(other.info.path, 'add', 'c.txt');
  gitIn(other.info.path, 'commit', '-qm', 'child');
  const kept = await removePiSubagentWorktree(other.sessionId, other.agentId, other.root);
  assert.deepEqual([kept.state, kept.branchDeleted, kept.branchCommits], ['removed', false, 1]);
  assert.match(gitIn(other.repo, 'log', '--oneline', '-1', other.info.branch), /child/);
});

test('a record that names anything but its own worktree under the root is not touched', async t => {
  const { root, repo, sessionId, agentId, info, write, dir } = await isolated(t);
  const notFound = (error: { httpStatus?: number; message: string }) => error.httpStatus === 404;
  const refusedNow = async (worktree: Partial<WorktreeInfo> | null, check = notFound) => {
    write({ worktree: worktree === null ? undefined : { ...info, state: 'kept', ...worktree } });
    await assert.rejects(removePiSubagentWorktree(sessionId, agentId, root), check);
  };
  // The repository itself, a folder outside the worktrees directory, another branch, a repository outside the root.
  await refusedNow({ path: repo });
  await refusedNow({ path: join(root, 'ws') });
  await refusedNow({ branch: 'main' });
  await refusedNow({ repo: '/etc' });
  await refusedNow(null);
  // A plausible folder git does not list as a worktree of the repository: 409, untouched.
  const stray = join(root, '.polyforge-worktrees', 'stray');
  await mkdir(stray);
  await refusedNow({ path: stray, cwd: stray }, (error: { httpStatus?: number; message: string }) => error.httpStatus === 409 && /不是|is not a worktree/.test(error.message));
  assert.ok(existsSync(stray));
  assert.ok(existsSync(info.path));
  // Another session's id or an unknown agent: not found.
  write({});
  await assert.rejects(piSubagentWorktree(randomUUID(), agentId, root), notFound);
  await assert.rejects(piSubagentWorktree(sessionId, randomUUID(), root), notFound);
  await assert.rejects(piSubagentWorktree(sessionId, '../x', root), notFound);
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({ agentId: randomUUID(), sessionId, worktree: { ...info, state: 'kept' } }));
  await assert.rejects(piSubagentWorktree(sessionId, agentId, root), notFound);
});

test('the worktree reaches the host\'s background_task and the Agent call\'s card, bounded, and the page parses it', () => {
  const worktree = { repo: '/workspace/ws/app', path: '/workspace/.polyforge-worktrees/app-1', branch: 'polyforge/agent-1', base: 'a'.repeat(40),
    cwd: '/workspace/.polyforge-worktrees/app-1', state: 'kept', changes: { commits: 0 } };
  const entry = (data: Record<string, unknown>) => ({ type: 'custom', customType: 'polyforge.subagent', data });
  const task = backgroundTask(piBackgroundTask(entry({ agentId: 'a1', description: 'iso', status: 'completed', worktree })));
  assert.deepEqual(task, { taskId: 'a1', kind: 'agent', status: 'completed', label: 'iso', detail: 'transcript',
    worktree: { path: worktree.path, branch: worktree.branch, state: 'kept' } });
  assert.deepEqual(pageTask(task)?.worktree, { path: worktree.path, branch: worktree.branch, state: 'kept' });
  assert.equal(backgroundTask(piBackgroundTask(entry({ agentId: 'a1', description: 'x', status: 'running', worktree: { ...worktree, branch: 'main' } })))?.worktree, undefined);
  assert.equal(backgroundTask({ taskId: 'b', kind: 'bash', status: 'running', label: 'ls', worktree })?.worktree, undefined);

  const result = { content: [{ type: 'text', text: 'done' }], details: { kind: 'polyforge-subagent', agentId: 'a1', background: true, worktree } };
  assert.deepEqual(piAgentWorktree('Agent', result), { agentId: 'a1', path: worktree.path, branch: worktree.branch, state: 'kept' });
  assert.equal(piAgentWorktree('bash', result), undefined);
  assert.equal(piAgentWorktree('Agent', { details: { kind: 'polyforge-subagent', agentId: 'a1' } }), undefined);
  assert.deepEqual(subagentWorktree({ agentId: 'a1', path: worktree.path, branch: worktree.branch, state: 'kept' }),
    { agentId: 'a1', path: worktree.path, branch: worktree.branch, state: 'kept' });
  for (const bad of [{ path: 'relative', branch: worktree.branch, state: 'kept' }, { path: worktree.path, branch: 'feature', state: 'kept' },
    { path: worktree.path, branch: worktree.branch, state: 'weird' }]) assert.equal(subagentWorktree(bad), undefined);
  assert.equal(subagentWorktree({ agentId: '../x', path: worktree.path, branch: worktree.branch, state: 'kept' })?.agentId, undefined);
});

test('the host saves an isolated Agent call\'s worktree on its tool row; the page reads it from the event and the history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-host-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'work');
  await mkdir(workspace);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('pi', workspace);
  const starts: RuntimeInput[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      starts.push(input);
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        close() {},
      };
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  later(t, () => host.close());
  const events: Record<string, unknown>[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('go');
  while (!starts.length || !events.some(event => event.type === 'message_end')) await setImmediate();
  const emit = starts[0].onEvent;
  const worktree = { agentId: 'a1', path: '/workspace/.polyforge-worktrees/app-1', branch: 'polyforge/agent-1', state: 'active' };
  emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'Agent', args: { description: 'iso', isolation: 'worktree' } });
  emit({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'Agent', isError: false, result: 'Started', worktree: { ...worktree, extra: 'dropped' } });
  emit({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'Agent', args: { description: 'odd' } });
  emit({ type: 'tool_execution_end', toolCallId: 'c2', toolName: 'Agent', isError: false, result: 'x', worktree: { ...worktree, branch: 'main' } });
  const ends = events.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(ends[0].worktree, worktree);
  assert.equal(ends[1].worktree, undefined);
  const parsed = agentEvent(ends[0], id);
  assert.ok(parsed && parsed.type === 'tool' && parsed.phase === 'end');
  assert.deepEqual(parsed.worktree, worktree);
  const page = store.history(id, 50);
  const rows = page.messages.map((row, index) => historyTool(row, page.entryIds[index])).filter(Boolean);
  // A call's start and end rows both resolve to its final state.
  const byCall = new Map(rows.flatMap(row => row && 'key' in row ? [[row.key, row.worktree] as const] : []));
  assert.deepEqual([...byCall.values()], [worktree, undefined]);
});
