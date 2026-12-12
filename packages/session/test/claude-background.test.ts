// carries: packages/session/src/claude-background.ts packages/session/src/host.ts apps/workstation/service/station.ts packages/session/src/tool-projection.ts
// A Claude session's background work beyond the turn that started it: a background sub-agent's card told how it ended,
// its own session read from Claude's sidecar, a background command's output tail and its stop through the runtime, and
// the routes behind the host login.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { claudeBackgroundTranscript } from '../src/claude-background.ts';
import { coalesceMs, SessionHost } from '../src/host.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { SessionStore } from '../src/store.ts';

type Event = Record<string, any>;
const opts = { timeout: 30_000 };
const agentId = 'a0f1e2d3c4b5a6978';

async function root(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pf-claude-background-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(dir, 'work');
  await mkdir(workspace);
  return { dir, workspace };
}

/** A runtime whose events the test speaks; it reads task output, stops tasks and moves agents as the Claude adapter's do. */
function stubAdapter(calls: string[]) {
  let input: RuntimeInput | undefined;
  const adapter: Adapter = {
    available: async () => true,
    async start(started) {
      input = started;
      return {
        async prompt(text) {
          started.onEvent({ type: 'agent_start' });
          started.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        },
        async taskOutput(taskId) {
          calls.push(`output ${taskId}`);
          if (taskId !== 'shell-1') throw new Error(`No task ${taskId}`);
          return { output: '第二行\n', totalBytes: 9000, truncated: true };
        },
        async stopTask(taskId) {
          calls.push(`stop ${taskId}`);
          started.onEvent({ type: 'background_task', taskId, kind: 'bash', label: 'npm run serve', status: 'stopped' });
        },
        async backgroundAgent(toolCallId) {
          calls.push(`detach ${toolCallId}`);
          if (toolCallId === 'toolu_lost') throw new Error('Claude did not answer the task request');
          if (toolCallId !== 'toolu_fg') return false;
          started.onEvent({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { status: 'running', toolCount: 0, tools: [], background: true, agentId } });
          return true;
        },
        async abort() { started.onEvent({ type: 'agent_settled', aborted: true }); },
        close() {},
      };
    },
  };
  return { adapter, emit: (event: Event) => input!.onEvent(event) };
}

/** Claude's sidecar of one sub-agent beside the session's transcript, under `config`. */
async function sidecar(config: string, sessionId: string, rows: object[], meta: object | undefined = { agentType: 'general-purpose', toolUseId: 'toolu_late' }) {
  const project = join(config, 'projects', '-work');
  const dir = join(project, sessionId, 'subagents');
  await mkdir(dir, { recursive: true });
  await writeFile(join(project, `${sessionId}.jsonl`), '');
  await writeFile(join(dir, `agent-${agentId}.jsonl`), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  if (meta) await writeFile(join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta));
  return dir;
}

const sidecarRows = (sessionId: string) => {
  const base = { isSidechain: true, agentId, sessionId };
  return [
    { ...base, type: 'user', timestamp: '2026-12-06T09:00:00.000Z', message: { role: 'user', content: 'Review the night build.' } },
    { ...base, type: 'assistant', timestamp: '2026-12-06T09:00:01.000Z', message: { role: 'assistant', content: [
      { type: 'text', text: '先读日志。' }, { type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'build.log' } },
      { type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'npm test', env: { TOKEN: 'never-projected' } } }] } },
    { ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'toolu_b', content: 'exit 1', is_error: true }] } },
    { ...base, type: 'attachment', attachment: { type: 'date' } },
    { ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '复核完成：没有问题' }] } },
  ];
};

