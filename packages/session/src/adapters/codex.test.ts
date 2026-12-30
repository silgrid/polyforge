// carries: packages/session/src/adapters/codex.ts packages/session/src/adapters/codex-threads.ts packages/session/src/adapters/fixtures/codex.mjs packages/session/src/codex-rpc.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { allowAll, presets } from '../access/index.ts';
import { createCodexAdapter } from './codex.ts';
import { ASK_IN_REPLY_RULES, sessionRules } from './session-rules.ts';
import type { Runtime, RuntimeInput } from './types.ts';

const T = { timeout: 60_000 };
type Row = Record<string, any>;
type Step = Row;

const note = (method: string, params: Row): Step => ({ note: method, params });
const command = (id: string, line: string, more: Row = {}) => ({ type: 'commandExecution', id, command: `/bin/bash -lc '${line}'`, cwd: '/work',
  processId: '4711', status: 'inProgress', commandActions: [{ type: 'unknown', command: line }], aggregatedOutput: null, exitCode: null, ...more });
const started = (item: Row) => note('item/started', { item });
const ended = (item: Row, more: Row = {}) => note('item/completed', { item: { ...item, status: 'completed', ...more } });
const output = (itemId: string, delta: string) => note('item/commandExecution/outputDelta', { itemId, delta });
const tokens = { totalTokens: 310, inputTokens: 300, cachedInputTokens: 100, outputTokens: 10 };
/** Codex tells the usage of a model call once the tools it called have answered. */
const called = note('thread/tokenUsage/updated', { tokenUsage: { total: tokens, last: tokens, modelContextWindow: 1000 } });
const says = (text: string, id = randomUUID()) => [started({ type: 'agentMessage', id, text: '' }),
  ...[...text].map(delta => note('item/agentMessage/delta', { itemId: id, delta })), ended({ type: 'agentMessage', id, text })];

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-codex-')));
  const cwd = join(root, 'work'), stateDir = join(root, 'state', 'runtime'), binary = join(root, 'codex.mjs');
  for (const dir of [cwd, stateDir]) await mkdir(dir, { recursive: true });
  await copyFile(new URL('./fixtures/codex.mjs', import.meta.url), binary);
  await chmod(binary, 0o700);
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { HOME: join(root, 'home'), CODEX_HOME: '/elsewhere' });
  const open: Runtime[] = [];
  t.after(async () => {
    for (const runtime of open) await runtime.close();
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const adapter = createCodexAdapter(() => binary, join(root, 'state'), () => true);
  const log = async () => (await readFile(join(root, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Row);
  const sent = async (method: string) => (await log()).filter(line => line.method === method).map(line => line.params as Row);
  async function launch(input: Partial<RuntimeInput> = {}) {
    const events: Row[] = [];
    const exit = Promise.withResolvers<Error | undefined>();
    const runtime = await adapter.start({ id: randomUUID(), cwd, stateDir, access: undefined, onEvent: event => events.push(event), onExit: exit.resolve, ...input });
    open.push(runtime);
    const until = async (match: (event: Row) => unknown, from = 0): Promise<Row> => {
      for (const deadline = Date.now() + 20_000; ; await pause(5)) {
        const found = events.slice(from).find(match);
        if (found) return found;
        if (Date.now() > deadline) assert.fail(`not seen in ${JSON.stringify(events.slice(from)).slice(0, 4000)}`);
      }
    };
    const settled = (from = 0) => until(event => event.type === 'agent_settled', from);
    const say = async (prompt: string | Step[], turnId?: string) => {
      const from = events.length;
      await runtime.prompt(typeof prompt === 'string' ? prompt : JSON.stringify(prompt), [], turnId);
      await settled(from);
      return events.slice(from);
    };
    return { runtime, events, until, settled, say, exit: exit.promise };
  }
  return { root, cwd, stateDir, adapter, launch, log, sent };
}
const of = (events: Row[], type: string) => events.filter(event => event.type === type);
const texts = (events: Row[]) => of(events, 'message_end').map(event => [event.message.role,
  event.message.content.map((block: Row) => block.text ?? block.thinking ?? block.type).join('|')]);

test('a new session, one resumed and every turn say the user approves, and carry the rules, the permission, the model and the effort', T, async t => {
  const h = await setup(t);
  const first = await h.launch({ requested: { model: { id: 'gpt-a' }, effort: 'high' }, access: presets.ask, agentPrompt: '只看不改' });
  await assert.rejects(readFile(join(h.stateDir, 'codex-session.json')), { code: 'ENOENT' }, 'Codex keeps no thread before its first turn');
  await first.say('你好');
  const { version, threadId, path } = JSON.parse(await readFile(join(h.stateDir, 'codex-session.json'), 'utf8'));
  assert.deepEqual([version, path], [1, `/rollouts/${threadId}.jsonl`]);
  await first.runtime.close();
  assert.equal(await first.exit, undefined);
  const second = await h.launch();
  await second.say('再来');
  const [start] = await h.sent('thread/start'), [resume] = await h.sent('thread/resume'), turns = await h.sent('turn/start');
  assert.deepEqual([start.cwd, start.sandbox, start.model], [h.cwd, 'danger-full-access', 'gpt-a']);
  assert.deepEqual([resume.threadId, resume.sandbox, resume.model], [threadId, 'danger-full-access', undefined]);
  assert.ok(start.developerInstructions.startsWith(ASK_IN_REPLY_RULES) && start.developerInstructions.endsWith('\n只看不改'));
  assert.equal(resume.developerInstructions, ASK_IN_REPLY_RULES);
  assert.deepEqual([start, resume, ...turns].map(row => [row.approvalPolicy, row.approvalsReviewer]),
    [['untrusted', 'user'], ['on-request', 'user'], ['untrusted', 'user'], ['on-request', 'user']]);
  assert.deepEqual(turns.map(row => [row.threadId, row.model, row.effort]), [[threadId, 'gpt-a', 'high'], [threadId, 'gpt-b', undefined]]);
  const launches = (await h.log()).filter(line => line.argv);
  assert.deepEqual(launches.map(line => line.env.CODEX_HOME), [null, null]);
  assert.ok(launches[0]!.env.PF_STATION_SESSION);
});

test('a thread kept without the place of its record has it after the next turn', T, async t => {
  const h = await setup(t);
  const first = await h.launch();
  await first.say('你好');
  await first.runtime.close();
  const file = join(h.stateDir, 'codex-session.json');
  const { threadId } = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ version: 1, threadId }));
  await (await h.launch()).say('再来');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, threadId, path: `/rollouts/${threadId}.jsonl` });
});

