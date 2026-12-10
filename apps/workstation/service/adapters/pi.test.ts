import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compilePiSession, normalize, presets } from '@polyforge/harness/access';
import { sse } from '../../../client/src/shared/wire.ts';
import { createStation } from '../station.ts';
import { projectNotice } from '../store.ts';
import type { PiExtensions } from '../pi-extensions.ts';
import { later } from '../test/fixtures/teardown.ts';
import { createPiAdapter, pi } from './pi.ts';
import { SESSION_RULES } from './session-rules.ts';
import { DeliveryRefused } from './types.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-rpc-fixture-'));
  const binary = join(dir, 'pi');
  await copyFile(new URL('./fixtures/pi.mjs', import.meta.url), `${binary}.mjs`);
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

test('without a permission profile Pi runs natively: skills load, the shell tool is on, config directory variables stay out', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  const env = { PF_STATION_PI_FIXTURE_ARGS: log, PI_CODING_AGENT_DIR: join(dir, 'stale agent'), CLAUDE_CONFIG_DIR: join(dir, 'stale claude') };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runtime = await pi.start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  const launches = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  // The fixture cannot pass the Bundle extensions' self-check, so the session goes without them.
  assert.deepEqual(launches, [{ args: ['--mode', 'rpc', '--session-dir', input.stateDir, '--session-id', input.id,
    '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates', '--tools', 'read,bash,grep,find,ls,edit,write,ask_question',
    // The host's session rules (session-rules.ts, FILELINK2): the one text Claude's native start appends too.
    '--append-system-prompt', SESSION_RULES],
  configDirs: [] }]);
});

test('端口 (PORTS): a native Pi carries its session id in PF_STATION_SESSION for what its tools start', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const marker = join(dir, 'marker.txt');
  const old = process.env.PF_STATION_PI_FIXTURE_MARKER;
  process.env.PF_STATION_PI_FIXTURE_MARKER = marker;
  later(t, () => {
    if (old === undefined) delete process.env.PF_STATION_PI_FIXTURE_MARKER;
    else process.env.PF_STATION_PI_FIXTURE_MARKER = old;
  });
  const runtime = await pi.start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').at(-1), input.id);
});

