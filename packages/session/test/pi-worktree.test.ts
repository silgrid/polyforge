// carries: packages/session/src/pi-worktree.ts apps/workstation/service/station.ts packages/session/src/pi-extensions.ts packages/session/src/tool-projection.ts packages/session/src/host.ts packages/session/src/adapters/pi.ts packages/contract/src/wire/client/wire.ts
// SA4: an isolated Pi sub-agent's worktree on the host — its state and the owner's removal (temporary git repositories,
// the record as the extension writes it), the checks before anything is touched, the route behind the session's auth,
// and the worktree on the host's background_task and on the Agent call's tool row (saved in the history).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { subagentWorktree } from '../../contract/src/index.ts';
import { agentEvent, backgroundTask as pageTask, historyTool, subagentWorktreeState } from '../../contract/src/wire/client/wire.ts';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { createPiAdapter } from '../src/adapters/pi.ts';
import { SessionHost } from '../src/host.ts';
import type { PiExtensions } from '../src/pi-extensions.ts';
import { piAgentWorktree, piBackgroundTask } from '../src/pi-extensions.ts';
import { createWorktree } from '../src/pi-extensions/subagents/worktree.ts';
import type { WorktreeInfo } from '../src/pi-extensions/subagents/worktree.ts';
import { gitIn, workstation } from '../src/pi-extensions/test/isolation-helpers.ts';
import { piSubagentWorktree, removePiSubagentWorktree } from '../src/pi-worktree.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { SessionStore } from '../src/store.ts';
import { backgroundTask } from '../src/tool-projection.ts';
import { later } from '../../../apps/workstation/service/test/fixtures/teardown.ts';

const startTime = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
};

/**
 * A Pi executable that only answers `--offline --version`: the routes need a Pi session to exist, never a Pi run, so
 * whether the host has a real `pi` on its PATH (an image has none: ensure_session answers 503) must not matter.
 */
async function stubPi(dir: string): Promise<string> {
  const path = join(dir, 'pi');
  await writeFile(path, '#!/bin/sh\necho 0.0.0-stub\n', { mode: 0o755 });
  return path;
}

