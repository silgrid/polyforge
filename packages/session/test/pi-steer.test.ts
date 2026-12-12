// carries: packages/session/src/pi-steer.ts apps/workstation/service/station.ts packages/session/src/pi-extensions.ts
// The page's steer for a running Pi sub-agent: the inbox exchange with the extension (an answering stand-in here; the
// extension's side is pi-extensions/test/subagents.test.ts), its refusals and unknown outcome, `steerable` on the
// host's background_task, and the route behind the session's auth.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sse } from '../../contract/src/wire/client/wire.ts';
import { createPiAdapter } from '../src/adapters/pi.ts';
import type { PiExtensions } from '../src/pi-extensions.ts';
import { piBackgroundTask } from '../src/pi-extensions.ts';
import { steerMessage, steerPiSubagent } from '../src/pi-steer.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { backgroundTask } from '../src/tool-projection.ts';

const startTime = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
};

/** A private HOME holding one sub-agent's directory as the extension keeps it, with a live process as its guard. */
async function agentHome(t: TestContext, record: Record<string, unknown> = {}, inbox = true) {
  const home = await mkdtemp(join(tmpdir(), 'pf-pi-steer-'));
  const old = process.env.HOME;
  process.env.HOME = home;
  const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  sleeper.unref();
  await once(sleeper, 'spawn');
  t.after(async () => {
    sleeper.kill('SIGKILL');
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const sessionId = randomUUID();
  const agentId = randomUUID();
  const dir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, agentId);
  await mkdir(inbox ? join(dir, 'inbox') : dir, { recursive: true });
  await writeFile(join(dir, 'agent.json'), JSON.stringify({ agentId, sessionId, status: 'running', childPid: sleeper.pid,
    childStart: startTime(sleeper.pid!), ...record }));
  return { home, sessionId, agentId, dir, inbox: join(dir, 'inbox'), sleeper };
}

/** Answers each request in `inbox` as the extension does: takes it, then writes `answer(message)` as its ack. */
function answering(t: TestContext, inbox: string, answer: (message: unknown) => object | undefined, seen: unknown[] = []) {
  const handle = () => {
    let names: string[];
    try { names = readdirSync(inbox); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.req.json')) continue;
      const path = join(inbox, name);
      let message: unknown;
      try {
        message = JSON.parse(readFileSync(path, 'utf8')).message;
        unlinkSync(path);
      } catch { continue; }
      seen.push(message);
      const reply = answer(message);
      if (!reply) continue;
      const id = name.slice(0, -'.req.json'.length);
      writeFileSync(join(inbox, `${id}.ack.tmp`), JSON.stringify(reply));
      renameSync(join(inbox, `${id}.ack.tmp`), join(inbox, `${id}.ack.json`));
    }
  };
  const watcher = watch(inbox, handle);
  t.after(() => watcher.close());
  return seen;
}

test('a steer is written to the agent\'s inbox and resolves with the extension\'s answer; the answer is removed', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  const seen = answering(t, inbox, () => ({ disposition: 'queued' }));
  assert.deepEqual(await steerPiSubagent(sessionId, agentId, 'look at src/ too'), { disposition: 'queued' });
  assert.deepEqual(seen, ['look at src/ too']);
  assert.deepEqual(readdirSync(inbox), [], 'nothing left behind');
});

test('the extension\'s refusals: ended and not-steerable are 409, invalid is 400; all outcome refused', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  let reply: object = { error: 'ended', message: 'The subagent has finished.' };
  answering(t, inbox, () => reply);
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { status: 409, message: '子 Agent 已经结束，插话未送达。', extra: { ok: false, outcome: 'refused' } });
  reply = { error: 'not-steerable', message: 'other process' };
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { status: 409, message: /另一个 Pi 进程/ });
  reply = { error: 'invalid', message: 'steer_subagent: message exceeds 8 KiB.' };
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x'), { status: 400, message: /message exceeds 8 KiB/ });
});

test('no answer in time: a request never taken is withdrawn (refused); one taken but unanswered is 504 (unknown)', async t => {
  const { sessionId, agentId, inbox } = await agentHome(t);
  const started = Date.now();
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x', 300), { status: 409, message: '子 Agent 没有响应，插话未送达。', extra: { ok: false, outcome: 'refused' } });
  assert.ok(Date.now() - started >= 300);
  assert.deepEqual(readdirSync(inbox), [], 'withdrawn');
  answering(t, inbox, () => undefined);
  await assert.rejects(steerPiSubagent(sessionId, agentId, 'x', 300), (error: any) => error.status === 504 && !error.extra.outcome);
});