test('Pi runs on the node PATH finds (the owner\'s), never the station\'s own; its tools see mise\'s shims first and mise\'s own directories', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  // The owner's node first on PATH (a link to an nvm Node, say), which marks what it runs, and the image's mise variables.
  const shimmed = join(dir, 'other-node');
  await mkdir(shimmed);
  await writeFile(join(shimmed, 'node'), `#!/bin/sh\nPF_TEST_OWNER_NODE=1 exec ${process.execPath} "$@"\n`, { mode: 0o700 });
  const data = join(dir, 'mise data');
  const env = { PATH: `${shimmed}:${process.env.PATH}`, MISE_DATA_DIR: data, MISE_CONFIG_DIR: join(dir, 'mise config'),
    XDG_CONFIG_HOME: join(dir, 'pf config'), PF_STATION_WORKSPACE: join(dir, 'work space') };
  // An image sets all four MISE_*_DIR (kiri/base/Containerfile); this test names two and leaves the others to HOME.
  const unset = ['MISE_CACHE_DIR', 'MISE_STATE_DIR', 'MISE_TRUSTED_CONFIG_PATHS'];
  const old = [...Object.keys(env), ...unset].map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  for (const key of unset) delete process.env[key];
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const launches = await wrappedFixture(dir, `appendFileSync(${JSON.stringify(join(dir, 'runtime.jsonl'))}, JSON.stringify({
  owner: process.env.PF_TEST_OWNER_NODE, PATH: process.env.PATH, MISE_DATA_DIR: process.env.MISE_DATA_DIR,
  MISE_CONFIG_DIR: process.env.MISE_CONFIG_DIR, MISE_CACHE_DIR: process.env.MISE_CACHE_DIR, MISE_STATE_DIR: process.env.MISE_STATE_DIR,
  MISE_TRUSTED_CONFIG_PATHS: process.env.MISE_TRUSTED_CONFIG_PATHS, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }) + '\\n');`);
  // No extension self-check: the session's own launch is the only one.
  const runtime = await createPiAdapter(undefined, { launch: async () => undefined, startFailed: async () => false,
    status: async () => ({ state: 'enabled' }) }).start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.equal((await launches()).length, 1);
  const [seen] = (await readFile(join(dir, 'runtime.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(seen.owner, '1');
  assert.equal(seen.PATH, `${join(data, 'shims')}:${process.env.PATH}`);
  // mise's directories stay where the image put them, not under pf's XDG_CONFIG_HOME.
  const home = process.env.HOME!;
  assert.deepEqual([seen.MISE_DATA_DIR, seen.MISE_CONFIG_DIR, seen.MISE_CACHE_DIR, seen.MISE_STATE_DIR],
    [data, join(dir, 'mise config'), join(home, '.cache', 'mise'), join(home, '.local', 'state', 'mise')]);
  // mise trusts the workspaces' own .mise.toml (no `mise trust` prompt in a tool call).
  assert.equal(seen.MISE_TRUSTED_CONFIG_PATHS, join(dir, 'work space'));
  // `pf` in the session starts from Node's compile cache: the default Cell's, which the station's step agents use too.
  assert.equal(seen.NODE_COMPILE_CACHE, join(dir, 'pf data', 'cells', 'default', 'node-compile-cache'));
});

const extensionArgs = ['-e', '/bundle/station/pi-extensions/bg-tasks/index.ts', '-e', '/bundle/station/pi-extensions/subagents/index.ts'];
const nativeArgs = (input: { id: string; stateDir: string }, tools: string, extensions: string[] = []) => ['--mode', 'rpc',
  '--session-dir', input.stateDir, '--session-id', input.id, '--offline', '--no-approve', '--no-mcp', '--no-prompt-templates',
  '--tools', tools, '--append-system-prompt', SESSION_RULES, ...extensions];
const baseTools = 'read,bash,grep,find,ls,edit,write,ask_question';

/** Extensions that passed their self-check; `startFailed` records what the adapter reports. */
function checkedExtensions(failed: unknown[] = [], ours = true): PiExtensions {
  return {
    launch: async () => ({ args: extensionArgs, tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent'] }),
    startFailed: async (_binary, error) => { failed.push(error); return ours; },
    status: async () => ({ state: 'enabled' }),
  };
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
await import(${JSON.stringify(new URL('./fixtures/pi.mjs', import.meta.url).href)});
`, { mode: 0o700 });
  // fixture() restores both.
  Object.assign(process.env, { PF_STATION_PI: wrapper, PF_STATION_PI_FIXTURE_ARGS: log });
  return async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[]);
}

test('设置 › Harness › 环境变量: a Pi the host starts carries the owner\'s variables over the station\'s own', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const old = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://station-proxy.example.test:1';
  later(t, () => {
    if (old === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = old;
  });
  const seenLog = join(dir, 'variables.jsonl');
  const launches = await wrappedFixture(dir, `appendFileSync(${JSON.stringify(seenLog)}, JSON.stringify({
  HTTPS_PROXY: process.env.HTTPS_PROXY, OWN_FLAG: process.env.OWN_FLAG }) + '\\n');`);
  // Read at each start: a change saved in Settings reaches the next Pi.
  let variables: Record<string, string> = { OWN_FLAG: 'first' };
  const adapter = createPiAdapter(undefined, { launch: async () => undefined, startFailed: async () => false,
    status: async () => ({ state: 'enabled' }) }, undefined, () => ({ ...variables, HTTPS_PROXY: 'http://owner-proxy.example.test:3128' }));
  const first = await adapter.start(input);
  first.close();
  assert.equal(await exit, undefined);
  variables = { OWN_FLAG: 'second' };
  const second = await adapter.start({ ...input, onExit: () => {} });
  second.close();
  await setImmediate();
  assert.equal((await launches()).length >= 1, true);
  const seen = (await readFile(seenLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(seen[0], { HTTPS_PROXY: 'http://owner-proxy.example.test:3128', OWN_FLAG: 'first' });
  assert.equal(seen[1]?.OWN_FLAG, 'second');
});

test('a native session loads the checked Bundle extensions with -e, allows their tools and keeps their handshakes out of its events', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  // Each extension announces itself from session_start, before Pi reads its first command.
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) for (const polyforgeExtension of ['bg-tasks', 'subagents']) {
  process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: polyforgeExtension, method: 'notify',
    message: JSON.stringify({ polyforgeExtension, protocol: 1, version: '0.3.0' }) }) + '\\n');
}`);
  const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
  await runtime.prompt('hello');
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'message_end', 'agent_end', 'agent_settled', 'prompt_done']);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, extensionArgs)]);
});

test('Settings learns the extensions\' state from the adapter, for the Pi it would start', async () => {
  const asked: string[] = [];
  const extensions: PiExtensions = { ...checkedExtensions(),
    status: async binary => { asked.push(binary); return { state: 'degraded', reason: 'fixture' }; } };
  assert.deepEqual(await createPiAdapter(() => '/fixture/pi', extensions).extensionStatus?.(), { state: 'degraded', reason: 'fixture' });
  assert.equal(await createPiAdapter(() => undefined, extensions).extensionStatus?.(), undefined);
  assert.deepEqual(asked, ['/fixture/pi']);
});

