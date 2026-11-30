import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { sse } from '../../../client/src/shared/wire.ts';
import { createStation } from '../station.ts';
import { pi } from './pi.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-fixture-'));
  const binary = join(dir, 'pi');
  await copyFile(new URL('./fixtures/pi.mjs', import.meta.url), `${binary}.mjs`);
  await chmod(`${binary}.mjs`, 0o700);
  const old = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries({
    PF_STATION_PI: `${binary}.mjs`, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret',
  })) {
    old.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(async () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const cwd = join(dir, 'work');
  const stateDir = join(dir, 'state');
  await mkdir(cwd);
  await mkdir(stateDir);
  const events: Record<string, unknown>[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const input = { id: randomUUID(), cwd, stateDir, onEvent: (event: Record<string, unknown>) => events.push(event), onExit: exit.resolve };
  return { dir, events, exit: exit.promise, input };
}

test('without a permission profile Pi runs natively: skills load, the shell tool is on, config directory variables stay out', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  const env = { PF_STATION_PI_FIXTURE_ARGS: log, PI_CODING_AGENT_DIR: join(dir, 'stale agent'), CLAUDE_CONFIG_DIR: join(dir, 'stale claude') };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runtime = await pi.start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  const launches = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(launches, [{ args: ['--mode', 'rpc', '--session-dir', input.stateDir, '--session-id', input.id,
    '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates', '--tools', 'read,bash,grep,find,ls,edit,write,ask_question'],
  configDirs: [] }]);
});

test('accepts a split UTF-8/CRLF stream, ignores unmatched responses, and settles a fast prompt once', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  assert.equal(await pi.available(), true);
  const runtime = await pi.start(input);
  t.after(() => runtime.close());
  assert.deepEqual(events, []);
  const prompt = '你好\u2028pi';
  await runtime.prompt(prompt);
  assert.deepEqual(events, [
    { type: 'agent_start' },
    { type: 'message_end', message: { role: 'user', content: prompt } },
    { type: 'agent_end' },
    { type: 'agent_settled', aborted: false },
    { type: 'prompt_done' },
  ]);
  runtime.close();
  runtime.close();
  assert.equal(await exit, undefined);
});

test('preserves native Pi execution order, IDs and error flags while bounding results', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  t.after(() => runtime.close());
  await runtime.prompt('tool sequence');

  const toolEvents = events.filter(event => String(event.type).startsWith('tool_execution_'));
  assert.deepEqual(toolEvents.map(event => [event.type, event.toolCallId, event.toolName, event.isError]), [
    ['tool_execution_start', 'pi-read-1', 'read', undefined],
    ['tool_execution_start', 'pi-read-2', 'read', undefined],
    ['tool_execution_update', 'pi-read-1', 'read', undefined],
    ['tool_execution_end', 'pi-read-2', 'read', true],
    ['tool_execution_end', 'pi-read-1', 'read', false],
    ['tool_execution_start', 'pi-incomplete', 'grep', undefined],
  ]);
  assert.deepEqual(toolEvents[0].args, { path: 'fixture-a.txt' });
  assert.deepEqual(toolEvents[3].result, { content: [{ type: 'text', text: 'not found' }] });
  for (const value of [toolEvents[2].partialResult, toolEvents[4].result]) {
    assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 8192);
    const { content: [{ text }] } = value as { content: [{ text: string }] };
    assert.ok(text.startsWith('🧰\n"') && text.endsWith('[tool output truncated]') && text.isWellFormed());
  }
  assert.deepEqual(events.slice(-2), [{ type: 'agent_settled', aborted: true }, { type: 'prompt_done', aborted: true }]);
});

test('forwards an applied edit patch, builds a write patch and reports context usage after a settled run', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  t.after(() => runtime.close());
  await runtime.prompt('edit sequence');
  const ends = events.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(ends.map(event => [event.toolCallId, event.diff]), [
    ['pi-edit-1', '--- notes.md\n+++ notes.md\n@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line\n'],
    ['pi-write-1', '@@\n+first\n+second'],
    ['pi-write-2', undefined],
  ]);
  // Pi omits contextUsage before a model has answered, so the first settlement reports nothing.
  await runtime.prompt('report usage');
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.type === 'context_usage') && Date.now() < deadline) await setImmediate();
  assert.deepEqual(events.filter(event => event.type === 'context_usage'), [{ type: 'context_usage', usedTokens: 4321, contextWindow: 200000 }]);
});

test('reports a rejected prompt without mistaking it for a run', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  t.after(() => runtime.close());
  await assert.rejects(runtime.prompt('refuse'), /fixture prompt refused/);
  assert.deepEqual(events, [
    { type: 'prompt_error', errorMessage: 'fixture prompt refused' },
    { type: 'prompt_done' },
  ]);
  runtime.close();
  assert.equal(await exit, undefined);
});