test('a reply streams, comes with the thinking before it, and is shown too when it arrives whole', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const thought = { type: 'reasoning', id: 'r1', summary: [], content: [] };
  const events = await s.say([started(thought), note('item/reasoning/summaryPartAdded', { itemId: 'r1', summaryIndex: 0 }),
    note('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: '先看文件' }),
    note('item/completed', { item: { ...thought, summary: ['先看文件'], startedAtMs: 1000, completedAtMs: 3500 } }),
    ...says('你好'), ended({ type: 'agentMessage', id: 'whole', text: '用哪个颜色？\n- 红\n- 蓝', questions: [{ title: '用哪个颜色？' }] })]);
  assert.deepEqual(events.map(event => event.type === 'message_update' ? event.assistantMessageEvent.type : event.type), ['agent_start', 'message_end',
    'thinking_start', 'message_start', 'thinking_delta', 'thinking_end', 'text_delta', 'text_delta', 'message_end', 'message_start', 'message_end', 'agent_settled']);
  assert.deepEqual(texts(events).slice(1), [['assistant', '先看文件|你好'], ['assistant', '用哪个颜色？\n- 红\n- 蓝']]);
  assert.equal(of(events, 'message_end')[1]!.message.content[0].durationMs, 2500);
  assert.equal(events.at(-1)!.aborted, false);
});

test('commands, file changes, MCP calls and searches each have their card, with output, diff and failure', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const build = command('c1', 'npm test');
  const files = { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: '/work/a.txt', kind: { type: 'add' }, diff: '一\n二\n' },
    { path: '/work/b.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-旧\n+新\n' }, { path: '/work/c.txt', kind: { type: 'delete' }, diff: '没了\n' }] };
  const mcp = { type: 'mcpToolCall', id: 'm1', server: 'probe', tool: 'echo', arguments: { s: 'hi' }, status: 'inProgress', result: null, error: null };
  const events = await s.say([started(build), output('c1', 'ok 1\n'), output('c1', 'ok 2\n'),
    ended(build, { status: 'failed', aggregatedOutput: 'ok 1\nok 2\n', exitCode: 3 }), started(files), ended(files), started(mcp),
    ended(mcp, { result: { content: [{ type: 'text', text: 'mcp:hi' }] } }),
    ended({ type: 'webSearch', id: 'w1', query: 'polyforge', action: null, results: null }), note('unheard/of', { x: 1 })]);
  assert.deepEqual(of(events, 'tool_execution_start').map(({ toolCallId, toolName, args }) => [toolCallId, toolName, args]), [
    ['c1', 'Bash', { command: 'npm test' }], ['f1:0', 'Write', { file_path: '/work/a.txt' }], ['f1:1', 'Edit', { file_path: '/work/b.txt' }],
    ['f1:2', 'Edit', { file_path: '/work/c.txt' }], ['m1', 'mcp__probe__echo', { s: 'hi' }], ['w1', 'WebSearch', { query: 'polyforge' }]]);
  assert.deepEqual(of(events, 'tool_execution_update').at(-1)!.partialResult, { content: [{ type: 'text', text: 'ok 1\nok 2\n' }] });
  assert.deepEqual(of(events, 'tool_execution_end').map(({ toolCallId, isError, diff, result }) => [toolCallId, isError, diff, result.content[0]?.text]), [
    ['c1', true, undefined, 'Exit code 3\nok 1\nok 2\n'], ['f1:0', false, '@@\n+一\n+二', undefined], ['f1:1', false, '@@ -1 +1 @@\n-旧\n+新\n', undefined],
    ['f1:2', false, '@@\n-没了', undefined], ['m1', false, undefined, 'mcp:hi'], ['w1', false, undefined, undefined]]);
});