test('a session with a permission profile never asks for the Bundle extensions', { timeout: 5_000 }, async t => {
  const { input } = await fixture(t);
  const asked: string[] = [];
  const extensions: PiExtensions = { ...checkedExtensions(), launch: async binary => { asked.push(binary); return undefined; } };
  // The fixture has no restricted configuration, so readiness fails; the extensions are not consulted on the way.
  await assert.rejects(createPiAdapter(undefined, extensions).start({ ...input, access: presets['read-only'] }));
  assert.deepEqual(asked, []);
});

/** Lines the wrapped fixture writes before it starts, as Pi would forward them. */
const emit = (...events: object[]) => events.map(event => `process.stdout.write(${JSON.stringify(JSON.stringify(event))} + '\\n');`).join('\n');
const customEntry = (customType: string, data: Record<string, unknown>) => ({ type: 'entry_appended', entry: { type: 'custom', customType, data, id: 'e', parentId: null } });

test('the extensions\' entries become background tasks, and a foreground Agent\'s progress becomes its sub-agent', { timeout: 5_000 }, async t => {
  const { dir, events, input } = await fixture(t);
  const details = (status: string, background = false) => ({ kind: 'polyforge-subagent', agentId: 'agent-1', subagentType: 'explore',
    description: 'Scan the repo', background, status, toolCount: 1, tools: [{ name: 'read', status: 'success' }], startedAt: 1796122475000 });
  const call = { toolCallId: 'call-agent', toolName: 'Agent' };
  await wrappedFixture(dir, emit(
    customEntry('polyforge.bg-task', { id: 'task-1', command: 'npm test', status: 'running', startedAt: 1796122475000, toolCallId: 'call-bg',
      logPath: '/home/x/log', wrapperPid: 4242, wrapperStart: 1 }),
    customEntry('polyforge.subagent', { agentId: 'agent-2', description: 'Find callers', status: 'interrupted', startedAt: 1796122475000 }),
    customEntry('other.extension', { id: 'kept', status: 'running' }),
    { type: 'tool_execution_start', ...call, args: { description: 'Scan the repo', prompt: 'scan' } },
    { type: 'tool_execution_update', ...call, partialResult: { content: [{ type: 'text', text: 'reading' }], details: details('running') } },
    { type: 'tool_execution_update', toolCallId: 'call-bg-agent', toolName: 'Agent', partialResult: { content: [], details: details('running', true) } },
    { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }], details: details('completed') } },
  ));
  const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
  later(t, () => runtime.close());
  const shape = (event: Record<string, unknown>) => event.type === 'subagent_update'
    ? `subagent_update:${(event.agent as { status: string }).status}` : String(event.type);
  // The final sub-agent state precedes the call's end, whose bounded result has lost the details.
  assert.deepEqual(events.map(shape), ['background_task', 'background_task', 'tool_execution_start',
    'tool_execution_update', 'subagent_update:running', 'tool_execution_update', 'subagent_update:completed', 'tool_execution_end']);
  assert.deepEqual(events.slice(0, 2), [
    { type: 'background_task', status: 'running', toolCallId: 'call-bg', startedAt: 1796122475000, taskId: 'task-1', kind: 'bash',
      label: 'npm test', detail: 'output' },
    { type: 'background_task', status: 'failed', startedAt: 1796122475000, taskId: 'agent-2', kind: 'agent', label: 'Find callers',
      detail: 'transcript' },
  ]);
  assert.deepEqual(events[4], { type: 'subagent_update', ...call, agent: details('running') });
  assert.equal(runtime.permissionsBusy?.(), true);
});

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
  const noExtensions: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'pending' }) };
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

test('running background commands and sub-agents of the extensions hold the session against a retiring change', { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t);
  // The entries the extensions append on each status change, as Pi forwards them.
  const entry = (customType: string, data: Record<string, unknown>) =>
    JSON.stringify({ type: 'entry_appended', entry: { type: 'custom', customType, data, id: 'e', parentId: null } });
  const bg = (status: string, id = 'task-1') => entry('polyforge.bg-task', { id, status, command: 'npm test' });
  const agent = (status: string) => entry('polyforge.subagent', { agentId: 'task-1', status, description: 'Scan the repo' });
  for (const [lines, busy] of [
    [[bg('running')], true],
    [[bg('running'), bg('succeeded')], false],
    [[agent('running')], true],
    [[agent('running'), agent('completed')], false],
    // An interrupted record from an earlier process, and entries of other kinds, hold nothing.
    [[bg('interrupted', 'task-2'), entry('polyforge.other', { id: 'task-3', status: 'running' })], false],
    // A command and a sub-agent are tracked apart, even under one id.
    [[bg('running'), agent('running'), bg('stopped')], true],
  ] as const) {
    await wrappedFixture(dir, lines.map(line => `process.stdout.write(${JSON.stringify(line)} + '\\n');`).join('\n'));
    const runtime = await createPiAdapter(undefined, checkedExtensions()).start(input);
    assert.equal(runtime.permissionsBusy?.(), busy, lines.join('\n'));
    runtime.close();
  }
});

