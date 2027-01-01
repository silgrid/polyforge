// carries: packages/session/src/host*.ts packages/session/src/store.ts packages/session/src/tool-projection.ts packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { agentEvent, historyTool, message } from '@polyforge/contract';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { coalesceMs, SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';

type Event = Record<string, unknown>;

async function session(t: TestContext, onKilled?: () => void) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-session-projection-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  await mkdir(workspace);
  const store = new SessionStore(state);
  const { id } = store.create('claude', workspace);
  const starts: RuntimeInput[] = [];
  const answers: unknown[] = [];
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
        async answer(id, value) { answers.push([id, value]); },
        close() {},
      };
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace, { onKilled });
  t.after(() => host.close());
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('hold');
  while (!starts.length || !events.some(event => event.type === 'message_end')) await setImmediate();
  const history = () => {
    const page = store.history(id, 50);
    return page.messages.map((row, index) => message(row) ?? historyTool(row, page.entryIds[index]));
  };
  return { id, state, store, host, events, history, answers, emit: starts[0].onEvent, exit: starts[0].onExit, stateDir: starts[0].stateDir };
}

test('tool rows keep bounded arguments and only an applied patch', async t => {
  const { events, history, emit, stateDir } = await session(t);
  emit({ type: 'tool_execution_start', toolCallId: 'edit', toolName: 'Edit', args: {
    file_path: 'notes.md', old_string: 'x'.repeat(10_000), api_key: 'private-key', env: { TOKEN: 'private-env' }, nested: { headers: 'private-header' },
  } });
  const started = events.at(-1)!;
  assert.equal((started.args as Event).file_path, 'notes.md');
  assert.doesNotMatch(JSON.stringify(started), /private-/);
  const patch = ['--- notes.md', '+++ notes.md', '@@ -1,2 +1,2 @@', ' keep', ...Array.from({ length: 3_000 }, (_, n) => `+added ${n}`), '-removed'].join('\n');
  emit({ type: 'tool_execution_end', toolCallId: 'edit', toolName: 'Edit', isError: false, result: 'updated', diff: patch });
  const edited = events.at(-1)!.diff as { patch: string; added: number; removed: number };
  assert.deepEqual([edited.added, edited.removed], [3_000, 1]);
  assert.match(edited.patch, /…（diff 已截断）$/);
  emit({ type: 'tool_execution_start', toolCallId: 'failed', toolName: 'Edit', args: { file_path: 'missing.md' } });
  emit({ type: 'tool_execution_end', toolCallId: 'failed', toolName: 'Edit', isError: true, result: 'no match', diff: '@@\n-a\n+b' });
  assert.equal(events.at(-1)!.diff, undefined);
  emit({ type: 'tool_execution_start', toolCallId: 'raw', toolName: 'Read', args: 'not an object' });
  assert.equal(events.at(-1)!.args, undefined);

  const [, editStart, editEnd, failStart, failEnd, raw] = history();
  assert.deepEqual({ ...editStart, entryId: '' }, { ...editEnd, entryId: '' });
  assert.ok(editEnd && 'key' in editEnd);
  assert.equal(editEnd.args?.file_path, 'notes.md');
  assert.ok((editEnd.args?.old_string as string).length < 500);
  assert.deepEqual([editEnd.diff?.added, editEnd.diff?.removed], [3_000, 1]);
  assert.ok(failStart && 'key' in failStart && failEnd && 'key' in failEnd);
  assert.equal(failStart.status, 'error');
  assert.equal(failEnd.diff, undefined);
  assert.ok(raw && 'key' in raw && raw.args === undefined);
  const projection = await readFile(join(stateDir, '..', 'history.jsonl'), 'utf8');
  assert.ok(projection.trimEnd().split('\n').every(row => Buffer.byteLength(row) < 32 * 1024));
  assert.doesNotMatch(projection, /private-/);
});