test('each of the three approvals is a card: allowed once, for the session, or refused', T, async t => {
  const h = await setup(t);
  const s = await h.launch({ access: presets.ask });
  const push = command('c1', 'git push'), file = { type: 'fileChange', id: 'f1', status: 'inProgress',
    changes: [{ path: join(h.cwd, 'a.txt'), kind: { type: 'add' }, diff: '一\n' }] };
  const ask = (item: Row) => ({ ask: item.type === 'fileChange' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
    params: item.type === 'fileChange' ? { itemId: item.id } : { itemId: item.id, command: item.command, commandActions: item.commandActions } });
  const mcp = { ask: 'mcpServer/elicitation/request', params: { serverName: 'probe', mode: 'form', message: 'Allow?',
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo', tool_params: { s: 'hi' } } } };
  const list = command('c2', 'ls'); list.commandActions = [{ type: 'listFiles', command: 'ls' }];
  await s.runtime.prompt(JSON.stringify([started(list), ask(list), ended(list), started(push), ask(push), ended(push), started(file), ask(file),
    ended(file, { status: 'declined' }), mcp, { ask: 'item/tool/unheardOf' }]));
  const answers: Row[] = [{ confirmed: true }, { confirmed: false }, { confirmed: true, always: true }];
  const cards: Row[] = [];
  for (const answer of answers) {
    const card = await s.until(event => event.type === 'extension_ui_request' && !cards.some(seen => seen.id === event.id));
    cards.push(card);
    assert.equal(s.runtime.options!().busy, true);
    await s.runtime.answer!(card.id, answer);
  }
  await s.settled();
  assert.deepEqual(cards.map(card => [card.method, card.title, card.message, card.always]), [
    ['confirm', 'Codex 请求运行命令', 'git push', '本会话都允许'],
    ['confirm', 'Codex 请求改文件', `${join(h.cwd, 'a.txt')}\n@@\n+一`, '本会话都允许'],
    ['confirm', 'Codex 请求使用 MCP 工具', 'probe · echo\n{"s":"hi"}', undefined]]);
  assert.ok(cards.every(card => card.expiresAt > Date.now()));
  assert.deepEqual(of(s.events, 'extension_ui_closed').map(event => event.id), cards.map(card => card.id));
  assert.deepEqual((await h.log()).filter(line => 'id' in line && !line.method).map(line => line.result ?? line.error.code), [
    { decision: 'accept' }, { decision: 'accept' }, { decision: 'decline' }, { action: 'accept', content: {}, _meta: null }, -32601]);
  const declined = of(s.events, 'tool_execution_end').find(event => event.toolCallId === 'f1:0')!;
  assert.deepEqual([declined.isError, declined.diff], [true, undefined]);
  await assert.rejects(s.runtime.answer!(cards[0]!.id, { confirmed: true }), /no longer pending/);

  const from = s.events.length;
  await s.runtime.prompt(JSON.stringify([started(push), ask(push), ended(push)]));
  await s.runtime.answer!((await s.until(event => event.type === 'extension_ui_request', from)).id, { confirmed: true, always: true });
  await s.settled(from);
  assert.deepEqual((await h.log()).filter(line => line.result?.decision).at(-1)!.result, { decision: 'acceptForSession' });
});

test('a stop with a card open closes the card, refuses what it asked for and leaves the session free', T, async t => {
  const h = await setup(t);
  const s = await h.launch({ access: presets.ask });
  const push = command('c1', 'git push');
  await s.runtime.prompt(JSON.stringify([started(push), { ask: 'item/commandExecution/requestApproval',
    params: { itemId: 'c1', command: push.command, commandActions: push.commandActions } }, { wait: 60_000 }]));
  const card = await s.until(event => event.type === 'extension_ui_request');
  await s.runtime.abort();
  assert.equal((await s.settled()).aborted, true);
  assert.deepEqual(of(s.events, 'extension_ui_closed').map(event => event.id), [card.id]);
  assert.equal(s.runtime.options!().busy, false);
});

test('防误操作 lets an ordinary command run, asks before a push, and refuses a change outside the workspace', T, async t => {
  const h = await setup(t);
  const s = await h.launch({ access: presets.guard });
  const item = (id: string, line: string) => command(id, line);
  const ask = ({ id, command: line, commandActions }: Row) => ({ ask: 'item/commandExecution/requestApproval', params: { itemId: id, command: line, commandActions } });
  const outside = { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: '/etc/hosts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b\n' }] };
  await s.runtime.prompt(JSON.stringify([ask(item('c1', 'touch a')), started(outside), { ask: 'item/fileChange/requestApproval', params: { itemId: 'f1' } }, ask(item('c2', 'git push'))]));
  const card = await s.until(event => event.type === 'extension_ui_request');
  assert.equal(card.message, 'git push');
  await s.runtime.answer!(card.id, { cancelled: true });
  await s.settled();
  assert.deepEqual((await h.log()).filter(line => line.result?.decision).map(line => line.result.decision), ['accept', 'decline', 'decline']);
});

test('a step and a ticket butler never wait for the user; a step keeps its own Codex home and turns the web search off', T, async t => {
  const h = await setup(t);
  const push = command('c1', 'git push');
  const script = [{ ask: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: push.command, commandActions: push.commandActions } }];
  const records: string[] = [];
  const step = await h.launch({ onRecord: line => records.push(line), dispatch: { kind: 'step', access: { deny: ['push'] },
    env: { CODEX_HOME: join(h.root, 'step'), HOME: join(h.root, 'home'), PATH: process.env.PATH!, PF_STEP_TOKEN: 'token' } } });
  await step.say(script);
  const butler = await h.launch({ kind: 'butler', access: presets.ask, stateDir: join(h.root, 'state') });
  await butler.say(script);
  assert.deepEqual([...step.events, ...butler.events].filter(event => event.type === 'extension_ui_request'), []);
  assert.deepEqual((await h.log()).filter(line => line.result?.decision).map(line => line.result.decision), ['decline', 'decline']);
  const [first, second] = (await h.log()).filter(line => line.argv);
  assert.deepEqual([first!.env.CODEX_HOME, first!.env.PF_STEP_TOKEN, first!.argv.includes('web_search="disabled"')], [join(h.root, 'step'), 'token', true]);
  assert.equal(second!.argv.includes('web_search="disabled"'), false);
  const [start] = await h.sent('thread/start');
  assert.equal(start.developerInstructions, undefined);
  assert.ok(records.some(line => line.includes('"turn/completed"')), 'the watchdog reads every line');
});