const policyPath = '/bundle/station/pi-extensions/policy/index.ts';
/**
 * A wrapped fixture whose policy extension (`-e policyPath`) proves itself from session_start as the real one does:
 * the nonce and policy it was given, the --tools it got (`tamper` changes one field first); it logs the policy env.
 */
async function policyFixture(dir: string, tamper = '') {
  const envLog = join(dir, 'policy-env.jsonl');
  const launches = await wrappedFixture(dir, `import { createHash } from 'node:crypto';
appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ policy: process.env.PF_PI_POLICY ?? null, nonce: process.env.PF_PI_POLICY_NONCE ?? null }) + '\\n');
if (args.includes(${JSON.stringify(policyPath)})) {
  const proof = { polyforgeExtension: 'policy', nonce: process.env.PF_PI_POLICY_NONCE,
    digest: createHash('sha256').update(process.env.PF_PI_POLICY).digest('hex'), tools: args[args.indexOf('--tools') + 1].split(','), hasUI: true };
  ${tamper}
  process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'proof', method: 'notify', message: JSON.stringify(proof) }) + '\\n');
}`);
  const envs = async () => (await readFile(envLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { policy: string | null; nonce: string | null });
  return { launches, envs };
}

test('a soft point runs the native Pi under the policy extension: compiled tools, -e policy last, the policy in its environment; the proof makes the point current', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const { launches, envs } = await policyFixture(dir);
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start({ ...input, access: presets.guard });
  assert.deepEqual(runtime.access?.(), presets.guard);
  await runtime.prompt('hello');
  // the proof is the host's, never the page's
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'message_end', 'agent_end', 'agent_settled', 'prompt_done']);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, [...extensionArgs, '-e', policyPath])]);
  const [env] = await envs();
  assert.equal(env!.policy, JSON.stringify(compilePiSession(presets.guard, { cwd: input.cwd, readOnlyTools: ['bg_status', 'bg_output'] }).policy));
  assert.match(env!.nonce!, /^[0-9a-f-]{36}$/);
});

test('a soft point starts in a directory whose name holds parentheses or brackets: its write root is that path', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { envs } = await policyFixture(dir);
  const cwd = join(dir, 'demo (2) [x]');
  await mkdir(cwd);
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start({ ...input, cwd, access: presets.guard });
  assert.deepEqual(runtime.access?.(), presets.guard);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(JSON.parse((await envs())[0]!.policy!).writeRoots, [cwd]);
});

test('a read-only soft point leaves edit and write out of --tools; without the Bundle extensions only the policy is loaded', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { launches } = await policyFixture(dir);
  const none: PiExtensions = { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'enabled' }) };
  const access = normalize({ ...presets['allow-all'], files: 'read-only' });
  const runtime = await createPiAdapter(undefined, none, policyPath).start({ ...input, access });
  assert.deepEqual(runtime.access?.(), access);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, 'read,bash,grep,find,ls,ask_question', ['-e', policyPath])]);
});