test('a background sub-agent reporting after its turn: its card is saved with how it ended, again once woken', opts, async t => {
  const { dir, workspace } = await root(t);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('claude', workspace);
  const { adapter, emit } = stubAdapter([]);
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('派一个后台复核');
  while (!events.some(event => event.type === 'message_end')) await setImmediate();
  const agent = (status: string, more = {}) => ({ type: 'subagent_update', toolCallId: 'toolu_late', toolName: 'Agent',
    agent: { status, toolCount: 0, tools: [], background: true, agentId, ...more } });
  emit({ type: 'tool_execution_start', toolCallId: 'toolu_late', toolName: 'Agent', args: { description: '夜间复核' } });
  emit(agent('running'));
  emit({ type: 'tool_execution_end', toolCallId: 'toolu_late', toolName: 'Agent', result: { content: [{ type: 'text', text: 'Async agent launched' }] }, isError: false });
  emit({ type: 'agent_settled', aborted: false });
  assert.equal(host.status().running, false);

  // Between turns: its progress and its end still reach its card.
  emit(agent('running', { toolCount: 1, tools: [{ name: 'Read', status: 'success' }] }));
  emit(agent('completed', { toolCount: 3, tools: [{ name: 'Read', status: 'success' }], result: '复核完成' }));
  // Snapshots within coalesceMs of the last one sent go out as the latest of them (host.ts publish).
  await delay(coalesceMs + 50);
  const published = events.filter(event => event.type === 'subagent_update').map(event => event.agent.status);
  assert.deepEqual(published, ['running', 'completed']);
  const toolKey = events.find(event => event.type === 'subagent_update')!.toolKey;
  assert.ok(events.filter(event => event.type === 'subagent_update').every(event => event.toolKey === toolKey));
  // The card's rows (its start, its end, its final report) all read as its last saved state.
  const saved = store.history(id, 50).messages.filter((row: any) => row.type === 'tool');
  assert.equal(saved.length, 3);
  assert.deepEqual([...new Set(saved.map((row: any) => JSON.stringify([row.toolKey, row.agent?.status, row.agent?.agentId, row.agent?.result])))],
    [JSON.stringify([toolKey, 'completed', agentId, '复核完成'])]);

  // The main agent wakes it in a later turn (Claude's SendMessage): the woken run reports on the same card and the same
  // background task, back to running, and its new end is saved.
  const woken = events.length;
  host.prompt('再看一遍');
  while (!events.slice(woken).some(event => event.type === 'message_end')) await setImmediate();
  emit({ type: 'tool_execution_start', toolCallId: 'toolu_send', toolName: 'SendMessage', args: { to: agentId } });
  emit({ type: 'background_task', taskId: agentId, kind: 'agent', label: '夜间复核', status: 'running', toolCallId: 'toolu_late', detail: 'transcript' });
  emit(agent('running', { toolCount: 3, tools: [{ name: 'Read', status: 'success' }] }));
  emit({ type: 'tool_execution_end', toolCallId: 'toolu_send', toolName: 'SendMessage', result: { content: [{ type: 'text', text: 'Resuming' }] }, isError: false });
  emit({ type: 'agent_settled', aborted: false });
  emit(agent('completed', { toolCount: 4, tools: [{ name: 'Read', status: 'success' }], result: '又看了一遍' }));
  emit({ type: 'background_task', taskId: agentId, kind: 'agent', label: '夜间复核', status: 'completed', toolCallId: 'toolu_late', detail: 'transcript' });
  const again = events.slice(woken);
  assert.deepEqual(again.filter(event => event.type === 'subagent_update').map(event => [event.toolKey, event.agent.status]),
    [[toolKey, 'running'], [toolKey, 'completed']]);
  assert.deepEqual(again.filter(event => event.type === 'background_task').map(event => [event.toolKey, event.status]),
    [[toolKey, 'running'], [toolKey, 'completed']]);
  const last = store.history(id, 50).messages.filter((row: any) => row.type === 'tool' && row.toolKey === toolKey).at(-1) as any;
  assert.deepEqual([last.agent.status, last.agent.result], ['completed', '又看了一遍']);
});