test('a message put into a running turn is shown when Codex takes it; a stop ends the turn', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  await s.runtime.prompt(JSON.stringify([...says('一'), { wait: 'turn/steer' }, ...says('二'), { wait: 'turn/interrupt' }]), [], 'token-1');
  await s.until(event => event.type === 'message_end' && event.message.role === 'assistant');
  await s.runtime.deliver!('插一句', 'steer', [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
  await s.until(event => event.type === 'message_end' && event.message.content[0]?.text === '二');
  assert.deepEqual(texts(s.events).slice(1), [['assistant', '一'], ['user', '插一句|image'], ['assistant', '二']]);
  const [steer] = await h.sent('turn/steer');
  assert.deepEqual(steer.input, [{ type: 'text', text: '插一句', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,AAAA' }]);
  await s.runtime.abort();
  assert.equal((await s.settled()).aborted, true);
  assert.equal(of(s.events, 'prompt_error').length, 0);
  await assert.rejects(s.runtime.deliver!('晚了', 'steer'), { name: 'Error', reason: 'codex-steer-not-ready' });
  assert.deepEqual(texts(await s.say('还在')).at(-1), ['assistant', '收到：还在']);
});

test('a stop asked before Codex began the turn still stops it', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const prompt = s.runtime.prompt(JSON.stringify([{ wait: 'turn/interrupt' }]));
  await Promise.all([prompt, s.runtime.abort()]);
  assert.equal((await s.settled()).aborted, true);
});

test('a stop ends too when Codex dies before it began the turn', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const prompt = s.runtime.prompt('die');
  await s.runtime.abort();
  await prompt.catch(() => {});
  assert.match(String(await s.exit), /Codex exited \(SIGKILL\)/);
  assert.deepEqual(await h.sent('turn/interrupt'), []);
});

const longRun = (line = 'npm run build', id = 'sleeper') => command(id, line);

test('a command still running at the end of a turn goes on in the background; its end is told once, with the exit code and the last output', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const build = longRun('npm run\nbuild'), tail = `${'x'.repeat(3000)}LAST-LINE`;
  const events = await s.say([started(build), output('sleeper', 'one\n'), ...says('转到后台了'), { end: 'completed' }, { wait: 'model/list' }, output('sleeper', 'two\n'),
    ended(build, { status: 'failed', exitCode: 3, aggregatedOutput: `one\ntwo\n${tail}` })]);
  const running = of(events, 'background_task')[0]!;
  assert.deepEqual([running.taskId, running.kind, running.label, running.status, running.detail, running.toolCallId], ['sleeper', 'bash', 'npm run\nbuild', 'running', 'output', 'sleeper']);
  assert.ok(events.findIndex(event => event.type === 'background_task') < events.findIndex(event => event.type === 'agent_settled'));
  assert.equal(of(events, 'tool_execution_end')[0]!.isError, false, 'its card does not stay running');
  assert.equal(s.runtime.permissionsBusy!(), true);
  assert.deepEqual(await s.runtime.taskOutput!('sleeper'), { output: 'one\n', totalBytes: 4, truncated: false });

  const from = s.events.length;
  await s.runtime.configure!({ model: { id: 'gpt-b' } });
  await s.settled(from);
  assert.equal(s.runtime.permissionsBusy!(), false);
  assert.equal((await s.runtime.taskOutput!('sleeper')).output, `one\ntwo\n${tail}`);
  const own = s.events.slice(from);
  assert.deepEqual(own.map(event => event.type).filter(type => !type.startsWith('message')), ['background_task', 'agent_start', 'context_usage', 'agent_settled']);
  assert.equal(own[0]!.status, 'failed');
  const [, told] = await h.sent('turn/start');
  const text = told.input[0].text as string;
  assert.match(text, /^Background task `sleeper` failed\ncommand: npm run build · exit code 3 · duration \d+\.\ds\n\n/);
  assert.equal(text.slice(text.indexOf('\n\n') + 2), tail.slice(-2000));
  assert.deepEqual([told.approvalsReviewer, (await h.sent('turn/start')).length], ['user', 2]);
  const notice = of(own, 'message_end')[0]!.message;
  assert.deepEqual([notice.customType, notice.content[0].text], ['polyforge.bg-task-notification', text]);
});

test('a background command that ends inside a turn is told into that turn', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const build = longRun();
  await s.say([started(build)]);
  const events = await s.say([ended(build, { exitCode: 0, aggregatedOutput: 'done' }), { wait: 'turn/steer' }]);
  assert.deepEqual([(await h.sent('turn/start')).length, (await h.sent('turn/steer')).length], [2, 1]);
  const [steer] = await h.sent('turn/steer');
  assert.match(steer.input[0].text, /^Background task `sleeper` completed\ncommand: npm run build · exit code 0 /);
  assert.equal(of(events, 'background_task')[0]!.status, 'completed');
  assert.deepEqual(texts(events).map(([role]) => role), ['user', 'custom'], 'what the host says is no message of the user');
});