test('a soft start without the policy\'s proof, or with a wrong one, fails: no session runs unproven', { timeout: 10_000 }, async t => {
  const { dir, input } = await fixture(t);
  for (const tamper of ['proof.nonce = "other";', 'proof.digest = "0".repeat(64);', 'proof.tools.push("web_fetch");', 'proof.hasUI = false;',
    'proof.polyforgeExtension = "bg-tasks";']) {
    const { launches } = await policyFixture(dir, tamper);
    const before = (await launches().catch(() => [])).length;
    await assert.rejects(createPiAdapter(undefined, checkedExtensions(), policyPath).start({ ...input, access: presets.ask }),
      /Pi did not prove the session's access policy/, tamper);
    assert.equal((await launches()).length, before + 1, tamper);
  }
});

test('a soft start that dies loading the policy or a Bundle extension is the session\'s failure: never a start without the policy', { timeout: 5_000 }, async t => {
  const { dir, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) {
  appendFileSync(log, JSON.stringify({ args }) + '\\n');
  process.stderr.write('Error: Failed to load extension "' + args[args.lastIndexOf('-e') + 1] + '": boom\\n');
  process.exit(1);
}`);
  const failed: unknown[] = [];
  await assert.rejects(createPiAdapter(undefined, checkedExtensions(failed, false), policyPath).start({ ...input, access: presets.ask }),
    /Failed to load extension "\/bundle\/station\/pi-extensions\/policy\/index\.ts": boom/);
  // a Bundle extension the start died on is recorded for later starts (ours = true), and this one fails all the same
  await assert.rejects(createPiAdapter(undefined, checkedExtensions(failed, true), policyPath).start({ ...input, access: presets.ask }),
    /Failed to load extension/);
  assert.equal(failed.length, 2);
  assert.equal((await launches()).length, 2);
});

test('a policy in the station\'s own environment never reaches a Pi: only a soft launch sets it, with its own nonce', { timeout: 5_000 }, async t => {
  const { dir, exit, input } = await fixture(t);
  const { envs } = await policyFixture(dir);
  const old = [process.env.PF_PI_POLICY, process.env.PF_PI_POLICY_NONCE];
  Object.assign(process.env, { PF_PI_POLICY: '{"stale":true}', PF_PI_POLICY_NONCE: 'stale' });
  later(t, () => {
    if (old[0] === undefined) delete process.env.PF_PI_POLICY; else process.env.PF_PI_POLICY = old[0];
    if (old[1] === undefined) delete process.env.PF_PI_POLICY_NONCE; else process.env.PF_PI_POLICY_NONCE = old[1];
  });
  const runtime = await createPiAdapter(undefined, checkedExtensions(), policyPath).start(input);
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await envs(), [{ policy: null, nonce: null }]);
});

test('every soft point can start on this host; a hard one still needs the restricted Pi', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-soft-capability-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'pi');
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '1.4.0'\n`, { mode: 0o700 });
  const capability = await createPiAdapter(() => binary).accessCapability!(dir);
  for (const access of [presets['allow-all'], presets.ask, presets.guard, normalize({ ...presets['allow-all'], files: 'read-only', deny: ['push'] })]) {
    assert.equal(capability.refusal(access), undefined, JSON.stringify(access));
  }
  assert.notEqual(capability.refusal(presets.workspace), undefined);
});

test('a native start that dies loading a Bundle extension starts the same session once more without them', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const launches = await wrappedFixture(dir, `if (args.includes('-e')) {
  appendFileSync(log, JSON.stringify({ args }) + '\\n');
  process.stderr.write('Error: Failed to load extension "' + args[args.indexOf('-e') + 1] + '": boom\\n');
  process.exit(1);
}`);
  const failed: unknown[] = [];
  const runtime = await createPiAdapter(undefined, checkedExtensions(failed)).start(input);
  await runtime.prompt('hello');
  assert.equal(events.at(-1)?.type, 'prompt_done');
  runtime.close();
  assert.equal(await exit, undefined);
  assert.deepEqual(await launches(), [nativeArgs(input, `${baseTools},bg_run,bg_status,bg_output,bg_stop,Agent`, extensionArgs),
    nativeArgs(input, baseTools)]);
  assert.equal(failed.length, 1);
  assert.match((failed[0] as Error).message, /^Pi RPC exited \(1\): Error: Failed to load extension "\/bundle\/station\/pi-extensions\/bg-tasks\/index\.ts": boom$/);

  // A failure that is not the extensions' stays the start's failure.
  await assert.rejects(createPiAdapter(undefined, checkedExtensions([], false)).start(input), /Failed to load extension/);
  assert.equal((await launches()).length, 3);
});