test('an agent woken after its runtime was replaced: its saved card found by its id, never a card of the call that woke it', opts, async t => {
  const { dir, workspace } = await root(t);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('claude', workspace);
  // An earlier runtime (a service before a restart, say) saved the agent's card with its end.
  const first = stubAdapter([]);
  const before = new SessionHost(store, store.sessions.get(id)!, first.adapter, workspace);
  const seen: Event[] = [];
  before.subscribe(event => seen.push(event));
  before.prompt('派一个后台复核');
  while (!seen.some(event => event.type === 'message_end')) await setImmediate();
  const agent = (toolCallId: string, toolName: string, status: string, more = {}) => ({ type: 'subagent_update', toolCallId, toolName,
    agent: { status, toolCount: 0, tools: [], background: true, agentId, ...more } });
  first.emit({ type: 'tool_execution_start', toolCallId: 'toolu_late', toolName: 'Agent', args: { description: '夜间复核' } });
  first.emit(agent('toolu_late', 'Agent', 'running'));
  first.emit({ type: 'tool_execution_end', toolCallId: 'toolu_late', toolName: 'Agent', result: { content: [{ type: 'text', text: 'Async agent launched' }] }, isError: false });
  first.emit({ type: 'agent_settled', aborted: false });
  first.emit(agent('toolu_late', 'Agent', 'completed', { result: '复核完成' }));
  const toolKey = seen.find(event => event.type === 'subagent_update')!.toolKey;
  before.close();

  const { adapter, emit } = stubAdapter([]);
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('再看一遍');
  while (!events.some(event => event.type === 'message_end')) await setImmediate();
  emit({ type: 'tool_execution_start', toolCallId: 'toolu_send', toolName: 'SendMessage', args: { to: agentId } });
  // The runtime knows the agent by its id only, and names the call that woke it.
  emit(agent('toolu_send', 'Agent', 'running'));
  emit({ type: 'background_task', taskId: agentId, kind: 'agent', label: '夜间复核', status: 'running', toolCallId: 'toolu_send', detail: 'transcript' });
  emit({ type: 'tool_execution_end', toolCallId: 'toolu_send', toolName: 'SendMessage', result: { content: [{ type: 'text', text: 'Resuming' }] }, isError: false });
  emit({ type: 'agent_settled', aborted: false });
  emit(agent('toolu_send', 'Agent', 'completed', { toolCount: 1, result: '又看了一遍' }));
  emit({ type: 'background_task', taskId: agentId, kind: 'agent', label: '夜间复核', status: 'completed', toolCallId: 'toolu_send', detail: 'transcript' });
  assert.deepEqual(events.filter(event => event.type === 'subagent_update').map(event => [event.toolKey, event.toolName, event.agent.status]),
    [[toolKey, 'Agent', 'running'], [toolKey, 'Agent', 'completed']]);
  assert.deepEqual(events.filter(event => event.type === 'background_task').map(event => [event.toolKey, event.status]),
    [[toolKey, 'running'], [toolKey, 'completed']]);
  const rows = store.history(id, 50).messages.filter((row: any) => row.type === 'tool') as any[];
  assert.deepEqual(rows.find(row => row.toolName === 'SendMessage')?.agent, undefined);
  assert.deepEqual([rows.filter(row => row.toolKey === toolKey).at(-1).agent.status, rows.filter(row => row.toolKey === toolKey).at(-1).agent.result],
    ['completed', '又看了一遍']);
});