test('a sub-agent that outlives its call saves its final state once', async t => {
  const { events, history, emit, stateDir } = await session(t);
  const agent = { toolCallId: 'agent', toolName: 'Agent' };
  const snapshot = (status: string, result?: string) => ({
    status, toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test', env: { TOKEN: 'private-env' } }, status: 'running' }], ...(result ? { result } : {}),
  });
  emit({ type: 'tool_execution_start', ...agent, args: { description: '后台复核', run_in_background: true } });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('running') });
  emit({ type: 'subagent_update', ...agent, toolName: 'Other', agent: snapshot('failed') });
  emit({ type: 'subagent_update', toolCallId: 'unknown', toolName: 'Agent', agent: snapshot('failed') });
  emit({ type: 'subagent_update', ...agent, agent: { ...snapshot('paused') } });
  const updates = () => events.filter(event => event.type === 'subagent_update');
  assert.equal(updates().length, 1);
  assert.equal(updates()[0].toolKey, events.find(event => event.type === 'tool_execution_start')!.toolKey);
  emit({ type: 'tool_execution_end', ...agent, isError: false, result: 'Async agent launched' });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('completed', 'Tests passed.') });
  emit({ type: 'subagent_update', ...agent, agent: snapshot('completed', 'Repeated.') });
  assert.equal(updates().length, 1);
  await delay(coalesceMs + 50);
  assert.equal(updates().length, 2);
  assert.equal((updates()[1].agent as { result?: string }).result, 'Repeated.');
  const startedAt = events.find(event => event.type === 'tool_execution_start')!.startedAt;
  assert.equal(typeof startedAt, 'number');
  assert.deepEqual(agentEvent(updates()[1], 'session'), {
    type: 'tool', toolCallId: 'agent', toolName: 'Agent', toolKey: updates()[1].toolKey, phase: 'agent',
    agent: { status: 'completed', toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test' }, status: 'running' }], result: 'Repeated.', startedAt },
  });

  const rows = history().slice(1);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.ok(row && 'key' in row);
    assert.equal(row.status, 'success');
    assert.equal(row.result, 'Async agent launched');
    assert.equal(row.args?.description, '后台复核');
    assert.equal(row.agent?.status, 'completed');
    assert.equal(row.agent?.result, 'Tests passed.');
  }
  assert.doesNotMatch(await readFile(join(stateDir, '..', 'history.jsonl'), 'utf8'), /Repeated|private-/);
});

test('a sub-agent whose harness asks for it is running in the history too when it goes on in a later turn', async t => {
  const { id, state, host, history, emit, exit } = await session(t);
  const call = { toolCallId: 'agent', toolName: 'Agent' }, task = { type: 'background_task', taskId: 'a1', kind: 'agent', label: '复核', toolCallId: 'agent' };
  const report = (status: string, result?: string, record = true) => {
    emit({ type: 'subagent_update', record, ...call, agent: { status, toolCount: 0, tools: [], background: true, agentId: 'a1', ...(result && { result }) } });
    emit({ ...task, status });
  };
  const card = () => {
    const row = history().findLast(row => row && 'key' in row);
    return row && 'key' in row ? [row.key, row.agent?.status, row.agent?.result] : [];
  };
  emit({ type: 'tool_execution_start', ...call, args: { description: '复核' } });
  report('running');
  emit({ type: 'tool_execution_end', ...call, isError: false, result: '' });
  report('completed', '第一次');
  emit({ type: 'agent_settled' });
  const [key] = card();
  assert.deepEqual(card(), [key, 'completed', '第一次']);

  host.prompt('hold');
  await delay(20);
  report('running', undefined, false);
  assert.deepEqual(card(), [key, 'completed', '第一次']);
  report('running');
  assert.deepEqual(card(), [key, 'running', undefined]);
  assert.deepEqual(host.backgroundTasks().map(({ taskId, toolKey, status }) => [taskId, toolKey, status]), [['a1', key, 'running']]);
  const lines = await readFile(join(state, 'sessions', id, 'history.jsonl'), 'utf8').then(text => text.split('\n').length);
  report('running', undefined, false);
  assert.equal((await readFile(join(state, 'sessions', id, 'history.jsonl'), 'utf8')).split('\n').length, lines);
  report('completed', '第二次');
  report('completed', '补一句');
  assert.deepEqual(card(), [key, 'completed', '补一句']);
  report('running');
  exit(new Error('gone'));
  assert.deepEqual([card(), host.backgroundTasks()], [[key, 'running', undefined], []]);
});