test('accepts a split UTF-8/CRLF stream, ignores unmatched responses, and settles a fast prompt once', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  assert.equal(await pi.available(), true);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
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
  later(t, () => runtime.close());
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

test('a prompt\'s images and a tool result\'s go to the host to keep; the events carry their references, never the bytes', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const image = { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=', mimeType: 'image/png' } as const;
  const saved: unknown[] = [];
  // The host's store (history-images.ts) answers a reference for what it keeps and the bare marker for what it cannot read.
  const reference = (index: number) => ({ type: 'image', sha256: String(index).repeat(64), mimeType: 'image/png', size: 70 }) as const;
  const saveImage = (raw: unknown) => {
    saved.push(raw);
    return (raw as { mimeType: string }).mimeType === 'image/png' ? reference(saved.length) : { type: 'image' } as const;
  };
  const runtime = await pi.start({ ...input, saveImage });
  later(t, () => runtime.close());
  await runtime.prompt('image sequence', [image]);
  // The prompt's image once (its message_end), the read's two.
  assert.deepEqual(saved, [{ mimeType: 'image/png', data: image.data }, { mimeType: 'image/png', data: image.data },
    { mimeType: 'image/svg+xml', data: 'PHN2Zy8+' }]);
  const users = events.filter(event => (event.message as { role?: string } | undefined)?.role === 'user');
  assert.deepEqual(users.map(event => [event.type, (event.message as { content: unknown }).content]), [
    ['message_start', [{ type: 'text', text: 'image sequence' }, { type: 'image' }]],
    ['message_end', [{ type: 'text', text: 'image sequence' }, reference(1)]],
  ]);
  const end = events.find(event => event.type === 'tool_execution_end');
  assert.deepEqual(end?.images, [reference(2)]);
  assert.deepEqual(end?.result, { content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image' }, { type: 'image' }] });
  assert.ok(!JSON.stringify(events).includes(image.data));

  // Without the host's store (a runtime started on its own) the images stay markers, as before.
  const plain = await fixture(t);
  const bare = await pi.start(plain.input);
  later(t, () => bare.close());
  await bare.prompt('image sequence', [image]);
  const bareEnd = plain.events.find(event => event.type === 'tool_execution_end');
  assert.equal(bareEnd?.images, undefined);
  assert.deepEqual(plain.events.find(event => event.type === 'message_end')?.message,
    { role: 'user', content: [{ type: 'text', text: 'image sequence' }, { type: 'image' }] });
  assert.ok(!JSON.stringify(plain.events).includes(image.data));
});

test('forwards an applied edit patch, builds a write patch and reports context usage after a settled run', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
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
  assert.deepEqual(events.filter(event => event.type === 'context_usage'), [{ type: 'context_usage', usedTokens: 4321, contextWindow: 200000,
    stats: { model: 'fixture/pi-standard', totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 } } }]);
});

test('a reply\'s frames stay small however long it grows: text deltas as Pi sends them, a call\'s arguments as a throttled size', { timeout: 5_000 }, async t => {
  const { events, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('tool input stream');
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.type === 'agent_settled') && Date.now() < deadline) await setImmediate();
  const updates = events.filter(event => event.type === 'message_update');
  const of = (type: string) => updates.filter(event => (event.assistantMessageEvent as Record<string, unknown>).type === type);
  // Every text delta reaches the page, each as small as the first however long the reply grew (no partial message).
  const texts = of('text_delta');
  assert.equal(texts.length, 200);
  assert.equal(JSON.stringify(texts.at(-1)).length, JSON.stringify(texts[0]).length);
  // 200 deltas of a call's 20 KB arguments, written at once, are its start and its end: no frame carries the arguments.
  const calls = updates.filter(event => String((event.assistantMessageEvent as Record<string, unknown>).type).startsWith('toolcall_'));
  assert.ok(calls.length <= 3, `${calls.length} call frames`);
  assert.deepEqual(calls[0].assistantMessageEvent, { type: 'toolcall_start', contentIndex: 1, id: 'pi-stream-write', toolName: 'write' });
  assert.deepEqual(calls.at(-1)!.assistantMessageEvent, { type: 'toolcall_end', contentIndex: 1, id: 'pi-stream-write', toolName: 'write' });
  for (const frame of [...texts, ...calls]) assert.ok(JSON.stringify(frame).length < 400, `${JSON.stringify(frame).length} bytes`);
  // The call itself still starts with its arguments whole.
  assert.equal(((events.find(event => event.type === 'tool_execution_start')?.args as Record<string, string>).content).length, 20_000);
});

async function usageReports(t: TestContext, compaction: 'on' | 'off') {
  const setup = await fixture(t);
  const home = join(setup.dir, 'home');
  const env = { HOME: home, PF_STATION_PI_FIXTURE_COMPACTION: compaction };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  later(t, () => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const runtime = await pi.start(setup.input);
  later(t, () => runtime.close());
  const report = async () => {
    const before = setup.events.filter(event => event.type === 'context_usage').length;
    await runtime.prompt('report usage');
    const deadline = Date.now() + 2_000;
    let reports = setup.events.filter(event => event.type === 'context_usage');
    while (reports.length === before && Date.now() < deadline) {
      await setImmediate();
      reports = setup.events.filter(event => event.type === 'context_usage');
    }
    return (reports.at(-1)?.stats ?? {}) as Record<string, unknown>;
  };
  return { ...setup, home, report };
}

test('the auto-compaction threshold follows the reserve in Pi global settings; project compaction settings leave it out', { timeout: 5_000 }, async t => {
  const { home, input, report } = await usageReports(t, 'on');
  // No settings file: Pi's default reserve of 16384 tokens.
  assert.equal((await report()).autoCompact, 200000 - 16384);
  const settings = join(home, '.pi', 'agent', 'settings.json');
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ compaction: { reserveTokens: 20000 } }));
  assert.equal((await report()).autoCompact, 180000);
  // A model override comes first.
  await writeFile(settings, `\uFEFF${JSON.stringify({ compaction: { reserveTokens: 20000, modelOverrides: { 'fixture/pi-standard': { reserveTokens: 50000 } } } })}`);
  assert.equal((await report()).autoCompact, 150000);
  // An unreadable global file or a project file with its own compaction settings: the line stays out.
  await writeFile(settings, '{ not json');
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  await writeFile(settings, '{}');
  await mkdir(join(input.cwd, '.pi'));
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { enabled: true } }));
  const stats = await report();
  assert.equal(Object.hasOwn(stats, 'autoCompact'), false);
  assert.deepEqual(stats, { model: 'fixture/pi-standard', totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 } });
});