test('a background command the user stops is not told', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const build = longRun();
  await s.say([started(build), { end: 'completed' }, { wait: 'thread/backgroundTerminals/terminate' }, ended(build, { status: 'failed', exitCode: null, aggregatedOutput: '' })]);
  await s.runtime.stopTask!('sleeper');
  await s.until(event => event.type === 'background_task' && event.status === 'stopped');
  assert.deepEqual(await h.sent('thread/backgroundTerminals/terminate'), [{ threadId: (await h.sent('turn/start'))[0]!.threadId, processId: '4711' }]);
  await s.say('下一句');
  assert.equal((await h.sent('turn/start')).length, 2);
});

test('a stop ends the command Codex was waiting for and leaves the one already in the background', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const left = command('left', 'npm run dev'), waited = longRun('sleep 60');
  await s.runtime.prompt(JSON.stringify([started(left), called, started(waited), { wait: 'turn/interrupt' }, { wait: 'thread/backgroundTerminals/terminate' },
    ended(waited, { status: 'failed' })]));
  await s.until(event => event.type === 'tool_execution_start' && event.toolCallId === 'sleeper');
  await s.runtime.abort();
  await s.settled();
  assert.deepEqual(of(s.events, 'background_task').map(event => [event.taskId, event.status]), [['left', 'running']]);
  while (!(await h.sent('thread/backgroundTerminals/terminate')).length) await pause(5);
  assert.deepEqual(texts(await s.say('下一句')).at(-1), ['assistant', '收到：下一句']);
  assert.equal((await h.sent('turn/start')).length, 2);
});

test('a stop ends every command the model runs side by side, and the session then stays silent', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const [one, two] = [command('one', 'sleep 25'), command('two', 'sleep 26')];
  await s.runtime.prompt(JSON.stringify([started(one), started(two), { wait: 'turn/interrupt' }, ended(one, { status: 'failed' }), ended(two, { status: 'failed' })]));
  await s.until(event => event.type === 'tool_execution_start' && event.toolCallId === 'two');
  await s.runtime.abort();
  await s.settled();
  assert.deepEqual(of(s.events, 'background_task'), []);
  assert.deepEqual(of(s.events, 'tool_execution_end').map(event => [event.toolCallId, event.result.content[0].text]), [['one', '已停止'], ['two', '已停止']]);
  await s.say('下一句');
  assert.equal((await h.sent('turn/start')).length, 2);
});

test('a command that ends while the model says its last words is told once the turn is over; one the model heard of itself is not', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const build = longRun();
  const over = ended(build, { status: 'failed', exitCode: 7, aggregatedOutput: 'broken\n' });
  await s.say([started(build), called, over, ...says('还在跑'), called]);
  await s.settled(s.events.findIndex(event => event.type === 'agent_settled') + 1);
  assert.deepEqual(s.events.map(event => event.type === 'background_task' ? event.status : event.type).filter(type => /^(running|failed|agent_)/.test(type)),
    ['agent_start', 'running', 'agent_settled', 'failed', 'agent_start', 'agent_settled'], 'the turn ends with the command still in the background');
  const [, told] = await h.sent('turn/start');
  assert.match(told.input[0].text, /^Background task `sleeper` failed\ncommand: npm run build · exit code 7 · duration \d+\.\ds\n\nbroken\n$/);
  assert.deepEqual(of(s.events, 'tool_execution_end').map(event => event.result.content[0].text), ['Exit code 7\nbroken\n'], 'its card ends once');

  await s.say([started(build), called, over, called, ...says('失败了'), called]);
  const stopped = s.runtime.prompt(JSON.stringify([started(build), called, over, { wait: 'turn/interrupt' }]));
  await s.until(event => event.type === 'tool_execution_end', s.events.length);
  await Promise.all([stopped, s.runtime.abort()]);
  await s.say('下一句');
  assert.equal((await h.sent('turn/start')).length, 5);
});

test('a turn Codex begins by itself is a round of its own', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  await s.say([{ end: 'completed' }, note('turn/started', { turn: { id: 'goal', status: 'inProgress' } }), ...says('接着做'),
    note('turn/completed', { turn: { id: 'goal', status: 'completed', error: null } })]);
  const from = s.events.findIndex(event => event.type === 'agent_settled') + 1;
  await s.settled(from);
  assert.deepEqual(texts(s.events.slice(from)), [['custom', '自行开始的一轮'], ['assistant', '接着做']]);
});

