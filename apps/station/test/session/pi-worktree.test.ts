// carries: packages/session/src/pi-worktree.ts apps/station/src/station.ts packages/session/src/pi-extensions.ts packages/session/src/tool-projection.ts packages/session/src/host.ts packages/session/src/adapters/pi.ts packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPiAdapter } from '@polyforge/session/service';
import { createStation } from '../../src/station.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { gitIn, workstation } from './isolation-helpers.ts';
import { createWorktree } from './worktree.ts';
/**
 * A Pi executable that only answers `--offline --version`: the routes need a Pi session to exist, never a Pi run, so
 * whether the host has a real `pi` on its PATH (an image has none: ensure_session answers 503) must not matter.
 */
async function stubPi(dir: string): Promise<string> {
  const path = join(dir, 'pi');
  await writeFile(path, '#!/bin/sh\necho 0.0.0-stub\n', { mode: 0o755 });
  return path;
}

test('GET and POST /api/sessions/:id/background/:agentId/worktree: auth, method, body, a Pi session', { timeout: 20_000 }, async t => {
  const { root, info } = await workstation(t).then(async ({ root, repo }) => ({ root, info: await createWorktree({ cwd: repo, agentId: randomUUID(), root }) }));
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-route-'));
  const old = new Map(['HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_CONFIG_DIR', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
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
  await mkdir(join(home, '.config/polyforge'), { recursive: true });
  await writeFile(join(home, '.config/polyforge/config.toml'), `[workspace."${root}"]\nname = "ws"\n`, { mode: 0o600 });
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  delete process.env.POLYFORGE_CONFIG_DIR;
  const noExtensions: NonNullable<Parameters<typeof createPiAdapter>[1]> = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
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
  assert.equal(got.status, 200, await got.clone().text());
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

// Deleting a session: its kept worktrees are listed for the confirmation, and removed with it only when
// asked (`?worktrees=remove`), before anything of the session goes; a removal refused leaves the session as it was.
test('GET /api/sessions/:id/worktrees lists the kept worktrees; POST …/delete?worktrees=remove removes them first', { timeout: 30_000 }, async t => {
  const { root, repo } = await workstation(t);
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-worktree-delete-'));
  const old = new Map(['HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_CONFIG_DIR', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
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
  await mkdir(join(home, '.config/polyforge'), { recursive: true });
  await writeFile(join(home, '.config/polyforge/config.toml'), `[workspace."${root}"]\nname = "ws"\n`, { mode: 0o600 });
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  delete process.env.POLYFORGE_CONFIG_DIR;
  const noExtensions: NonNullable<Parameters<typeof createPiAdapter>[1]> = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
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
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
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