test('Pi reporting auto-compaction off is reported as off, unless the project has compaction settings of its own', { timeout: 5_000 }, async t => {
  const { input, report } = await usageReports(t, 'off');
  assert.equal((await report()).autoCompact, false);
  // Project settings may turn it back on: neither 「已关闭」 nor a threshold is known then.
  await mkdir(join(input.cwd, '.pi'));
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ compaction: { reserveTokens: 1000 } }));
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  // An unreadable project file is no better.
  await writeFile(join(input.cwd, '.pi', 'settings.json'), '{ not json');
  assert.equal(Object.hasOwn(await report(), 'autoCompact'), false);
  // Project settings without compaction leave Pi's switch in charge.
  await writeFile(join(input.cwd, '.pi', 'settings.json'), JSON.stringify({ defaultThinkingLevel: 'off' }));
  assert.equal((await report()).autoCompact, false);
});

test('reports a rejected prompt without mistaking it for a run', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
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
  later(t, () => runtime.close());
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
  later(t, () => runtime.close());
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
  later(t, () => runtime.close());
  await runtime.prompt('settle normally before abort');
  assert.ok(stop);
  await stop;
  assert.deepEqual(events.filter(event => event.type === 'prompt_done'), [{ type: 'prompt_done' }]);
});

test('permission profiles name the Pi versions they need instead of silently going missing', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-restricted-versions-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work');
  await mkdir(cwd);
  const capability = async (version: string) => {
    const binary = join(dir, `pi-${version.length}-${Buffer.from(version).toString('hex')}`);
    await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o700 });
    return (await createPiAdapter(() => binary).accessCapability!(cwd)).refusal(presets.workspace) ?? '';
  };
  const outside = (version: string) => `项目内隔离和只读隔离需要 Pi 1.x（不低于 1.4.0），当前 Pi ${version}。`;
  for (const version of ['1.3.9', '1.0.0', '2.0.0', '0.74.2', '1.4']) assert.equal(await capability(version), outside(version));
  assert.equal(await capability(''), outside('未报告版本'));
  // A supported version passes this gate; what follows (Landlock, models) decides the rest.
  for (const version of ['1.4.0', '1.7.0', '1.12.3']) assert.doesNotMatch(await capability(version), /需要 Pi 1\.x/);
  assert.equal((await createPiAdapter(() => undefined).accessCapability!(cwd)).refusal(presets.workspace), '需要已安装的 Pi 1.x（不低于 1.4.0）。');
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

for (const { prompt, error } of [
  { prompt: 'exit', error: /Pi RPC exited \(11\): fixture child failed/ },
  { prompt: 'malformed', error: /invalid JSONL/ },
]) {
  test(`rejects a pending prompt on child failure (${prompt})`, { timeout: 5_000 }, async t => {
    const { events, exit, input } = await fixture(t);
    const runtime = await pi.start(input);
    later(t, () => runtime.close());
    await assert.rejects(runtime.prompt(prompt), error);
    assert.match((await exit)?.message ?? '', error);
    assert.deepEqual(events, []);
    await assert.rejects(runtime.prompt('unreachable'), /closed/);
  });
}