test('an agent that is not running, whose process is gone, without an inbox, or outside the data root is refused or not found', async t => {
  const ended = await agentHome(t, { status: 'completed' });
  await assert.rejects(steerPiSubagent(ended.sessionId, ended.agentId, 'x'), { status: 409, message: '子 Agent 已经结束，插话未送达。' });
  assert.equal(existsSync(join(ended.inbox)) && readdirSync(ended.inbox).length, 0, 'nothing written');
  const gone = await agentHome(t, { childStart: 1 });
  await assert.rejects(steerPiSubagent(gone.sessionId, gone.agentId, 'x'), { status: 409 });
  const other = await agentHome(t, { sessionId: 'another-session' });
  await assert.rejects(steerPiSubagent(other.sessionId, other.agentId, 'x'), { status: 409 });
  const noInbox = await agentHome(t, {}, false);
  await assert.rejects(steerPiSubagent(noInbox.sessionId, noInbox.agentId, 'x'), { status: 409, message: '这个子 Agent 不接受插话。' });
  await assert.rejects(steerPiSubagent(noInbox.sessionId, '..', 'x'), { status: 404 });
  await assert.rejects(steerPiSubagent(noInbox.sessionId, randomUUID(), 'x'), { status: 404 });
});

test('the body is {message}: trimmed, 1–8192 bytes of UTF-8', () => {
  assert.equal(steerMessage({ message: '  go on  ' }), 'go on');
  assert.equal(steerMessage({ message: '中'.repeat(2730) }).length, 2730);
  for (const body of [{}, { message: '' }, { message: '   ' }, { message: 1 }, { message: 'x'.repeat(8193) }, { message: '中'.repeat(2731) },
    { message: 'ok', extra: true }]) {
    assert.throws(() => steerMessage(body), { status: 400 }, JSON.stringify(body).slice(0, 40));
  }
});

test('a running sub-agent entry (foreground or background) is steerable; an ended one and a command are not', () => {
  const entry = (customType: string, data: Record<string, unknown>) => ({ type: 'custom', customType, data });
  const running = piBackgroundTask(entry('polyforge.subagent', { agentId: 'a', description: 'scan', status: 'running', background: false }));
  assert.equal(running?.steerable, true);
  assert.deepEqual(backgroundTask(running), { taskId: 'a', kind: 'agent', status: 'running', label: 'scan', detail: 'transcript', steerable: true });
  for (const status of ['completed', 'failed', 'stopped', 'interrupted']) {
    const task = piBackgroundTask(entry('polyforge.subagent', { agentId: 'a', description: 'scan', status }));
    assert.equal(task?.steerable, undefined, status);
  }
  assert.equal(piBackgroundTask(entry('polyforge.bg-task', { id: 'b', command: 'ls', status: 'running' }))?.steerable, undefined);
  // The projection keeps it only on a running agent.
  assert.equal(backgroundTask({ taskId: 'b', kind: 'bash', status: 'running', label: 'ls', steerable: true })?.steerable, undefined);
  assert.equal(backgroundTask({ taskId: 'a', kind: 'agent', status: 'completed', label: 'x', steerable: true })?.steerable, undefined);
  assert.equal(backgroundTask({ taskId: 'a', kind: 'agent', status: 'running', label: 'x', steerable: 'yes' })?.steerable, undefined);
});