test('a sub-agent is one card that ends with its last words; its approvals name it, its messages are not the session\'s', T, async t => {
  const h = await setup(t);
  const s = await h.launch({ access: presets.ask });
  const child = (method: string, params: Row) => note(method, { threadId: 'child', turnId: 'k', ...params });
  const touch = command('k1', 'touch sub.txt');
  await s.runtime.prompt(JSON.stringify([started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }),
    child('turn/started', { turn: { id: 'k' } }), child('item/started', { item: touch }),
    { ask: 'item/commandExecution/requestApproval', params: { threadId: 'child', turnId: 'k', itemId: 'k1', command: touch.command, commandActions: touch.commandActions } },
    child('item/completed', { item: { ...touch, status: 'completed' } }), child('item/completed', { item: { type: 'agentMessage', id: 'k2', text: '子代理做完了' } }), ...says('等它'),
    { end: 'completed' }, { wait: 'model/list' }, child('turn/completed', { turn: { id: 'k', status: 'completed' } })]));
  const card = await s.until(event => event.type === 'extension_ui_request');
  assert.deepEqual([card.agent, card.message], ['probe', 'touch sub.txt']);
  await s.runtime.answer!(card.id, { confirmed: true });
  await s.settled();
  assert.equal(s.runtime.permissionsBusy!(), true);
  await s.runtime.configure!({ model: { id: 'gpt-a' } });
  await s.until(event => event.type === 'subagent_update' && event.agent.status === 'completed');
  assert.equal(s.runtime.permissionsBusy!(), false);
  assert.deepEqual(of(s.events, 'tool_execution_start').map(({ toolCallId, toolName, args }) => [toolCallId, toolName, args]), [['a1', 'Agent', { description: 'probe' }]]);
  assert.deepEqual(of(s.events, 'subagent_update').at(-1)!.agent, { status: 'completed', toolCount: 1, tools: [], background: true, agentId: 'child', result: '子代理做完了' });
  const at = s.events.findIndex(event => event.type === 'agent_settled') + 1;
  assert.deepEqual(texts(s.events.slice(0, at)).slice(1), [['assistant', '等它']]);
  assert.deepEqual(of(s.events, 'background_task').map(({ taskId, kind, label, status, toolCallId }) => [taskId, kind, label, status, toolCallId]),
    ['running', 'running', 'completed'].map(status => ['child', 'agent', 'probe', status, 'a1']));
  await s.settled(at);
  const [[role, told], reply] = texts(s.events.slice(at)) as [string[], string[]];
  assert.equal(role, 'custom');
  assert.match(told!, /^Background agent `child` completed: probe\nduration \d+\.\ds\n\n子代理做完了$/);
  assert.deepEqual(reply, ['assistant', `收到：${told}`], 'Codex starts no turn of its own for it');
});

test('a sub-agent that ends inside a turn is told after it, unless Codex called the model again or the user stopped it', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const spawn = started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' });
  const over = (status = 'completed') => note('turn/completed', { threadId: 'child', turn: { id: 'k', status } });
  await s.say([spawn, called, over(), called, ...says('子代理说过了')]);
  await s.say([spawn, called, over('interrupted')]);
  assert.equal((await h.sent('turn/start')).length, 2);
  const from = s.events.length;
  await s.say([spawn, called, ...says('等它'), over(), called]);
  await s.settled(s.events.findIndex((event, at) => at >= from && event.type === 'agent_settled') + 1);
  assert.deepEqual(texts(s.events.slice(from)).map(([role]) => role), ['user', 'assistant', 'custom', 'assistant']);
  assert.equal((await h.sent('turn/steer')).length, 0);
});

test('a stop ends the sub-agents that still run, and the session then stays silent', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const child = (method: string, status: string) => note(method, { threadId: 'child', turn: { id: 'k', status } });
  await s.runtime.prompt(JSON.stringify([started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }),
    child('turn/started', 'inProgress'), called, { wait: 'turn/interrupt' }]));
  await s.until(event => event.type === 'background_task');
  await s.runtime.abort();
  await s.until(event => event.type === 'background_task' && event.status === 'stopped');
  assert.deepEqual((await h.sent('turn/interrupt')).map(({ threadId, turnId }) => threadId === 'child' ? turnId : 'root').sort(), ['k', 'root']);
  assert.equal(s.runtime.permissionsBusy!(), false);
  assert.deepEqual(texts(await s.say('下一句')).at(-1), ['assistant', '收到：下一句']);
  assert.equal((await h.sent('turn/start')).length, 2);
});

test('a stop ends the sub-agents of sub-agents too, also those that start after it', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const begun = (threadId: string, more: Row = {}) => note('turn/started', { threadId, turn: { id: `turn-${threadId}`, status: 'inProgress', ...more } });
  const stops = async (count: number) => {
    for (const deadline = Date.now() + 5000; (await h.sent('turn/interrupt')).length < count && Date.now() < deadline;) await pause(20);
    await pause(100);
    return h.sent('turn/interrupt');
  };
  await s.runtime.prompt(JSON.stringify([{ stop: { before: [begun('early')], after: [begun('late')] } },
    started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }), begun('child'), begun('grand'), called, { wait: 'model/list' }]));
  await s.until(event => event.type === 'background_task');
  await s.runtime.abort();
  const first = await stops(5);
  const root = first.find(({ turnId }) => !turnId.startsWith('turn-'))!.turnId;
  assert.deepEqual(first.map(({ turnId }) => turnId).sort(), [root, 'turn-child', 'turn-early', 'turn-grand', 'turn-late'].sort());
  assert.equal(s.runtime.permissionsBusy!(), false);
  assert.equal((await h.sent('turn/start')).length, 1, 'the session stays silent');
  await s.say([begun('later', { rootTurnId: root }), begun('fresh'), called]);
  assert.deepEqual((await stops(6)).slice(5).map(({ turnId }) => turnId), ['turn-later'], 'the next turn keeps its own sub-agents');
});

test('a sub-agent that ends by itself after a stop updates its card and does not wake the session', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const at = (method: string, status: string) => note(method, { threadId: 'child', turn: { id: 'turn-child', status } });
  await s.runtime.prompt(JSON.stringify([{ stop: { before: [], after: [at('turn/started', 'inProgress'), at('turn/completed', 'completed')] } },
    started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }), called, { wait: 'model/list' }]));
  await s.until(event => event.type === 'background_task');
  await s.runtime.abort();
  await s.until(event => event.type === 'background_task' && event.status === 'completed');
  await pause(200);
  assert.equal((await h.sent('turn/start')).length, 1);
  assert.equal(of(s.events, 'agent_settled').length, 1);
});