test('a sub-agent\'s input request stays open past the turn and is still answered; the main agent\'s closes with it', async t => {
  const { host, answers, emit } = await session(t);
  const ask = (id: string, agent?: string) => emit({ type: 'extension_ui_request', id, method: 'confirm', title: 'Bash',
    message: 'npm test', ...(agent && { agent }) });
  ask('from-agent', '跑页面测试');
  ask('from-main');
  emit({ type: 'agent_settled' });
  const open: Event[] = [];
  host.subscribe(event => { if (event.type === 'extension_ui_request') open.push(event); })();
  assert.deepEqual([host.status().running, host.status().awaitingInput, open.map(event => event.agent)], [false, true, ['跑页面测试']]);
  await host.answer(String(open[0]!.id), { confirmed: true });
  assert.deepEqual(answers, [['from-agent', { confirmed: true }]]);
  assert.equal(host.status().awaitingInput, false);
});

test('an answer allows for the whole session only where the approval offers it', async t => {
  const { host, events, answers, emit } = await session(t);
  for (const always of ['本会话都允许', undefined]) {
    emit({ type: 'extension_ui_request', id: always ?? 'once', method: 'confirm', title: 'Bash', message: 'npm test', ...(always && { always }) });
    await host.answer(String(events.at(-1)!.id), { confirmed: true, always: true });
  }
  assert.deepEqual(answers, [['本会话都允许', { confirmed: true, always: true }], ['once', { confirmed: true }]]);
});

test('message time, queue previews and context usage reach history, events, lease and restart', async t => {
  const { id, state, host, events, history, emit } = await session(t);
  const at = Date.UTC(2026, 10, 30, 9, 41);
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已计时' }], timestamp: at } });
  emit({ type: 'message_end', message: { role: 'assistant', content: 'ISO 时间', timestamp: '2026-11-30T09:42:00.000Z' } });
  assert.deepEqual(history().map(row => row && 'text' in row ? [row.text, row.timestamp] : row), [
    ['hold', undefined], ['已计时', at], ['ISO 时间', at + 60_000],
  ]);

  emit({ type: 'queue_update', steering: ['先停一下\n再说', 'y'.repeat(300)], followUp: Array.from({ length: 25 }, (_, n) => `later ${n}`) });
  const queue = events.at(-1)!;
  assert.deepEqual([queue.steeringCount, queue.followUpCount, (queue.followUp as string[]).length], [2, 25, 20]);
  assert.equal((queue.steering as string[])[1], `${'y'.repeat(200)}…`);
  assert.deepEqual(agentEvent(queue, id), { type: 'queue', steeringCount: 2, followUpCount: 25, steering: queue.steering, followUp: queue.followUp });

  emit({ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 });
  emit({ type: 'context_usage', usedTokens: -1, contextWindow: 'large' });
  assert.deepEqual(events.filter(event => event.type === 'context_usage'), [{ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 }]);
  assert.deepEqual(agentEvent(events.at(-1), id), { type: 'usage', usage: { usedTokens: 1550, contextWindow: 200000 } });
  emit({ type: 'agent_settled' });

  assert.deepEqual(host.status(), { running: false, awaitingInput: false, interrupted: false, contextUsage: { usedTokens: 1550, contextWindow: 200000 } });
  const replayed: Event[] = [];
  host.subscribe(event => replayed.push(event));
  assert.deepEqual(replayed, [{ type: 'context_usage', usedTokens: 1550, contextWindow: 200000 }]);
  const restarted = new SessionStore(state);
  assert.deepEqual(restarted.sessions.get(id)?.contextUsage, { usedTokens: 1550, contextWindow: 200000 });
});