test('correlates concurrent delivery responses and leaves the prompt running after a refusal', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const queued = Promise.withResolvers<void>();
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'queue_update') queued.resolve();
  } });
  t.after(() => runtime.close());
  await assert.rejects(runtime.deliver!('steering', 'steer'), /not running/);
  await runtime.prompt('hold before agent_start');
  let acknowledged = false;
  const steer = runtime.deliver!('steering', 'steer', [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]);
  void steer.then(() => { acknowledged = true; }, () => undefined);
  await queued.promise;
  await setImmediate();
  assert.equal(acknowledged, false);
  const followUp = runtime.deliver!('refused follow-up', 'followUp');
  await Promise.all([steer, assert.rejects(followUp, /fixture follow-up refused/)]);
  assert.deepEqual(events, [{ type: 'queue_update', steering: ['steering'], followUp: [] }]);
  await assert.rejects(runtime.prompt('duplicate'), /busy/);
  await runtime.abort();
  assert.deepEqual(events.slice(-2), [{ type: 'agent_settled', aborted: true }, { type: 'prompt_done', aborted: true }]);
});

test('does not assign a completed native run to a prompt submitted from its settlement listener', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const next = Promise.withResolvers<void>();
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'agent_settled' && event.aborted === false) {
      void runtime.prompt('hold before agent_start').then(next.resolve, next.reject);
    }
  } });
  t.after(() => runtime.close());
  await runtime.prompt('handled before native run');
  await next.promise;
  assert.deepEqual(events.map(event => event.type), ['prompt_done', 'agent_start', 'agent_end', 'agent_settled']);
  await assert.rejects(runtime.prompt('duplicate'), /busy/);
  await runtime.abort();
  assert.deepEqual(events.filter(event => event.type === 'prompt_done'), [
    { type: 'prompt_done' }, { type: 'prompt_done', aborted: true },
  ]);
});

test('preserves a normal settlement when abort races a pending prompt response', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  let stop: Promise<void> | undefined;
  const runtime = await pi.start({ ...input, onEvent(event) {
    input.onEvent(event);
    if (event.type === 'agent_start') stop = runtime.abort();
  } });
  t.after(() => runtime.close());
  await runtime.prompt('settle normally before abort');
  assert.ok(stop);
  await stop;
  assert.deepEqual(events.filter(event => event.type === 'prompt_done'), [{ type: 'prompt_done' }]);
});

test('rejects a wrong native state directory and a missing executable', { timeout: 5_000 }, async t => {
  const { dir, input } = await fixture(t);
  const wrong = join(dir, 'wrong');
  await mkdir(wrong);
  await assert.rejects(pi.start({ ...input, cwd: wrong }), /different session or session directory/);
  process.env.PF_STATION_PI = join(dir, 'absent');
  assert.equal(await pi.available(), false);
  await assert.rejects(pi.start(input), /ENOENT/);
});

test('the workstation SSE route subscribes and only a POST prompt starts Pi RPC', { timeout: 5_000 }, async t => {
  const { input } = await fixture(t);
  let starts = 0;
  const counted = { ...pi, start: (...args: Parameters<typeof pi.start>) => { starts++; return pi.start(...args); } };
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({
    password, origin, state: input.stateDir, workspace: input.cwd, host: origin.hostname, port: 0, pf: '/nonexistent/pf',
  }, { pi: counted, claude: { available: async () => false, start: async () => { throw new Error('Not used'); } } });
  t.after(() => station.close());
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
  const { sessionId } = await created.json();
  const route = `/api/agent/${sessionId}`;
  const response = await fetch(new URL(`${route}/events`, origin), { signal, headers: { cookie } });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const stream = sse(response.body);
  try {
    assert.deepEqual((await stream.next()).value, { type: 'connected', sessionId, isStreaming: false });
    assert.equal(starts, 0);
    const text = '你好\u2028Pi';
    const submitted = await post(route, { type: 'prompt', message: text });
    assert.equal(submitted.status, 200);
    await submitted.body?.cancel();
    const events: Record<string, unknown>[] = [];
    for await (const value of stream) {
      const event = value as Record<string, unknown>;
      events.push(event);
      if (event.type === 'prompt_done') break;
    }
    assert.equal(starts, 1);
    assert.deepEqual(events.find(event => event.type === 'message_end')?.message, { role: 'user', content: text });
    assert.equal(events.at(-1)?.type, 'prompt_done');
  } finally {
    await stream.return(undefined);
  }
});

for (const { prompt, error } of [
  { prompt: 'exit', error: /Pi RPC exited \(11\): fixture child failed/ },
  { prompt: 'malformed', error: /invalid JSONL/ },
]) {
  test(`rejects a pending prompt on child failure (${prompt})`, { timeout: 5_000 }, async t => {
    const { events, exit, input } = await fixture(t);
    const runtime = await pi.start(input);
    t.after(() => runtime.close());
    await assert.rejects(runtime.prompt(prompt), error);
    assert.match((await exit)?.message ?? '', error);
    assert.deepEqual(events, []);
    await assert.rejects(runtime.prompt('unreachable'), /closed/);
  });
}