/** A private HOME and a workstation root with one isolated agent's record (its worktree made by the extension's code). */
async function isolated(t: TestContext, record: Record<string, unknown> = {}) {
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
  const info = await createWorktree({ cwd: repo, agentId, root });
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
  await assert.rejects(removePiSubagentWorktree(sessionId, agentId, root), (error: { status?: number; message: string }) =>
    error.status === 409 && /还在运行/.test(error.message));
  assert.ok(existsSync(info.path));
  // A running record whose process is gone counts as ended.
  write({ status: 'running', childPid: 999_999_999, childStart: 1 });
  assert.equal((await piSubagentWorktree(sessionId, agentId, root)).state, 'kept');
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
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
  const notFound = (error: { status?: number; message: string }) => error.status === 404;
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
  await refusedNow({ path: stray, cwd: stray }, (error: { status?: number; message: string }) => error.status === 409 && /不是|is not a worktree/.test(error.message));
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

test('GET and POST /api/sessions/:id/background/:agentId/worktree: auth, method, body, a Pi session', { timeout: 20_000 }, async t => {
  const { root, info } = await workstation(t).then(async ({ root, repo }) => ({ root, info: await createWorktree({ cwd: repo, agentId: randomUUID(), root }) }));
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-route-'));
  const old = new Map(['HOME', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
  later(t, async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  await mkdir(state);
  Object.assign(process.env, { HOME: home, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  const noExtensions: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
  const pi = await stubPi(dir);
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({ password, origin, state, workspace: root, host: origin.hostname, port: 0, pf: '/nonexistent/pf' },
    { pi: createPiAdapter(() => pi, noExtensions), claude: { available: async () => true, start: async () => { throw new Error('Not used'); } } });
  later(t, () => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  origin.port = String((station.server.address() as { port: number }).port);
  let cookie = '';
  const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(10_000), method, headers: { 'content-type': 'application/json', cookie },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  const route = (id: string, agent: string) => `/api/sessions/${id}/background/${agent}/worktree`;

  const anonymous = await send(route('x', 'a'));
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();
  const login = await send('/api/web-auth', { password });
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const ensure = async (harness: string) => {
    const reply = await send('/api/agent/new', { type: 'ensure_session', harness, cwd: root });
    assert.equal(reply.status, 200, `ensure_session ${harness}`);
    return (await reply.json() as { sessionId: string }).sessionId;
  };
  const sessionId = await ensure('pi');
  const claude = await ensure('claude');
  const id = randomUUID();
  const agentDir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, id);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'agent.json'), JSON.stringify({ agentId: id, sessionId, status: 'completed', childPid: 0, childStart: null,
    worktree: { ...info, state: 'kept' } }));

  const got = await send(route(sessionId, id));
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), { agentId: id, path: info.path, branch: info.branch, base: info.base, state: 'kept',
    changes: { commits: 0, dirty: 0, untracked: 0, files: 0, insertions: 0, deletions: 0, stat: '' } });
  for (const [path, body, method, status] of [
    [route(sessionId, id), undefined, 'DELETE', 405],
    [`${route(sessionId, id)}?x=1`, undefined, 'GET', 400],
    [route(sessionId, id), { action: 'delete' }, 'POST', 400],
    [route(sessionId, id), { action: 'remove', force: true }, 'POST', 400],
    [route(sessionId, id), 'not json', 'POST', 400],
    [route(sessionId, randomUUID()), { action: 'remove' }, 'POST', 404],
    [route(claude, id), { action: 'remove' }, 'POST', 404],
    [route('missing-session', id), undefined, 'GET', 404],
  ] as const) {
    const reply = await send(path, body, method);
    assert.equal(reply.status, status, `${method} ${path} ${JSON.stringify(body)}`);
    await reply.body?.cancel();
  }
  assert.ok(existsSync(info.path), 'refused requests removed nothing');
  const removed = await send(route(sessionId, id), { action: 'remove' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true, agentId: id, path: info.path, branch: info.branch, base: info.base, state: 'removed',
    branchDeleted: true, branchCommits: 0 });
  assert.equal(existsSync(info.path), false);
});

// Deleting a session (owner 12-02): its kept worktrees are listed for the confirmation, and removed with it only when
// asked (`?worktrees=remove`), before anything of the session goes; a removal refused leaves the session as it was.
test('GET /api/sessions/:id/worktrees lists the kept worktrees; POST …/delete?worktrees=remove removes them first', { timeout: 30_000 }, async t => {
  const { root, repo } = await workstation(t);
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-delete-'));
  const old = new Map(['HOME', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
  later(t, async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  await mkdir(state);
  Object.assign(process.env, { HOME: home, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  const noExtensions: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
  const pi = await stubPi(dir);
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({ password, origin, state, workspace: root, host: origin.hostname, port: 0, pf: '/nonexistent/pf' },
    { pi: createPiAdapter(() => pi, noExtensions), claude: { available: async () => true, start: async () => { throw new Error('Not used'); } } });
  later(t, () => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  origin.port = String((station.server.address() as { port: number }).port);
  let cookie = '';
  const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(20_000), method, headers: { 'content-type': 'application/json', cookie, origin: origin.origin },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = await send('/api/web-auth', { password });
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const session = async (harness = 'pi') => {
    const reply = await send('/api/agent/new', { type: 'ensure_session', harness, cwd: root });
    assert.equal(reply.status, 200, `ensure_session ${harness}`);
    return (await reply.json() as { sessionId: string }).sessionId;
  };
  /** An ended agent of `sessionId`: with a kept worktree, one already removed, or none. */
  const agent = async (sessionId: string, worktree: 'kept' | 'gone' | 'none') => {
    const agentId = randomUUID();
    const info = worktree === 'none' ? undefined : await createWorktree({ cwd: repo, agentId, root });
    if (info && worktree === 'gone') gitIn(repo, 'worktree', 'remove', '--force', info.path);
    const agentDir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, agentId);
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'agent.json'), JSON.stringify({ agentId, sessionId, status: 'completed', childPid: 0, childStart: null,
      ...(info ? { worktree: { ...info, state: 'kept' } } : {}) }));
    return { agentId, info };
  };
  const list = async (sessionId: string) => {
    const reply = await send(`/api/sessions/${sessionId}/worktrees`);
    return { status: reply.status, body: await reply.json() as { worktrees?: { agentId: string; path: string; branch: string; state: string }[] } };
  };

  const first = await session();
  const kept = await agent(first, 'kept');
  await agent(first, 'gone');
  await agent(first, 'none');
  const listed = await list(first);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.worktrees?.map(({ agentId, path, branch, state }) => ({ agentId, path, branch, state })),
    [{ agentId: kept.agentId, path: kept.info!.path, branch: kept.info!.branch, state: 'kept' }]);
  assert.deepEqual((await list(await session('claude'))).body, { worktrees: [] });
  assert.equal((await list('missing-session')).status, 404);
  assert.equal((await send(`/api/sessions/${first}/worktrees?x=1`)).status, 400);

  // Without asking, the delete leaves the worktree (as before); any other query is refused.
  assert.equal((await send(`/api/sessions/${first}/delete?worktrees=keep`, {})).status, 400);
  const second = await session();
  const other = await agent(second, 'kept');
  const plain = await send(`/api/sessions/${first}/delete`, {});
  assert.equal(plain.status, 200);
  assert.ok(existsSync(kept.info!.path));

  // Asked: the worktree and its branch go, then the session.
  const removed = await send(`/api/sessions/${second}/delete?worktrees=remove`, {});
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(await removed.json(), { ok: true, sessionId: second });
  assert.equal(existsSync(other.info!.path), false);
  assert.equal(gitIn(repo, 'branch', '--list', other.info!.branch), '');

  // A removal refused (the folder is no worktree git knows): nothing of the session is deleted.
  const third = await session();
  const stray = await agent(third, 'kept');
  gitIn(repo, 'worktree', 'remove', '--force', stray.info!.path);
  await mkdir(stray.info!.path);
  const refused = await send(`/api/sessions/${third}/delete?worktrees=remove`, {});
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /会话未删除/);
  assert.equal((await list(third)).status, 200);
});