test('the card of a sub-agent shows how it is when its turn was told of before the card', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const at = (method: string, threadId: string, status: string) => note(method, { threadId, turn: { id: `turn-${threadId}`, status } });
  const card = (id: string) => started({ type: 'subAgentActivity', id: `card-${id}`, kind: 'started', agentThreadId: id, agentPath: `/root/${id}` });
  const events = await s.say([at('turn/started', 'over', 'inProgress'), at('turn/completed', 'over', 'completed'), card('over'), called]);
  assert.deepEqual(of(events, 'background_task').map(({ taskId, status }) => [taskId, status]), [['over', 'completed']]);
  assert.equal(s.runtime.permissionsBusy!(), false);
  const more = await s.say([at('turn/started', 'busy', 'inProgress'), card('busy'), called]);
  assert.deepEqual(of(more, 'background_task').map(({ taskId, status }) => [taskId, status]), [['busy', 'running']]);
  assert.equal(s.runtime.permissionsBusy!(), true);
});

test('a session is busy while a sub-agent of a sub-agent runs', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const at = (method: string, threadId: string, status: string) => note(method, { threadId, turn: { id: `turn-${threadId}`, status } });
  await s.runtime.prompt(JSON.stringify([started({ type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'child', agentPath: '/root/probe' }),
    at('turn/started', 'child', 'inProgress'), at('turn/started', 'grand', 'inProgress'), at('turn/completed', 'child', 'completed'), called,
    { end: 'completed' }, { wait: 'model/list' }, at('turn/completed', 'grand', 'completed')]));
  await s.settled();
  assert.equal(s.runtime.permissionsBusy!(), true);
  await s.runtime.configure!({ model: { id: 'gpt-a' } });
  for (const deadline = Date.now() + 5000; s.runtime.permissionsBusy!() && Date.now() < deadline;) await pause(20);
  assert.equal(s.runtime.permissionsBusy!(), false);
});

test('the largest context is for sessions, not for steps and butlers', T, async t => {
  const h = await setup(t);
  const dispatch = { kind: 'step' as const, env: { CODEX_HOME: join(h.root, 'step'), HOME: join(h.root, 'home'), PATH: process.env.PATH! } };
  const given = async () => {
    const before = (await h.log().catch(() => [])).length;
    const empty = () => mkdtemp(join(h.root, 'runtime-')), begun = await empty();
    for (const input of [{ stateDir: begun }, { stateDir: begun }, { stateDir: await empty(), agentPrompt: '只看不改' },
      { stateDir: await empty(), kind: 'butler' as const }, { stateDir: await empty(), dispatch }]) await (await h.launch(input)).say('好');
    const log = (await h.log()).slice(before);
    assert.deepEqual(log.map(line => line.method).filter(method => /^thread\/(start|resume)$/.test(method)), ['start', 'resume', 'start', 'start', 'start'].map(name => `thread/${name}`));
    return log.filter(line => line.argv).map(line => line.argv.filter((arg: string) => arg.startsWith('model_context_window=')).join());
  };
  assert.deepEqual(await given(), ['', '', '', '', '']);
  await writeFile(join(h.root, 'state', 'session-defaults.json'), JSON.stringify({ codex: { context: 'max' } }));
  const max = 'model_context_window=872000';
  assert.deepEqual(await given(), [max, max, max, '', '']);
});

test('the sub-agent of an older model has the same card', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const spawn = { type: 'collabAgentToolCall', id: 'a1', tool: 'spawnAgent', status: 'inProgress', prompt: '查一下\n第二行', receiverThreadIds: [], agentsStates: {} };
  const events = await s.say([started(spawn), ended(spawn, { receiverThreadIds: ['child'] }), note('turn/completed', { threadId: 'child', turn: { id: 'k', status: 'interrupted' } })]);
  assert.deepEqual(of(events, 'tool_execution_start').map(event => event.args), [{ description: '查一下\n第二行' }]);
  assert.deepEqual(of(events, 'subagent_update').map(event => event.agent.status), ['running', 'stopped']);
});

test('a used-up allowance is a rate limit with the time it comes back; other failures start with their status', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const at = Math.floor(Date.now() / 1000) + 3600;
  const failed = (message: string, codexErrorInfo: unknown) => ({ end: 'failed', error: { message, codexErrorInfo } });
  const limits = (primary: Row | null, secondary: Row | null) => note('account/rateLimits/updated', { rateLimits: { primary, secondary } });
  const error = async (steps: Step[]) => { const { errorMessage, resetsAt, recorded } = of(await s.say(steps), 'prompt_error')[0]!; return [errorMessage, resetsAt, recorded]; };
  assert.deepEqual(await error([failed('Quota exceeded.', 'usageLimitExceeded')]), ['402: Quota exceeded.', undefined, true]);
  assert.deepEqual(await error([limits({ usedPercent: 100, resetsAt: at }, { usedPercent: 100, resetsAt: at + 60 }), limits(null, null), failed('Hit your limit.', 'usageLimitExceeded')]),
    ['429: Hit your limit.', (at + 60) * 1000, true]);
  assert.deepEqual(await error([failed('unexpected status 401', { httpConnectionFailed: { httpStatusCode: 401 } })]), ['401: unexpected status 401', undefined, true]);
  assert.deepEqual(await error([failed('Signed out', 'unauthorized')]), ['401: Signed out', undefined, true]);
  assert.deepEqual(await error([failed('odd', 'other')]), ['odd', undefined, true]);
  const retried = await s.say([note('error', { willRetry: true, error: { message: 'Reconnecting... 2/5' } }), failed('at capacity', 'serverOverloaded')]);
  assert.deepEqual(of(retried, 'auto_retry_start'), [{ type: 'auto_retry_start', attempt: 2, maxAttempts: 5 }]);
  assert.deepEqual(texts(retried).at(-1), ['custom', '模型服务暂时不可用，也可能是账号限流，网关没有说明，已重试 2 次\n503: at capacity']);
});