test('a Claude background command: its output tail and its stop go through the live runtime; refused without one', opts, async t => {
  const { dir, workspace } = await root(t);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('claude', workspace);
  const calls: string[] = [];
  const { adapter, emit } = stubAdapter(calls);
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  await assert.rejects(host.backgroundOutput('shell-1'), { status: 409, extra: { ok: false, outcome: 'refused' } });
  await assert.rejects(host.stopBackground('shell-1'), { status: 409, extra: { ok: false, outcome: 'refused' } });
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('开服务');
  while (!events.some(event => event.type === 'message_end')) await setImmediate();
  emit({ type: 'background_task', taskId: 'shell-1', kind: 'bash', label: 'npm run serve', status: 'running', detail: 'output' });
  emit({ type: 'agent_settled', aborted: false });
  // The tail only: its bytes end at the total written.
  assert.deepEqual(await host.backgroundOutput('shell-1'), { text: '第二行\n', startByte: 9000 - 10, endByte: 9000, totalBytes: 9000 });
  await assert.rejects(host.backgroundOutput('shell-2'), { status: 502, message: /No task shell-2/ });
  await host.stopBackground('shell-1');
  assert.deepEqual(calls, ['output shell-1', 'output shell-2', 'stop shell-1']);
  assert.equal(events.findLast(event => event.type === 'background_task')?.status, 'stopped');
  assert.equal(host.runningBackground('shell-1'), undefined);
  await assert.rejects(host.stopBackground('shell-1'), { status: 409 });
});

/** Starts a foreground Agent call `toolCallId` whose agent is `id`. */
function foregroundAgent(emit: (event: Event) => void, toolCallId: string, id: string) {
  emit({ type: 'tool_execution_start', toolCallId, toolName: 'Agent', args: { description: '长任务' } });
  emit({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { status: 'running', toolCount: 0, tools: [], agentId: id } });
}

test('a Claude sub-agent running in the foreground moves to the background through the live runtime; refused otherwise', opts, async t => {
  const { dir, workspace } = await root(t);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('claude', workspace);
  const calls: string[] = [];
  const { adapter, emit } = stubAdapter(calls);
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  await assert.rejects(host.detachAgent(agentId), { status: 409, extra: { ok: false, outcome: 'refused' } });
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('跑长任务');
  while (!events.some(event => event.type === 'message_end')) await setImmediate();
  foregroundAgent(emit, 'toolu_fg', agentId);
  foregroundAgent(emit, 'toolu_kept', 'b1c2d3e4f5a6b7c8d');
  foregroundAgent(emit, 'toolu_lost', 'c1d2e3f4a5b6c7d8e');
  await assert.rejects(host.detachAgent('d1e2f3a4b5c6d7e8f'), { status: 409, message: /不在前台运行/ });
  await assert.rejects(host.detachAgent('b1c2d3e4f5a6b7c8d'), { status: 409, message: /没有把它转到后台/ });
  await assert.rejects(host.detachAgent('c1d2e3f4a5b6c7d8e'), { status: 502, message: /did not answer/ });
  await host.detachAgent(agentId);
  await delay(coalesceMs * 2);
  assert.equal(events.findLast(event => event.type === 'subagent_update' && event.toolCallId === 'toolu_fg')?.agent.background, true);
  // Already in the background: nothing to move, the relay may go.
  await host.detachAgent(agentId);
  assert.deepEqual(calls, ['detach toolu_kept', 'detach toolu_lost', 'detach toolu_fg']);
});