test('POST /api/sessions/:id/background/:agentId/steer: auth, method, body, a running steerable agent of a Pi session', { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-pi-steer-route-'));
  const old = new Map(['HOME', 'PF_STATION_PI', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const home = join(dir, 'home');
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  await mkdir(cwd, { recursive: true });
  await mkdir(state);
  const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  sleeper.unref();
  t.after(() => sleeper.kill('SIGKILL'));
  await once(sleeper, 'spawn');
  const agentId = randomUUID();
  // A Pi whose extension reports one running sub-agent from session_start, as the subagents extension does.
  const wrapper = join(dir, 'pi.mjs');
  await copyFile(new URL('../src/adapters/fixtures/pi.mjs', import.meta.url), join(dir, 'fixture-pi.mjs'));
  await writeFile(wrapper, `#!/usr/bin/env node
const args = process.argv.slice(2);
const sessionId = args[args.indexOf('--session-id') + 1];
process.stdout.write(JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType: 'polyforge.subagent', id: 'e', parentId: null,
  data: { agentId: ${JSON.stringify(agentId)}, sessionId, description: 'scan', status: 'running', background: true, startedAt: 1796122475000 } } }) + '\\n');
await import(${JSON.stringify(join(dir, 'fixture-pi.mjs'))});
`);
  await chmod(wrapper, 0o700);
  Object.assign(process.env, { HOME: home, PF_STATION_PI: wrapper, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  const noExtensions: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({ password, origin, state, workspace: cwd, host: origin.hostname, port: 0, pf: '/nonexistent/pf' },
    { pi: createPiAdapter(undefined, noExtensions), claude: { available: async () => true, start: async () => { throw new Error('Not used'); } } });
  t.after(() => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  origin.port = String((station.server.address() as { port: number }).port);
  let cookie = '';
  const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(10_000), method, headers: { 'content-type': 'application/json', cookie },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  const route = (id: string, task: string) => `/api/sessions/${id}/background/${task}/steer`;

  // Before login: 401, nothing read.
  const anonymous = await send(route('x', agentId), { message: 'hi' });
  const login = await send('/api/web-auth', { password });
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const { sessionId } = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd })).json() as { sessionId: string };
  const { sessionId: claude } = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd })).json() as { sessionId: string };
  const unauthenticated = await fetch(new URL(route(sessionId, agentId), origin), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'hi' }) });
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body?.cancel();
  await anonymous.body?.cancel();

  // No runtime yet, so nothing runs: refused before anything is written.
  const early = await send(route(sessionId, agentId), { message: 'hi' });
  assert.deepEqual([early.status, await early.json()], [409, { error: '子 Agent 已经结束或不接受插话。', ok: false, outcome: 'refused' }]);

  assert.equal((await send(`/api/agent/${sessionId}`, { type: 'resume' })).status, 200);
  const stream = await send('/api/stream');
  const frames = sse(stream.body!);
  try {
    const { id } = (await frames.next()).value as { id: string };
    (await send(`/api/stream/${id}/watch`, { channel: 'pi', session: sessionId })).body?.cancel();
    for await (const value of frames) {
      const frame = value as { channel?: string; event: Record<string, unknown> };
      if (frame.channel !== 'pi' || frame.event.type !== 'background_task') continue;
      assert.deepEqual(frame.event, { type: 'background_task', taskId: agentId, kind: 'agent', label: 'scan', status: 'running',
        startedAt: 1796122475000, detail: 'transcript', steerable: true });
      break;
    }
  } finally {
    await frames.return(undefined);
  }
  // The extension's directory, with the live process its record names, and an answering inbox.
  const agentDir = join(home, '.pi', 'agent', 'polyforge', 'subagents', sessionId, agentId);
  await mkdir(join(agentDir, 'inbox'), { recursive: true });
  await writeFile(join(agentDir, 'agent.json'), JSON.stringify({ agentId, sessionId, status: 'running', childPid: sleeper.pid, childStart: startTime(sleeper.pid!) }));
  const seen = answering(t, join(agentDir, 'inbox'), () => ({ disposition: 'queued' }));

  const ok = await send(route(sessionId, agentId), { message: '  also check the tests  ' });
  assert.deepEqual([ok.status, await ok.json()], [200, { ok: true, disposition: 'queued' }]);
  assert.deepEqual(seen, ['also check the tests']);
  for (const [path, body, method, status] of [
    [route(sessionId, agentId), undefined, 'GET', 405],
    [`${route(sessionId, agentId)}?x=1`, { message: 'hi' }, 'POST', 400],
    [route(sessionId, agentId), { message: '' }, 'POST', 400],
    [route(sessionId, agentId), { message: 'x'.repeat(8193) }, 'POST', 400],
    [route(sessionId, agentId), { text: 'hi' }, 'POST', 400],
    [route(sessionId, agentId), 'not json', 'POST', 400],
    [route(sessionId, randomUUID()), { message: 'hi' }, 'POST', 409],
    [route(claude, agentId), { message: 'hi' }, 'POST', 404],
    [route('missing-session', agentId), { message: 'hi' }, 'POST', 404],
  ] as const) {
    const reply = await send(path, body, method);
    assert.equal(reply.status, status, `${method} ${path} ${JSON.stringify(body)?.slice(0, 30)}`);
    await reply.body?.cancel();
  }
  await delay(10);
  assert.equal(seen.length, 1, 'refused requests wrote nothing');
  assert.equal(await readFile(join(agentDir, 'agent.json'), 'utf8').then(text => JSON.parse(text).status), 'running');
});