// The composer's 「/」 palette (polyforge#286 dev.30 SLASHCMD).
test('a Pi session lists its extension commands and skills, never a prompt template', { timeout: 5_000 }, async t => {
  const { exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  assert.deepEqual(await runtime.commands!(), [
    { name: 'review', description: 'Review the working tree', source: 'extension' },
    { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
  ]);
  runtime.close();
  assert.equal(await exit, undefined);
});

test('/compact is Pi\'s manual compaction with the rest of the line as its instructions; any other slash line is a prompt', { timeout: 5_000 }, async t => {
  const { dir, events, exit, input } = await fixture(t);
  const log = join(dir, 'args.jsonl');
  process.env.PF_STATION_PI_FIXTURE_ARGS = log;
  const runtime = await pi.start(input);
  const turn = async (text: string) => {
    const from = events.length;
    await runtime.prompt(text);
    const deadline = Date.now() + 3000;
    while (!events.slice(from).some(event => event.type === 'prompt_done')) {
      if (Date.now() > deadline) assert.fail(`the turn of ${JSON.stringify(text)} did not end: ${events.slice(from).map(event => event.type).join(', ')}`);
      await setImmediate();
    }
    return events.slice(from).map(event => event.type);
  };
  // A compaction that took place leaves a notice row in the history, where a round of the turn starts (#328).
  const compactedTurn = ['agent_start', 'compaction_start', 'compaction_end', 'message_end', 'prompt_done'];
  const first = events.length;
  assert.deepEqual(await turn('/compact'), compactedTurn);
  const notice = events.slice(first).find(event => event.type === 'message_end')?.message;
  assert.deepEqual(projectNotice(notice), { role: 'notice', source: 'compaction', content: [{ type: 'text', text: '上下文已压缩' }] });
  assert.deepEqual(await turn('  /compact  保留计划\n和待办 '), compactedTurn);
  // Pi's refusal (a session too small, one already compacted) is the turn's error.
  const from = events.length;
  assert.deepEqual(await turn('/compact refuse'), ['agent_start', 'compaction_start', 'compaction_end', 'prompt_error', 'prompt_done']);
  assert.equal(events.slice(from).find(event => event.type === 'prompt_error')?.errorMessage, 'Nothing to compact (session too small)');
  // '/compacted' and '/skill:polyforge' are Pi's to read.
  assert.ok((await turn('/skill:polyforge 列出工单')).includes('agent_settled'));
  assert.ok(!(await turn('/compacted')).includes('compaction_start'));
  const compacted = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => 'compact' in row);
  assert.deepEqual(compacted, [{ compact: null }, { compact: '保留计划\n和待办' }, { compact: 'refuse' }]);
  runtime.close();
  assert.equal(await exit, undefined);
});

// SLASHFIX B2: a compaction takes no steer or follow-up (Pi is not running a turn), and says so before writing anything;
// a stop cancels it as Pi's abort does, without an error.
test('a compaction refuses a steer or follow-up by its reason, and a stop cancels it', { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('/compact hold');
  const deadline = Date.now() + 3000;
  while (!events.some(event => event.type === 'compaction_start')) {
    if (Date.now() > deadline) assert.fail(`no compaction: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  for (const mode of ['steer', 'followUp'] as const) {
    await assert.rejects(runtime.deliver!('等压缩完再说', mode),
      (error: unknown) => error instanceof DeliveryRefused && error.reason === 'pi-compacting', mode);
  }
  await runtime.abort();
  while (!events.some(event => event.type === 'prompt_done')) {
    if (Date.now() > deadline) assert.fail(`the compaction did not end: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  // Pi's stop clears its queues first (queue_update), then cancels the compaction.
  assert.deepEqual(events.map(event => event.type), ['agent_start', 'compaction_start', 'queue_update', 'compaction_end', 'prompt_done']);
  assert.equal(events.at(-1)?.aborted, true);
  // Once it ended, a steer is refused as any steer between turns is, no longer as a compaction's.
  await assert.rejects(runtime.deliver!('idle', 'steer'), (error: unknown) => !(error instanceof DeliveryRefused) && /not running/.test(String(error)));
  runtime.close();
  assert.equal(await exit, undefined);
});

// A configure the compaction refused leaves its busy read behind; a compaction that ends without a round sends no
// agent_settled, so the unlock must come from compaction_end itself.
test("a compaction that ended without a new round leaves the session's options unlocked", { timeout: 5_000 }, async t => {
  const { events, exit, input } = await fixture(t);
  const runtime = await pi.start(input);
  later(t, () => runtime.close());
  await runtime.prompt('/compact hold');
  const deadline = Date.now() + 3000;
  while (!events.some(event => event.type === 'compaction_start')) {
    if (Date.now() > deadline) assert.fail(`no compaction: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  // The compaction still refuses the change, and the refused read leaves the session busy.
  await assert.rejects(runtime.configure!({ model: { provider: 'fixture', id: 'pi-fast' } }), /Pi session is busy/);
  assert.equal(runtime.options!().busy, true);
  // Let the compaction end normally: no stop, and no round after it.
  await writeFile(join(input.cwd, '.fixture-compact-release'), '');
  while (!events.some(event => event.type === 'prompt_done')) {
    if (Date.now() > deadline) assert.fail(`the compaction did not end: ${events.map(event => event.type).join(', ')}`);
    await setImmediate();
  }
  assert.ok(!events.some(event => event.type === 'agent_settled'), 'no round may start');
  assert.equal(runtime.options!().busy, false);
  await runtime.configure!({ model: { provider: 'fixture', id: 'pi-fast' } });
  assert.deepEqual(runtime.options!().model, { provider: 'fixture', id: 'pi-fast' });
  runtime.close();
  assert.equal(await exit, undefined);
});