test('a Claude sub-agent\'s own session from its sidecar: prompt, words and calls with their outcome, its type', opts, async t => {
  const { dir } = await root(t);
  const config = join(dir, 'claude');
  const sessionId = '6f964271-5e25-44da-a2b1-61ed6e717588';
  const subagents = await sidecar(config, sessionId, sidecarRows(sessionId));
  const read = await claudeBackgroundTranscript(sessionId, agentId, undefined, config);
  assert.deepEqual(read, { agentId, subagentType: 'general-purpose', context: { hasMore: false, messages: [
    { role: 'user', content: [{ type: 'text', text: 'Review the night build.' }], timestamp: Date.parse('2026-12-06T09:00:00.000Z') },
    { role: 'assistant', content: [{ type: 'text', text: '先读日志。' }], timestamp: Date.parse('2026-12-06T09:00:01.000Z') },
    { type: 'tool', toolName: 'Read', args: { file_path: 'build.log' }, ended: true, isError: false },
    { type: 'tool', toolName: 'Bash', args: { command: 'npm test' }, ended: true, isError: true },
    { role: 'assistant', content: [{ type: 'text', text: '复核完成：没有问题' }] },
  ] } });
  // The latest rows only.
  const tail = await claudeBackgroundTranscript(sessionId, agentId, 2, config);
  assert.equal(tail.context.messages.length, 2);
  assert.equal(tail.context.hasMore, true);
  // A sidecar not written yet is an empty session; no meta, no type.
  await rm(join(subagents, `agent-${agentId}.jsonl`));
  await rm(join(subagents, `agent-${agentId}.meta.json`));
  assert.deepEqual(await claudeBackgroundTranscript(sessionId, agentId, undefined, config), { agentId, context: { messages: [], hasMore: false } });
  // A link in the sidecar's place is not followed.
  await writeFile(join(dir, 'elsewhere.jsonl'), `${JSON.stringify(sidecarRows(sessionId)[0])}\n`);
  await symlink(join(dir, 'elsewhere.jsonl'), join(subagents, `agent-${agentId}.jsonl`));
  assert.deepEqual((await claudeBackgroundTranscript(sessionId, agentId, undefined, config)).context.messages, []);
  // Ids that are no path segment, a session without a transcript, a linked subagents directory: not found.
  for (const bad of ['..', '../x', '.hidden', '']) {
    await assert.rejects(claudeBackgroundTranscript(sessionId, bad, undefined, config), { status: 404 }, bad);
  }
  await assert.rejects(claudeBackgroundTranscript('00000000-0000-4000-8000-000000000000', agentId, undefined, config), { status: 404 });
  const other = '11111111-1111-4111-8111-111111111111';
  const otherDir = await sidecar(config, other, sidecarRows(other));
  await rm(join(otherDir), { recursive: true });
  await symlink(subagents, otherDir);
  await assert.rejects(claudeBackgroundTranscript(other, agentId, undefined, config), { status: 404 });
});