test('usage statistics replace the last report whole and keep their own meta.json key', async t => {
  const { id, state, host, events, emit } = await session(t);
  const meta = async () => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
  const stats = {
    model: 'claude-sonnet-4-5', autoCompact: 167000,
    categories: [{ id: 'system_prompt', name: 'System prompt', tokens: 7105, kind: 'used' }, { id: 'broken', name: 'Broken', tokens: -1, kind: 'used' }],
    totals: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.00945 },
  };
  const kept = { ...stats, categories: [stats.categories[0]] };
  emit({ type: 'context_usage', usedTokens: 5150, contextWindow: 200000, stats });
  assert.deepEqual(events.at(-1), { type: 'context_usage', usedTokens: 5150, contextWindow: 200000, stats: kept });
  assert.deepEqual(agentEvent(events.at(-1), id), { type: 'usage', usage: { usedTokens: 5150, contextWindow: 200000, stats: kept } });
  const saved = await meta();
  assert.deepEqual([saved.contextUsage, saved.usageStats], [{ usedTokens: 5150, contextWindow: 200000 }, kept]);
  emit({ type: 'agent_settled' });
  assert.deepEqual(host.status(), { running: false, awaitingInput: false, interrupted: false,
    contextUsage: { usedTokens: 5150, contextWindow: 200000 }, usageStats: kept });
  const replayed: Event[] = [];
  host.subscribe(event => replayed.push(event));
  assert.deepEqual(replayed, [{ type: 'context_usage', usedTokens: 5150, contextWindow: 200000, stats: kept }]);
  assert.deepEqual(new SessionStore(state).sessions.get(id)?.usageStats, kept);

  emit({ type: 'context_usage', stats: { totals: kept.totals } });
  assert.deepEqual(events.at(-1), { type: 'context_usage', stats: { totals: kept.totals } });
  assert.deepEqual(host.status().usageStats, { totals: kept.totals });
  assert.equal(host.status().contextUsage, undefined);
  emit({ type: 'context_usage', usedTokens: 6000 });
  assert.equal(Object.hasOwn(await meta(), 'usageStats'), false);
  assert.equal(host.status().usageStats, undefined);
});

test('meta.json without statistics, or with parts this version does not accept, still loads', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-usage-meta-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  const rewrite = async (id: string, extra: Event) => {
    const file = join(root, 'sessions', id, 'meta.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), ...extra }));
  };
  const legacy = store.create('pi', root).id;
  const garbage = store.create('claude', root).id;
  const partial = store.create('claude', root).id;
  await rewrite(legacy, { contextUsage: { usedTokens: 10, contextWindow: 100 } });
  await rewrite(garbage, { usageStats: 'garbage' });
  await rewrite(partial, { usageStats: { model: 'm', autoCompact: 0, categories: 'rows', totals: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  const loaded = new SessionStore(root).sessions;
  assert.deepEqual(loaded.get(legacy)?.contextUsage, { usedTokens: 10, contextWindow: 100 });
  assert.equal(loaded.get(legacy)?.usageStats, undefined);
  assert.equal(Object.hasOwn(loaded.get(garbage)!, 'usageStats'), false);
  assert.deepEqual(loaded.get(partial)?.usageStats, { model: 'm' });
});

test('each reply keeps the model that wrote it, across a mid-session switch and a restart', async t => {
  const { id, state, history, emit } = await session(t);
  const reply = (text: string, model?: unknown, provider?: unknown) =>
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], model, provider } });
  reply('第一答', 'glm-5.3', 'polyforge-1');
  reply('换模型之后', 'claude-sonnet-4-5-20250929', 'claude');
  reply('自造的', '<synthetic>', 'claude');
  reply('名字过长', 'x'.repeat(129));
  emit({ type: 'message_end', message: { role: 'user', content: '用户没有模型', model: 'glm-5.3' } });
  const models = () => history().map(row => row && 'text' in row ? [row.text, row.model, row.provider] : row);
  const expected = [
    ['hold', undefined, undefined],
    ['第一答', 'glm-5.3', 'polyforge-1'],
    ['换模型之后', 'claude-sonnet-4-5-20250929', 'claude'],
    ['自造的', undefined, 'claude'],
    ['名字过长', undefined, undefined],
    ['用户没有模型', undefined, undefined],
  ];
  assert.deepEqual(models(), expected);
  const page = new SessionStore(state).history(id, 50);
  assert.deepEqual(page.messages.map(row => message(row)).map(row => row && [row.text, row.model, row.provider]), expected);
});

