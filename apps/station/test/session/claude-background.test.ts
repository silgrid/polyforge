// carries: packages/session/src/claude-background.ts packages/session/src/host.ts apps/station/src/station.ts packages/session/src/tool-projection.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Adapter, RuntimeInput } from '@polyforge/session/service';
import { createStation } from '../../src/station.ts';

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

function foregroundAgent(emit: (event: Event) => void, toolCallId: string, id: string) {
  emit({ type: 'tool_execution_start', toolCallId, toolName: 'Agent', args: { description: '长任务' } });
  emit({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { status: 'running', toolCount: 0, tools: [], agentId: id } });
}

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