test('usage counts what the cache gave apart; /compact compacts and says so', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  const counts = { totalTokens: 1234, inputTokens: 1200, cachedInputTokens: 200, cacheWriteInputTokens: 100, outputTokens: 34, reasoningOutputTokens: 5 };
  const events = await s.say([note('thread/tokenUsage/updated', { tokenUsage: { total: counts, last: { ...counts, totalTokens: 900 }, modelContextWindow: 475000 } })]);
  assert.deepEqual(of(events, 'context_usage'), [{ type: 'context_usage', usedTokens: 900, contextWindow: 475000,
    stats: { model: 'gpt-b', totals: { input: 900, output: 34, cacheRead: 200, cacheWrite: 100 } } }]);
  const compacted = await s.say('/compact');
  assert.deepEqual(texts(compacted), [['custom', '上下文已压缩']]);
  assert.equal((await h.sent('thread/compact/start')).length, 1);
});

test('the catalog lists the efforts a page can choose; a change of model drops an effort the new one does not have', T, async t => {
  const h = await setup(t);
  assert.deepEqual(await h.adapter.catalog!(h.cwd), { models: [{ id: 'gpt-a', name: 'GPT-A', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-b', name: 'GPT-B', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] }], defaultModel: { id: 'gpt-b' } });
  const s = await h.launch();
  assert.deepEqual(s.runtime.options!(), { model: { id: 'gpt-b' }, busy: false });
  await s.runtime.configure!({ effort: 'ultra' });
  await s.runtime.configure!({ model: { id: 'gpt-a' } });
  assert.deepEqual(s.runtime.options!(), { model: { id: 'gpt-a' }, effort: 'medium', busy: false });
  await s.runtime.configure!({ effort: 'high' });
  await s.runtime.configure!({ model: { id: 'gpt-b' } });
  await s.say('好');
  assert.deepEqual((await h.sent('turn/start')).map(row => [row.model, row.effort]), [['gpt-b', 'high']]);
});

test('Codex dying in the middle is reported, and the next message goes on in the same thread', T, async t => {
  const h = await setup(t);
  const s = await h.launch();
  await s.runtime.prompt(JSON.stringify([{ wait: 20 }, { die: true }]));
  assert.match(String(await s.exit), /Codex exited \(SIGKILL\)/);
  const again = await h.launch();
  await again.say('接着');
  const [first, second] = await h.sent('turn/start');
  assert.equal(second.threadId, first.threadId);
  await writeFile(join(h.stateDir, 'codex-session.json'), JSON.stringify({ version: 1, threadId: 'gone' }));
  await assert.rejects(h.launch(), { detail: 'no rollout found for thread id gone' });
});

test('an edit goes on from before the turn it names', T, async t => {
  const h = await setup(t);
  const s = await h.launch({ access: allowAll });
  await s.say('一');
  const { threadId } = (await h.sent('turn/start'))[0]!;
  await s.runtime.close();
  const again = await h.launch({ resumeAt: 'turn-1' });
  await again.runtime.close();
  assert.deepEqual(await h.sent('thread/revert'), [{ threadId, beforeTurnId: 'turn-1' }]);
});

test('a new sign-in gives the account another key', T, async t => {
  const h = await setup(t);
  const before = h.adapter.account!();
  assert.equal((await h.launch()).runtime.account, before.key);
  const saved = (codex: unknown) => writeFile(join(h.root, 'state', 'harness-accounts.json'), JSON.stringify({ codex }));
  await saved({ names: {}, marks: { default: 'second' } });
  const after = h.adapter.account!();
  assert.deepEqual([after.name, after.key === before.key], ['新的登录', false]);
  await saved({ names: { b: 'B' }, picked: 'b' });
  assert.equal(h.adapter.account!().name, 'B');
  await h.launch();
  const home = join(h.root, 'home', '.codex');
  assert.deepEqual((await h.log()).filter(line => line.argv).map(({ env }) => [env.CODEX_HOME, env.CODEX_SQLITE_HOME]),
    [[null, null], [join(home, 'polyforge-b'), home]]);
});

test("the list of agents goes between the rules and the agent's prompt", T, async t => {
  const h = await setup(t), agents = [{ id: 'coder', name: '写代码', note: '按要求改代码' }], input = { agentPrompt: '只看不改', agents };
  for (const more of [{}, {}, { stateDir: await mkdtemp(join(h.root, 'runtime-')), dispatch: { kind: 'step' as const, env: { CODEX_HOME: join(h.root, 'step'), HOME: join(h.root, 'home'), PATH: process.env.PATH! } } }]) {
    const { runtime, say } = await h.launch({ ...input, ...more });
    await say('好');
    await runtime.close();
  }
  const rules = sessionRules(undefined, '只看不改', ASK_IN_REPLY_RULES, agents), given = async (method: string) => (await h.sent(method)).map(params => params.developerInstructions);
  assert.deepEqual([await given('thread/start'), await given('thread/resume')], [[rules, undefined], [rules]]);
});