test('a watch that joins later gets the running sub-agents and background work, which leave as they end', async t => {
  const { host, events, emit, exit } = await session(t);
  emit({ type: 'tool_execution_start', toolCallId: 'agent', toolName: 'Agent', args: { description: '后台复核' } });
  emit({ type: 'subagent_update', toolCallId: 'agent', toolName: 'Agent', agent: { status: 'running', toolCount: 0, tools: [], background: true } });
  emit({ type: 'tool_execution_start', toolCallId: 'bash', toolName: 'Bash', args: { command: 'npm run build', run_in_background: true } });
  emit({ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', toolCallId: 'bash', startedAt: 5 });
  emit({ type: 'background_task', taskId: 'odd', kind: 'shell', label: 'x', status: 'running' });
  emit({ type: 'background_task', taskId: 'never-ran', kind: 'bash', label: 'x', status: 'completed' });
  const keys = Object.fromEntries(events.filter(event => event.type === 'tool_execution_start').map(event => [event.toolCallId, event.toolKey]));
  assert.deepEqual(events.filter(event => event.type === 'background_task'),
    [{ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: 5, toolKey: keys.bash }]);

  const watch = () => {
    const replayed: Event[] = [];
    const stop = host.subscribe(event => replayed.push(event));
    stop();
    return replayed;
  };
  const replay = watch();
  assert.deepEqual(replay.map(event => [event.type, event.toolCallId ?? event.taskId]),
    [['tool_execution_start', 'agent'], ['subagent_update', 'agent'], ['tool_execution_start', 'bash'], ['background_task', 'build']]);
  assert.deepEqual(replay[0], { type: 'tool_execution_start', toolCallId: 'agent', toolName: 'Agent', toolKey: keys.agent,
    args: { description: '后台复核' }, startedAt: events.find(event => event.toolCallId === 'agent')!.startedAt });
  assert.deepEqual(agentEvent(replay[1], 'session'), { type: 'tool', toolCallId: 'agent', toolName: 'Agent', toolKey: keys.agent, phase: 'agent',
    agent: { status: 'running', toolCount: 0, tools: [], startedAt: replay[0].startedAt, background: true } });
  assert.deepEqual(replay[2], { type: 'tool_execution_start', toolCallId: 'bash', toolName: 'Bash', toolKey: keys.bash,
    args: { command: 'npm run build', run_in_background: true }, startedAt: events.find(event => event.toolCallId === 'bash')!.startedAt });

  emit({ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'completed', toolCallId: 'bash' });
  assert.deepEqual(events.at(-1), { type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'completed', toolKey: keys.bash,
    startedAt: 5 });
  assert.deepEqual(watch().map(event => event.type), ['tool_execution_start', 'subagent_update', 'tool_execution_start']);

  emit({ type: 'background_task', taskId: 'watch', kind: 'monitor', label: '盯日志', status: 'running' });
  exit();
  assert.deepEqual(events.filter(event => event.taskId === 'watch').map(event => event.status), ['running', 'stopped']);
  assert.deepEqual(watch(), []);
});

test('a timer is listed and replayed, and is no running work', async t => {
  const { host, events, emit, exit } = await session(t);
  const timer = { type: 'background_task', taskId: 'cron-1', kind: 'cron', label: '看时间', status: 'running', nextAt: 1_798_383_361_177 };
  const replayed = () => {
    const seen: Event[] = [];
    host.subscribe(event => seen.push(event))();
    return seen.filter(event => event.type === 'background_task').map(({ startedAt: _, ...event }) => event);
  };
  emit(timer);
  assert.deepEqual(replayed(), [timer]);
  assert.equal(host.status().background, undefined);
  assert.equal(host.backgroundRunning, false);
  emit({ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running' });
  assert.equal(host.status().background, 1);
  assert.equal(host.backgroundRunning, true);
  exit();
  assert.deepEqual(events.filter(event => event.taskId === 'cron-1').map(event => [event.status, event.nextAt]),
    [['running', 1_798_383_361_177], ['stopped', 1_798_383_361_177]]);
  assert.deepEqual(replayed(), []);
});

test('a watch that joins later hears of the calls still running', async t => {
  const { host, events, emit } = await session(t);
  emit({ type: 'tool_execution_start', toolCallId: 'done', toolName: 'Read', args: { file_path: 'done.md' } });
  emit({ type: 'tool_execution_end', toolCallId: 'done', toolName: 'Read', isError: false, result: 'ok' });
  emit({ type: 'tool_execution_start', toolCallId: 'running', toolName: 'Bash', args: { command: 'npm test', description: '跑测试' } });
  const started = events.find(event => event.toolCallId === 'running')!;
  const toolKey = started.toolKey;
  const replayed: Event[] = [];
  const stop = host.subscribe(event => replayed.push(event));
  stop();
  assert.deepEqual(replayed, [{ type: 'tool_execution_start', toolCallId: 'running', toolName: 'Bash', toolKey,
    args: { command: 'npm test', description: '跑测试' }, startedAt: started.startedAt }]);
});

test('a background task that ends after its turn keeps the card it belongs to and its start time', async t => {
  const { events, emit } = await session(t);
  emit({ type: 'tool_execution_start', toolCallId: 'bash', toolName: 'Bash', args: { command: 'npm run build', run_in_background: true } });
  emit({ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', toolCallId: 'bash', startedAt: 5 });
  const toolKey = events.find(event => event.type === 'tool_execution_start')!.toolKey;
  emit({ type: 'agent_settled' });
  emit({ type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'completed', toolCallId: 'bash' });
  assert.deepEqual(events.at(-1), { type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'completed',
    startedAt: 5, toolKey });
});

test('a start that fails while its own record cannot be written either ends the turn without an unhandled rejection', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-session-projection-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const store = new SessionStore(join(root, 'state'));
  const { id } = store.create('pi', workspace);
  const rejections: unknown[] = [];
  const unhandled = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', unhandled);
  t.after(() => { process.off('unhandledRejection', unhandled); });
  const adapter: Adapter = {
    available: async () => true,
    async start() {
      await setImmediate();
      rmSync(join(root, 'state', 'sessions', id), { recursive: true });
      throw new Error('fixture refuses startup');
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const events: Event[] = [];
  host.subscribe(event => events.push(event));
  host.prompt('not sent');
  const deadline = Date.now() + 10_000;
  while (!events.some(event => event.type === 'prompt_done') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(rejections, []);
  assert.deepEqual(events.map(event => event.type), ['prompt_error', 'prompt_done']);
  assert.equal(host.status().running, false);
});

test('a runtime the system kills says the turn may have run out of memory and has the memory events read at once', async t => {
  let reads = 0;
  const onKilled = () => { reads++; };
  const notice = (events: Event[]) => events.filter(event => event.type === 'prompt_error').map(event => agentEvent(event, 'session'));
  const killed = await session(t, onKilled);
  killed.exit(new Error('Pi RPC exited (SIGKILL)'));
  assert.equal(reads, 1);
  assert.deepEqual(notice(killed.events), [{ type: 'notice', text: '会话运行时被系统强制结束（SIGKILL），本轮未完成。可能因为内存不足。' }]);
  assert.equal(killed.events.at(-1)?.type, 'prompt_done');
  const wrapped = await session(t, onKilled);
  wrapped.exit(new Error('Claude exited (137)'));
  assert.equal(reads, 2);
  const [wrappedNotice] = notice(wrapped.events);
  assert.ok(wrappedNotice?.type === 'notice');
  assert.match(wrappedNotice.text, /可能因为内存不足。$/);
  for (const error of [new Error('Pi RPC exited (1): Error: boom'), new Error('Claude exited (SIGTERM)'), undefined]) {
    const other = await session(t, onKilled);
    other.exit(error);
    assert.deepEqual(notice(other.events), [{ type: 'notice', text: 'Runtime exited before the prompt completed.' }]);
  }
  assert.equal(reads, 2);
});