test('/api/sessions/:id/background/:taskId/(transcript|output|stop|detach) for a Claude session: login, methods, the live runtime', opts, async t => {
  const { dir, workspace } = await root(t);
  const old = new Map(['HOME', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD'].map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const home = join(dir, 'home');
  Object.assign(process.env, { HOME: home, PF_STATION_PASSWORD: 'station-fixture-secret', PI_WEB_PASSWORD: 'web-fixture-secret' });
  const calls: string[] = [];
  const { adapter, emit } = stubAdapter(calls);
  const origin = new URL('http://127.0.0.1');
  const password = 'fixture-password';
  const station = createStation({ password, origin, state: join(dir, 'state'), workspace, host: origin.hostname, port: 0, pf: '/nonexistent/pf' },
    { claude: adapter, pi: { available: async () => true, start: async () => { throw new Error('Not used'); } } });
  t.after(() => station.close());
  station.server.listen(0, origin.hostname);
  await once(station.server, 'listening');
  origin.port = String((station.server.address() as { port: number }).port);
  let cookie = '';
  const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(10_000), method, headers: { 'content-type': 'application/json', cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const route = (id: string, task: string, part: string) => `/api/sessions/${id}/background/${task}/${part}`;

  const login = await send('/api/web-auth', { password });
  cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
  await login.body?.cancel();
  const { sessionId } = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd: workspace })).json() as { sessionId: string };
  await sidecar(join(home, '.claude'), sessionId, sidecarRows(sessionId));

  // Without the host login: 401, nothing read or stopped.
  for (const [part, method] of [['transcript', 'GET'], ['output', 'GET'], ['stop', 'POST'], ['detach', 'POST']] as const) {
    const reply = await fetch(new URL(route(sessionId, agentId, part), origin), { method });
    assert.equal(reply.status, 401, part);
    await reply.body?.cancel();
  }
  const transcript = await send(`${route(sessionId, agentId, 'transcript')}?tail=100`);
  assert.equal(transcript.status, 200);
  const body = await transcript.json() as Event;
  assert.equal(body.agentId, agentId);
  assert.equal(body.subagentType, 'general-purpose');
  assert.equal(body.context.messages.length, 5);
  // No runtime: the output and the stop are refused.
  const early = await send(route(sessionId, 'shell-1', 'output'));
  assert.deepEqual([early.status, (await early.json() as Event).outcome], [409, 'refused']);

  assert.equal((await send(`/api/agent/${sessionId}`, { type: 'prompt', message: '开服务' })).status, 200);
  // The runtime starts with the prompt; then it reports a background command.
  for (;;) {
    try {
      emit({ type: 'background_task', taskId: 'shell-1', kind: 'bash', label: 'npm run serve', status: 'running', detail: 'output' });
      break;
    } catch { await setImmediate(); }
  }
  const output = await send(`${route(sessionId, 'shell-1', 'output')}?maxBytes=8192&before=10`);
  assert.deepEqual([output.status, await output.json()], [200, { text: '第二行\n', startByte: 8990, endByte: 9000, totalBytes: 9000 }]);
  for (const [path, body, method, status] of [
    [route(sessionId, 'shell-1', 'output'), {}, 'POST', 405],
    [route(sessionId, 'shell-1', 'stop'), undefined, 'GET', 405],
    [`${route(sessionId, 'shell-1', 'stop')}?x=1`, {}, 'POST', 400],
    [`${route(sessionId, agentId, 'transcript')}?tail=abc`, undefined, 'GET', 400],
    [route(sessionId, '.hidden', 'transcript'), undefined, 'GET', 404],
    // A task id that is no plain id reaches no runtime (calls below).
    [route(sessionId, '.hidden', 'output'), undefined, 'GET', 404],
    [route(sessionId, 'shell%201', 'output'), undefined, 'GET', 404],
    [route(sessionId, '.hidden', 'stop'), {}, 'POST', 404],
    [route(sessionId, agentId, 'detach'), undefined, 'GET', 405],
    [`${route(sessionId, agentId, 'detach')}?x=1`, {}, 'POST', 400],
    [route(sessionId, '.hidden', 'detach'), {}, 'POST', 404],
    [route(sessionId, agentId, 'steer'), { message: 'hi' }, 'POST', 404],
    [route(sessionId, agentId, 'worktree'), undefined, 'GET', 404],
  ] as const) {
    const reply = await send(path, body, method);
    assert.equal(reply.status, status, `${method} ${path}`);
    await reply.body?.cancel();
  }
  const stop = await send(route(sessionId, 'shell-1', 'stop'), {});
  assert.deepEqual([stop.status, await stop.json()], [200, { ok: true }]);
  const again = await send(route(sessionId, 'shell-1', 'stop'), {});
  assert.deepEqual([again.status, (await again.json() as Event).outcome], [409, 'refused']);
  // A sub-agent in the foreground goes to the background; one the turn does not run is refused.
  const unknown = await send(route(sessionId, agentId, 'detach'), {});
  assert.deepEqual([unknown.status, (await unknown.json() as Event).outcome], [409, 'refused']);
  foregroundAgent(emit, 'toolu_fg', agentId);
  const detach = await send(route(sessionId, agentId, 'detach'), {});
  assert.deepEqual([detach.status, await detach.json()], [200, { ok: true }]);
  assert.deepEqual(calls, ['output shell-1', 'stop shell-1', 'detach toolu_fg']);
  // Only a Claude session has sub-agents to move.
  const pi = await (await send('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: workspace })).json() as { sessionId: string };
  const piDetach = await send(route(pi.sessionId, agentId, 'detach'), {});
  assert.equal(piDetach.status, 404);
  await piDetach.body?.cancel();
});
