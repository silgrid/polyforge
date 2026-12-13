// carries: apps/station/src/station.ts packages/session/src/adapters/pi.ts packages/session/src/host.ts packages/session/src/pi-background.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sse } from '@polyforge/contract';
import { createPiAdapter } from '@polyforge/session/service';
import { createStation } from '../../src/station.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
const pi = createPiAdapter();

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-fixture-'));
  const binary = join(dir, 'pi');
  await copyFile(new URL('../../../../packages/session/src/adapters/fixtures/pi.mjs', import.meta.url), `${binary}.mjs`);
  await chmod(`${binary}.mjs`, 0o700);
  // PF_STATION_PI_FIXTURE_ARGS is set by the tests that log launches. pf's data dir is the fixture's: the sessions'
  // NODE_COMPILE_CACHE lies under it.
  const old = new Map<string, string | undefined>([['PF_STATION_PI_FIXTURE_ARGS', process.env.PF_STATION_PI_FIXTURE_ARGS]]);
  for (const [key, value] of Object.entries({
    PF_STATION_PI: `${binary}.mjs`, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret',
    POLYFORGE_DATA_DIR: join(dir, 'pf data'),
  })) {
    old.set(key, process.env[key]);
    process.env[key] = value;
  }
  later(t, async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // A Node process still ending may write its compile cache meanwhile (rm retries ENOTEMPTY).
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const cwd = join(dir, 'work');
  const stateDir = join(dir, 'state');
  await mkdir(cwd);
  await mkdir(stateDir);
  const events: Record<string, unknown>[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const input = { id: randomUUID(), cwd, stateDir, access: undefined, onEvent: (event: Record<string, unknown>) => events.push(event), onExit: exit.resolve };
  return { dir, events, exit: exit.promise, input };
}

/** A Pi in front of the fixture: `prelude` runs first, with `args` and `log` (the fixture's argument log) in scope. */
async function wrappedFixture(dir: string, prelude: string) {
  const log = join(dir, 'args.jsonl');
  const wrapper = join(dir, 'wrapped-pi.mjs');
  await writeFile(wrapper, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
${prelude}
await import(${JSON.stringify(new URL('../../../../packages/session/src/adapters/fixtures/pi.mjs', import.meta.url).href)});
`, { mode: 0o700 });
  // fixture() restores both.
  Object.assign(process.env, { PF_STATION_PI: wrapper, PF_STATION_PI_FIXTURE_ARGS: log });
  return async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]);
}

test('a Pi session\'s background work: the running list replays to a new watch; its log, its stop and a sub-agent\'s session', { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t);
  const oldHome = process.env.HOME;
  process.env.HOME = join(dir, 'home');
  later(t, () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  const taskId = randomUUID();
  const agentId = randomUUID();
  // The extension reports its running command from session_start, before any turn.
  await wrappedFixture(dir, `const sessionId = args[args.indexOf('--session-id') + 1];
process.stdout.write(JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType: 'polyforge.bg-task', id: 'e', parentId: null,
  data: { id: ${JSON.stringify(taskId)}, sessionId, command: 'sleep 30', status: 'running', startedAt: 1796122475000 } } }) + '\\n');`);
  const noExtensions: NonNullable<Parameters<typeof createPiAdapter>[1]> = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({
    password, origin, state: input.stateDir, workspace: input.cwd, host: origin.hostname, port: 0, pf: '/nonexistent/pf',
  }, { pi: createPiAdapter(undefined, noExtensions), claude: { available: async () => true, start: async () => { throw new Error('Not used'); } } });
  later(t, () => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  origin.port = String((station.server.address() as { port: number }).port);
  const signal = AbortSignal.timeout(8_000);
  let cookie = '';
  const send = (path: string, body?: unknown) => fetch(new URL(path, origin), { signal, method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = await send('/api/web-auth', { password });
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const { sessionId } = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: input.cwd })).json() as { sessionId: string };
  const { sessionId: claudeSession } = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd: input.cwd })).json() as { sessionId: string };
  const route = (id: string, task: string, part: string) => `/api/sessions/${id}/background/${task}/${part}`;

  // What the extension keeps on disk: the command's log and record (a real process to stop), a sub-agent's session.
  const root = join(dir, 'home', '.pi', 'agent', 'polyforge');
  const taskDir = join(root, 'bg-tasks', sessionId, taskId);
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'log'), 'building…\nok\n');
  const { spawn } = await import('node:child_process');
  const sleeper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  // A failing assertion leaves it to the after hook, which must not wait for it.
  sleeper.unref();
  later(t, () => sleeper.kill('SIGKILL'));
  await once(sleeper, 'spawn');
  const stat = await readFile(`/proc/${sleeper.pid}/stat`, 'utf8');
  await writeFile(join(taskDir, 'task.json'), JSON.stringify({ id: taskId, sessionId, status: 'running', wrapperPid: sleeper.pid,
    wrapperStart: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) }));
  const agentDir = join(root, 'subagents', sessionId, agentId);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, `2026-12-01T10-54-35-755Z_${agentId}.jsonl`), [
    { type: 'session', version: 3, id: agentId },
    { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'scan the repo' } },
    { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'found 3 callers' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');

  // Nothing runs yet: a stop is refused, as a write that changed nothing.
  const early = await send(route(sessionId, taskId, 'stop'), {});
  assert.equal(early.status, 409);
  assert.deepEqual(await early.json(), { error: '任务已经结束，无需停止。', ok: false, outcome: 'refused' });
  assert.equal((await send(`/api/agent/${sessionId}`, { type: 'resume' })).status, 200);

  const response = await send('/api/stream');
  assert.ok(response.body);
  const stream = sse(response.body);
  try {
    const { id } = (await stream.next()).value as { id: string };
    (await send(`/api/stream/${id}/watch`, { channel: 'pi', session: sessionId })).body?.cancel();
    const frames: Record<string, unknown>[] = [];
    for await (const value of stream) {
      const frame = value as { channel?: string; event: Record<string, unknown> };
      if (frame.channel !== 'pi') continue;
      frames.push(frame.event);
      if (frame.event.type === 'background_task') break;
    }
    // A watch that joins later gets the running work first.
    assert.deepEqual(frames.at(-1), { type: 'background_task', taskId, kind: 'bash', label: 'sleep 30', status: 'running',
      startedAt: 1796122475000, detail: 'output' });
  } finally {
    await stream.return(undefined);
  }
  assert.deepEqual(await (await send(`${route(sessionId, taskId, 'output')}?maxBytes=8192`)).json(),
    { text: 'building…\nok\n', startByte: 0, endByte: 15, totalBytes: 15 });
  assert.deepEqual(await (await send(`${route(sessionId, taskId, 'output')}?maxBytes=4&before=11`)).json(),
    { text: 'g…', startByte: 7, endByte: 11, totalBytes: 15 });
  const transcript = await (await send(`${route(sessionId, agentId, 'transcript')}?tail=100`)).json();
  assert.deepEqual(transcript, { agentId, context: { hasMore: false, messages: [
    { role: 'user', content: [{ type: 'text', text: 'scan the repo' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'found 3 callers' }] },
  ] } });
  for (const [path, status] of [[`${route(sessionId, taskId, 'output')}?maxBytes=9000`, 400], [`${route(sessionId, taskId, 'output')}?before=-1`, 400],
    // A Claude session's output is its live runtime's (claude-background.test.ts): none runs here.
    [route(sessionId, '..', 'output'), 404], [route(sessionId, randomUUID(), 'transcript'), 404], [route(claudeSession, taskId, 'output'), 409]] as const) {
    const reply = await send(path);
    assert.equal(reply.status, status, path);
    await reply.body?.cancel();
  }
  const exited = once(sleeper, 'exit');
  const stopped = await send(route(sessionId, taskId, 'stop'), {});
  assert.deepEqual([stopped.status, await stopped.json()], [200, { ok: true }]);
  assert.deepEqual(await exited, [null, 'SIGTERM']);
});

test('a watch on the page event stream subscribes and only a POST prompt starts Pi RPC', { timeout: 5_000 }, async t => {
  const { input } = await fixture(t);
  let starts = 0;
  const counted = { ...pi, start: (...args: Parameters<typeof pi.start>) => { starts++; return pi.start(...args); } };
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({
    password, origin, state: input.stateDir, workspace: input.cwd, host: origin.hostname, port: 0, pf: '/nonexistent/pf',
  }, { pi: counted, claude: { available: async () => false, start: async () => { throw new Error('Not used'); } } });
  later(t, () => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  origin.port = String(address.port);
  const signal = AbortSignal.timeout(3_500);
  let cookie = '';
  const post = (path: string, body: unknown) => fetch(new URL(path, origin), {
    signal, method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });
  const login = await post('/api/web-auth', { password });
  assert.equal(login.status, 200);
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const created = await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: input.cwd });
  assert.equal(created.status, 200);
  const { sessionId } = await created.json() as { sessionId: string };
  const route = `/api/agent/${sessionId}`;
  const response = await fetch(new URL('/api/stream', origin), { signal, headers: { cookie } });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const stream = sse(response.body);
  try {
    const { id } = (await stream.next()).value as { id: string };
    const watched = await post(`/api/stream/${id}/watch`, { channel: 'pi', session: sessionId });
    assert.equal(watched.status, 200);
    await watched.body?.cancel();
    const hello = (await stream.next()).value as { channel: string; event: Record<string, unknown> };
    assert.deepEqual(hello, { channel: 'pi', event: { type: 'connected', sessionId, isStreaming: false, epoch: hello.event.epoch, seq: 0, resumed: false } });
    assert.equal(starts, 0);
    // Before any native start has checked this Pi, the Harness page's read (repeated on entering the page and on focus)
    // says the check is still to come; Settings itself carries no such state.
    const before = await fetch(new URL('/api/settings', origin), { signal, headers: { cookie } });
    assert.equal(Object.hasOwn(await before.json() as object, 'piExtensions'), false);
    const harnessesBefore = await fetch(new URL('/api/harnesses', origin), { signal, headers: { cookie } });
    assert.deepEqual(((await harnessesBefore.json()) as { piExtensions?: unknown }).piExtensions, { state: 'pending' });
    const text = '你好\u2028Pi';
    const submitted = await post(route, { type: 'prompt', message: text });
    assert.equal(submitted.status, 200);
    await submitted.body?.cancel();
    const events: Record<string, unknown>[] = [];
    for await (const value of stream) {
      const frame = value as { channel?: string; event: Record<string, unknown> };
      if (frame.channel !== 'pi') continue;
      const event = frame.event;
      events.push(event);
      if (event.type === 'prompt_done') break;
    }
    assert.equal(starts, 1);
    // The host names the history row it recorded the message under (host.ts stamp).
    const echo = events.find(event => event.type === 'message_end')?.message as Record<string, unknown> | undefined;
    assert.deepEqual(echo, { role: 'user', content: text, entryId: echo?.entryId });
    assert.match(String(echo?.entryId), /^[0-9a-f-]{36}$/);
    assert.equal(events.at(-1)?.type, 'prompt_done');
    // The fixture cannot pass the Bundle extensions' self-check; once a start has run it, the Harness page's read says so
    // at once: its line changes without a page reload.
    const harnesses = await fetch(new URL('/api/harnesses', origin), { signal, headers: { cookie } });
    assert.equal(harnesses.status, 200);
    const { piExtensions } = (await harnesses.json()) as { piExtensions?: { state: string; reason?: string } };
    assert.equal(piExtensions?.state, 'degraded');
    assert.ok(piExtensions?.reason, JSON.stringify(piExtensions));
  } finally {
    await stream.return(undefined);
  }
});
