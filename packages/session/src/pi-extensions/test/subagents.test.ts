// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// The Agent and steer_subagent tools with a fake `pi` and a fake Pi RPC peer (fixtures/fake-pi-rpc.mjs) behind the
// real guard: child arguments and start sequence, progress details the host projection accepts, foreground stop
// (abort first), crashes, background entries and wake, the host's stop, the host's death, recovery and shutdown,
// steering (tool, inbox, queue semantics, errors) and the no-nesting guard. No Pi needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { later, stop } from '../../../../../test/fixtures/teardown.ts';
import { piBackgroundAgent } from '../../pi-extensions.ts';
import { subagentProjection } from '../../tool-projection.ts';
import { procStartTime } from '../common.ts';
import type { ToolResult } from '../common.ts';
import { registerSubagents } from '../subagents/index.ts';
import { PassThrough } from 'node:stream';
import { spawnGuarded } from '../subagents/guard.ts';
import { BUILTIN_PROFILES } from '../subagents/profiles.ts';
import { createRpcChild } from '../subagents/rpc-child.ts';
import {
  SUBAGENT_ENTRY_TYPE, SUBAGENT_NOTIFICATION_TYPE, UPDATE_MAX_BYTES, childArgs, childEnv, parseAgentParams, piInvocation,
} from '../subagents/runtime.ts';
import { STEER_ENTRY_TYPE, steerLines } from '../subagents/steer.ts';
import { fakePi, groupAlive, pollUntil } from './helpers.ts';

type Context = { after(fn: () => unknown): void };
const fakeChild = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url));

async function setup(t: Context, graceMs = 2_000, extra: { abortWaitMs?: number; wakeTimeoutMs?: number; hostEnv?: NodeJS.ProcessEnv } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-'));
  const fake = fakePi();
  const agents = registerSubagents(fake.pi, {
    root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs, wakePollMs: 10, inboxScanMs: 50, hostEnv: {}, ...extra,
  })!;
  const ctx = fake.ctx('session-1', root);
  later(t, () => rm(root, { recursive: true, force: true }));
  later(t, () => fake.emit('session_shutdown', ctx));
  await fake.emit('session_start', ctx);
  const updates: ToolResult[] = [];
  /** The Agent tool as the model calls it. */
  const agent = (params: Record<string, unknown>, signal?: AbortSignal) =>
    fake.tools.get('Agent')!.execute('tool-1', params, signal, update => updates.push(update), ctx);
  /** In the foreground unless the test asks for the background: most tests here read the call's own result. */
  const call = (params: Record<string, unknown>, signal?: AbortSignal) => agent({ run_in_background: false, ...params }, signal);
  const steer = (agentId: string, message: unknown) =>
    fake.tools.get('steer_subagent')!.execute('tool-s', { agent_id: agentId, message }, undefined, undefined, ctx);
  return { root, fake, agents, ctx, agent, call, steer, updates };
}

const argvOf = (sessionFile: string) => JSON.parse(readFileSync(join(sessionFile, '..', 'argv.json'), 'utf8')) as string[];
const commandsOf = (agentDir: string) => readFileSync(join(agentDir, 'commands.jsonl'), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line) as Record<string, any>);

test('the child runs in RPC mode with a clean context: no extensions, skills, prompt templates or MCP, its own session dir', () => {
  const profile = BUILTIN_PROFILES.get('explore')!;
  const args = childArgs({ sessionDir: '/d/s/a', agentId: 'a', profile, model: 'p/m', thinking: 'off' });
  for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-approve', '--offline']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args.includes('--no-context-files'), false);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value('--mode'), 'rpc');
  assert.equal(value('--session-dir'), '/d/s/a');
  assert.equal(value('--session-id'), 'a');
  assert.equal(value('--tools'), 'read,grep,find,ls,bash');
  assert.equal(value('--model'), 'p/m');
  assert.equal(value('--thinking'), 'off');
  assert.match(value('--append-system-prompt'), /exploration subagent/);
  // The prompt goes as an RPC command, never on the command line.
  assert.equal(args.includes('--'), false);
  assert.equal(args.includes('-p'), false);
  assert.equal(args.includes('--no-session'), false);
});

test('a child (and everything it starts) carries POLYFORGE_SUBAGENT=1; there the extension registers nothing', async () => {
  assert.deepEqual(childEnv({ PATH: '/bin', HOME: '/h' }), { PATH: '/bin', HOME: '/h', POLYFORGE_SUBAGENT: '1' });
  const fake = fakePi();
  assert.equal(registerSubagents(fake.pi, { hostEnv: { POLYFORGE_SUBAGENT: '1' } }), undefined);
  assert.equal(fake.tools.size, 0);
  assert.equal(fake.handlers.size, 0);
  await fake.emit('session_start', fake.ctx());
  assert.deepEqual(fake.notes, [], 'no handshake: the host sees no subagents extension there');
  // Any other value is not a subagent.
  const host = fakePi();
  assert.ok(registerSubagents(host.pi, { hostEnv: { POLYFORGE_SUBAGENT: '0' } }));
  assert.equal(host.tools.size, 3);
});

test('two built-in profiles; general-purpose is the default with the full tool set', () => {
  assert.deepEqual([...BUILTIN_PROFILES.keys()], ['general-purpose', 'explore']);
  assert.deepEqual(BUILTIN_PROFILES.get('general-purpose')!.tools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
});

test('Agent parameters are checked', () => {
  assert.deepEqual(parseAgentParams({ description: ' d ', prompt: ' p ' }), { description: 'd', prompt: 'p' });
  assert.throws(() => parseAgentParams({ description: '', prompt: 'p' }), /description/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: '' }), /prompt/);
  // A well-formed name is checked against the built-ins and the custom types by execute (subagents-types.test.ts).
  assert.equal(parseAgentParams({ description: 'd', prompt: 'p', subagent_type: 'planner' }).subagent_type, 'planner');
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', subagent_type: 'no such/type' }), /unknown subagent_type "no such\/type"; available: general-purpose, explore/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', run_in_background: 'yes' }), /boolean/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'x'.repeat(101 * 1024) }), /exceeds 100 KiB/);
});

test('the child Pi is the one running this extension', () => {
  assert.deepEqual(piInvocation(fakeChild, '/usr/bin/node'), { command: '/usr/bin/node', args: [fakeChild] });
  assert.deepEqual(piInvocation('/$bunfs/root/pi', '/opt/pi/pi'), { command: '/opt/pi/pi', args: [] });
  assert.deepEqual(piInvocation('/nonexistent/pi-cli.js', '/usr/bin/node'), { command: 'pi', args: [] });
});

test('the extension registers Agent, steer_subagent and get_subagent_result and handshakes protocol 2 in RPC mode', async t => {
  const { fake } = await setup(t);
  assert.deepEqual([...fake.tools.keys()].sort(), ['Agent', 'get_subagent_result', 'steer_subagent']);
  const schema = fake.tools.get('Agent')!.parameters as any;
  assert.deepEqual(schema.required, ['description', 'prompt']);
  // No enum: custom types (and types added after the session started) are accepted, checked on each call.
  assert.equal(schema.properties.subagent_type.enum, undefined);
  assert.match(fake.tools.get('Agent')!.description, /- general-purpose: [\s\S]*- explore: /);
  const steer = fake.tools.get('steer_subagent')!;
  assert.deepEqual((steer.parameters as any).required, ['agent_id', 'message']);
  assert.match(steer.description, /after its current step ends/);
  assert.match(steer.description, /never interrupts/);
  assert.deepEqual(JSON.parse(fake.notes[0]),
    { polyforgeExtension: 'subagents', protocol: 2, version: '2.0.0', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] });
});

test('a foreground Agent streams details the host projection accepts and returns the child result', async t => {
  const { root, call, updates, fake } = await setup(t);
  const result = await call({ description: 'read a', prompt: 'ok', subagent_type: 'explore' });
  assert.equal(result.content[0].text, 'child result for ok');
  const details = result.details as any;
  assert.equal(details.status, 'completed');
  assert.ok(details.sessionFile.startsWith(join(root, 'subagents', 'session-1', details.agentId) + '/'));
  assert.ok(existsSync(details.sessionFile));
  const statuses = updates.map(update => (update.details as any).status);
  assert.equal(statuses[0], 'running');
  assert.equal(statuses.at(-1), 'completed');
  for (const update of updates) {
    const value = update.details as any;
    assert.equal(value.kind, 'polyforge-subagent');
    assert.equal(value.background, false);
    assert.equal(value.subagentType, 'explore');
    assert.ok(subagentProjection(value), JSON.stringify(value));
  }
  const last = updates.at(-1)!.details as any;
  const { status, toolCount, tools, result: projected } = subagentProjection(last)!;
  assert.deepEqual({ status, toolCount, tools, result: projected }, {
    status: 'completed', toolCount: 1, tools: [{ name: 'read', status: 'success', args: { path: 'a.txt' } }], result: 'child result for ok',
  });
  // The child received the clean-context flags, the parent's model and thinking level, and the prompt as a command
  // after steering mode `all` and get_state (its session file).
  const argv = argvOf(details.sessionFile);
  for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp']) assert.ok(argv.includes(flag), flag);
  assert.equal(argv.includes('--no-context-files'), false);
  assert.equal(argv[argv.indexOf('--mode') + 1], 'rpc');
  assert.equal(argv[argv.indexOf('--model') + 1], 'fixture/station-fixture');
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'off');
  const agentDir = join(details.sessionFile, '..');
  assert.deepEqual(commandsOf(agentDir).slice(0, 3).map(command => [command.type, command.mode ?? command.message ?? null]),
    [['set_steering_mode', 'all'], ['get_state', null], ['prompt', 'ok']]);
  assert.equal(commandsOf(agentDir).at(-1)!.type, 'clear_queue', 'nothing left queued when it settled: it finished');
  assert.deepEqual(JSON.parse(readFileSync(join(agentDir, 'env.json'), 'utf8')), { POLYFORGE_SUBAGENT: '1' });
  // A foreground agent writes running and completed entries (so it is in the running list and can be steered from
  // the page) and wakes nobody.
  assert.deepEqual(fake.entriesOf(SUBAGENT_ENTRY_TYPE).map(entry => [entry.status, entry.background, entry.agentId]),
    [['running', false, details.agentId], ['completed', false, details.agentId]]);
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'agent.json'), 'utf8')).background, false);
  assert.equal(fake.messages.length, 0);
});

test('progress updates stay under the host bound however many tool calls the child makes', async t => {
  const { call, updates } = await setup(t);
  const result = await call({ description: 'many', prompt: 'many' });
  for (const update of updates) {
    assert.ok(Buffer.byteLength(JSON.stringify(update)) <= UPDATE_MAX_BYTES);
    assert.ok((update.details as any).tools.length <= 12);
  }
  assert.equal((updates.at(-1)!.details as any).toolCount, 20);
  assert.match(result.content[0].text, /\[Result truncated at 32 KiB; the full transcript is .*\.jsonl\]$/);
});

test('a failing child makes the tool fail with its stderr; a model error with its message', async t => {
  const { call, updates } = await setup(t);
  await assert.rejects(call({ description: 'fail', prompt: 'fail' }), /Agent failed: The subagent exited with code 3/);
  assert.equal((updates.at(-1)!.details as any).status, 'failed');
  await assert.rejects(call({ description: 'error', prompt: 'error' }), /Agent failed: model exploded/);
});

test('a child that crashes mid-tool or exits before it settled fails only its own run; the session goes on', async t => {
  const { call, fake, agents } = await setup(t);
  await assert.rejects(call({ description: 'crash', prompt: 'crash' }), /Agent failed: The subagent exited with code 1/);
  await assert.rejects(call({ description: 'early', prompt: 'early-exit' }), /Agent failed: The subagent exited before it finished/);
  const bg = await call({ description: 'bg crash', prompt: 'crash', run_in_background: true });
  await agents.settled();
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE).filter(entry => entry.agentId === (bg.details as any).agentId).at(-1).status, 'failed');
  assert.match(fake.messages.at(-1)!.message.content, /failed: bg crash[\s\S]*exited with code 1/);
  // The extension (and the Pi it runs in) is unaffected.
  assert.equal((await call({ description: 'after', prompt: 'ok' })).content[0].text, 'child result for ok');
});

test('Stop (the tool signal) aborts a foreground child (queue taken back first) and it exits on its own', async t => {
  const { call, updates } = await setup(t, 10_000);
  const controller = new AbortController();
  const running = call({ description: 'hang', prompt: 'hang' }, controller.signal);
  await pollUntil(() => updates.some(update => (update.details as any).toolCount === 1), 'the child to start');
  const agentDir = join((updates.at(-1)!.details as any).sessionFile, '..');
  const childPid = Number(readFileSync(join(agentDir, 'pid'), 'utf8'));
  assert.notEqual(procStartTime(childPid), null);
  const started = Date.now();
  controller.abort();
  await assert.rejects(running, /Agent stopped/);
  // Well inside the 10 s grace: the abort ended it, not the guard's SIGTERM/SIGKILL.
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`);
  const types = commandsOf(agentDir).map(command => command.type);
  assert.deepEqual(types.slice(types.indexOf('prompt') + 1), ['clear_queue', 'abort']);
  const last = updates.at(-1)!.details as any;
  assert.equal(last.status, 'stopped');
  assert.equal(last.tools[0].status, 'error', 'the running tool was aborted');
  assert.ok(subagentProjection(last));
  await pollUntil(() => procStartTime(childPid) === null, 'the child to be gone');
});

test('a child that ignores SIGTERM is killed with its group after the grace period', async t => {
  // It ignores the abort and its stdin's end too: abort wait (300 ms), exit wait (2 s), then SIGTERM and the grace.
  const { call, updates } = await setup(t, 300, { abortWaitMs: 300 });
  const controller = new AbortController();
  const running = call({ description: 'stubborn', prompt: 'stubborn' }, controller.signal);
  await pollUntil(() => updates.some(update => (update.details as any).toolCount === 1), 'the child to start');
  const started = Date.now();
  controller.abort();
  await assert.rejects(running, /Agent stopped/);
  assert.ok(Date.now() - started < 4_500, `${Date.now() - started} ms`);
});

test('the guard report survives a busy reader and a child that exits mid-line (no false SIGKILL)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-guard-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const run = async (prompt: string) => {
    const lines: string[] = [];
    const child = spawnGuarded({
      command: process.execPath, args: [fakeChild, '--script', prompt],
      cwd: dir, env: process.env, onLine: line => lines.push(line),
    });
    // The reader stays busy while the child writes and exits, as a loaded test run (or a busy Pi) does.
    const until = Date.now() + 300;
    while (Date.now() < until) { /* busy */ }
    return { exit: await child.done, lines };
  };
  const many = await run('many');
  assert.deepEqual(many.exit, { code: 0, signal: null, reason: null });
  const events = many.lines.map(line => JSON.parse(line));
  assert.equal(events.at(-1).message.content[0].text.length, 50 * 1024, 'the last, largest line arrives whole');
  // A child that dies with output still queued, or mid-line: its exit status still arrives.
  assert.deepEqual((await run('abrupt')).exit, { code: 0, signal: null, reason: null });
  const partial = await run('partial');
  assert.deepEqual(partial.exit, { code: 0, signal: null, reason: null });
  assert.equal(partial.lines.at(-1), '{"type":"message_end","message":{"role":"assis');
});

test('a child stdout line past the 32 MiB limit is never read whole: the guard stops the child and reports line-limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-limit-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  // One line, then a longer one that never ends; the child itself would run on.
  const script = `process.stdout.write('{"type":"agent_start"}\\n' + 'x'.repeat(${32 * 1024 * 1024 + 1})); setInterval(() => {}, 1000)`;
  const child = spawnGuarded({ command: process.execPath, args: ['-e', script], cwd: dir, env: process.env, graceMs: 300,
    onLine: line => lines.push(line) });
  later(t, () => child.stop());
  const exit = await Promise.race([child.done, delay(20_000, 'still running', { ref: false })]);
  assert.equal(typeof exit === 'object' && exit.reason, 'line-limit');
  assert.deepEqual(lines, ['{"type":"agent_start"}']);
  await pollUntil(() => !groupAlive(child.pid), 'the group to be gone');
});

test('an Agent call whose child passed the line limit fails with that reason', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-limit-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const fake = fakePi();
  registerSubagents(fake.pi, { root, hostEnv: {}, spawn: () => ({ pid: 2 ** 22 + 5, start: null, ready: Promise.resolve(), stop: async () => {},
    stdin: new PassThrough(), done: Promise.resolve({ code: null, signal: 'SIGKILL', reason: 'line-limit' as const }) }) });
  const ctx = fake.ctx('session-1', root);
  await fake.emit('session_start', ctx);
  await assert.rejects(fake.tools.get('Agent')!.execute('tool-1', { description: 'huge', prompt: 'huge', run_in_background: false }, undefined, undefined, ctx),
    /^Error: Agent failed: The subagent wrote an output line longer than 32 MiB and was stopped\.$/);
});

test('a background Agent returns at once, writes running and completed entries, and wakes the idle session with its result', async t => {
  const { root, call, fake, agents } = await setup(t);
  fake.idle = false;
  const result = await call({ description: 'slow child', prompt: 'slow', run_in_background: true });
  assert.match(result.content[0].text, /^Started background agent [0-9a-f-]{36} \(general-purpose\): slow child/);
  assert.equal((result.details as any).status, 'running');
  assert.equal((result.details as any).background, true);
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.equal(running.status, 'running');
  assert.equal(running.toolCallId, 'tool-1');
  assert.equal(running.description, 'slow child');
  assert.equal(running.subagentType, 'general-purpose');
  assert.ok(running.sessionFile.startsWith(join(root, 'subagents', 'session-1', running.agentId) + '/'));
  assert.equal(procStartTime(running.childPid), running.childStart);
  await pollUntil(() => fake.entriesOf(SUBAGENT_ENTRY_TYPE).length === 2, 'the completed entry');
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE)[1].status, 'completed');
  await delay(60);
  assert.equal(fake.messages.length, 0, 'no wake mid-turn');
  fake.idle = true;
  await agents.settled();
  const { message, options } = fake.messages[0];
  assert.equal(message.customType, SUBAGENT_NOTIFICATION_TYPE);
  assert.match(message.content, /^Background agent `[0-9a-f-]{36}` \(general-purpose\) completed: slow child\nduration [0-9.]+s · transcript: .*\.jsonl\n\nResult:\nchild result for slow$/);
  assert.equal(/`([^`]+)`/.exec(message.content)![1], running.agentId);
  assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
  const record = JSON.parse(readFileSync(join(root, 'subagents', 'session-1', running.agentId, 'agent.json'), 'utf8'));
  assert.equal(record.status, 'completed');
});

test('a background agent\'s progress and its end reach the host after its call returned', async t => {
  const { agent, fake, agents } = await setup(t);
  const started = await agent({ description: 'slow child', prompt: 'slow' });
  await agents.settled();
  const reports = fake.notes.map(message => piBackgroundAgent({ type: 'extension_ui_request', method: 'notify', message })).filter(report => report !== undefined);
  assert.ok(reports.length > 1);
  for (const { type, toolCallId, toolName } of reports) assert.deepEqual([type, toolCallId, toolName], ['subagent_update', 'tool-1', 'Agent']);
  const cards = reports.map(report => subagentProjection(report.agent)!);
  assert.deepEqual([...new Set(cards.map(card => card.status))], ['running', 'completed']);
  assert.ok(cards.every(card => card.background && card.agentId === (started.details as { agentId: string }).agentId));
  assert.equal(cards.at(-1)!.result, 'child result for slow');
});

const statusOf = (result: ToolResult) => (result.details as { status: string }).status;
const wakesOf = (fake: ReturnType<typeof fakePi>) => fake.messages.map(({ message, options }) =>
  [message.customType, /completed: (.*)/.exec(message.content)?.[1], options?.deliverAs, options?.triggerTurn]);

test('a session\'s Agent calls run in the background by default: each of several wakes the session once, as it ends', async t => {
  const { agent, fake, agents } = await setup(t);
  const started = await Promise.all([['one', 'sa2:wait 600'], ['two', 'ok'], ['three', 'sa2:wait 300']]
    .map(([description, prompt]) => agent({ description, prompt })));
  assert.deepEqual(started.map(statusOf), ['running', 'running', 'running']);
  assert.ok(started.every(result => /do not wait or poll for it/.test(result.content[0].text)));
  await pollUntil(() => fake.messages.length >= 3, 'three wakes', 20_000);
  await agents.settled();
  assert.deepEqual(wakesOf(fake).sort(), ['one', 'three', 'two'].map(name => [SUBAGENT_NOTIFICATION_TYPE, name, 'followUp', true]));
});

test('agents that end while the session stays busy are queued as follow-ups once the wait for idle is over', async t => {
  const { agent, fake, agents } = await setup(t, 2_000, { wakeTimeoutMs: 300 });
  fake.idle = false;
  await agent({ description: 'one', prompt: 'ok' });
  await agent({ description: 'two', prompt: 'ok' });
  await agents.settled();
  assert.deepEqual(wakesOf(fake).sort(), ['one', 'two'].map(name => [SUBAGENT_NOTIFICATION_TYPE, name, 'followUp', true]));
});

test('a workflow step\'s Agent calls default to the background too, and its tools say the same as a session\'s', async t => {
  const { agent, fake, agents } = await setup(t, 2_000, { hostEnv: { PF_STEP: 'build' } });
  const result = await agent({ description: 'unit', prompt: 'ok' });
  assert.equal(statusOf(result), 'running');
  await agents.settled();
  assert.deepEqual(wakesOf(fake), [[SUBAGENT_NOTIFICATION_TYPE, 'unit', 'followUp', true]]);
  assert.equal(statusOf(await agent({ description: 'unit', prompt: 'ok', run_in_background: false })), 'completed');
  const session = (await setup(t)).fake;
  const words = (from: typeof fake) => ['Agent', 'get_subagent_result'].map(name => {
    const tool = from.tools.get(name)!;
    // The list of types differs: a step has no custom ones to manage.
    return JSON.stringify([tool.description.split('Available subagent_type')[0], tool.promptGuidelines, tool.parameters]);
  });
  assert.deepEqual(words(fake), words(session));
  assert.match(words(fake)[0], /in the background by default[\s\S]*end your turn/);
  assert.doesNotMatch(words(fake).join(), /timeout_seconds|[Ww]ith wait/);
});

test('the host stops a background Agent with SIGTERM to its guard: stopped entry and a wake', async t => {
  const { call, fake, agents } = await setup(t);
  await call({ description: 'hang', prompt: 'hang', run_in_background: true });
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.equal(procStartTime(running.childPid), running.childStart);
  process.kill(running.childPid, 'SIGTERM');
  await pollUntil(() => fake.entriesOf(SUBAGENT_ENTRY_TYPE).length === 2, 'the stopped entry');
  await agents.settled();
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE)[1].status, 'stopped');
  assert.match(fake.messages[0].message.content, /was stopped: hang/);
  assert.equal(groupAlive(running.childPid), false);
});

test('session_shutdown stops background agents: stopped entries, no wake', async t => {
  const { call, fake, ctx, agents } = await setup(t);
  await call({ description: 'hang', prompt: 'hang', run_in_background: true });
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  await fake.emit('session_shutdown', ctx);
  await agents.settled();
  assert.equal(groupAlive(running.childPid), false);
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE).at(-1).status, 'stopped');
  assert.equal(fake.messages.length, 0);
  await assert.rejects(call({ description: 'late', prompt: 'ok' }), /shutting down/);
});

test('session_start marks an orphaned running background agent interrupted; a live guard is left alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-recover-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const write = (agentId: string, childPid: number, childStart: number | null) => {
    const dir = join(root, 'subagents', 'session-1', agentId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      agentId, sessionId: 'session-1', toolCallId: 't', description: agentId, subagentType: 'explore', status: 'running',
      startedAt: 1, endedAt: null, sessionFile: null, childPid, childStart, error: null,
    }));
  };
  write('dead', 2 ** 22 + 3, 7);
  write('alive', process.pid, procStartTime(process.pid));
  const fake = fakePi();
  registerSubagents(fake.pi, { root });
  await fake.emit('session_start', fake.ctx('session-1', root));
  const entries = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.deepEqual(entries.map(entry => [entry.agentId, entry.status]), [['dead', 'interrupted']]);
  assert.match(entries[0].error, /Interrupted/);
  assert.equal(fake.messages.length, 0);
});

test('the guard takes the child and its group down when the parent Pi is SIGKILLed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-host-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const lib = fileURLToPath(new URL('../subagents/guard.ts', import.meta.url));
  const hostPath = join(dir, 'host.mts');
  await writeFile(hostPath, `import { spawnGuarded } from ${JSON.stringify(lib)};
const child = spawnGuarded({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000); process.on("SIGTERM", () => {})'],
  cwd: ${JSON.stringify(dir)}, env: process.env, graceMs: 300, onLine: () => {} });
await child.ready;
process.stdout.write('READY ' + child.pid + '\\n');
setInterval(() => {}, 1000);
`);
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hostPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  later(t, () => stop(host));
  let output = '';
  host.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  await pollUntil(() => /READY \d+/.test(output), 'the host to report its child');
  const pgid = Number(/READY (\d+)/.exec(output)![1]);
  assert.ok(groupAlive(pgid));
  process.kill(host.pid!, 'SIGKILL');
  await pollUntil(() => !groupAlive(pgid), 'the group to die with its host');
});

// ---- Steering ------------------------------------------------------------------------------------------------------

/** A fake RPC peer for rpc-child.ts alone: the commands it was sent, and a way to answer and emit. */
function rpcPeer(prompt = 'task') {
  const stdin = new PassThrough();
  const sent: Record<string, any>[] = [];
  let buffer = '';
  stdin.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line) sent.push(JSON.parse(line));
  });
  const events: Record<string, unknown>[] = [];
  const phases: string[] = [];
  const failures: string[] = [];
  const child = createRpcChild({ stdin, prompt, onEvent: event => events.push(event), onPhase: phase => phases.push(phase),
    onFailure: message => failures.push(message), abortWaitMs: 200 });
  const flush = () => delay(5);
  const last = (type: string) => sent.findLast(command => command.type === type)!;
  const answer = (command: Record<string, any>, extra: Record<string, unknown> = {}) =>
    child.line(JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, ...extra }));
  return { child, stdin, sent, events, phases, failures, flush, last, answer };
}

test('rpc-child: start sequence; a steer before the prompt is accepted waits for it, then goes to Pi in order', async () => {
  const peer = rpcPeer();
  await peer.flush();
  assert.deepEqual(peer.sent.map(command => command.type), ['set_steering_mode', 'get_state', 'prompt']);
  assert.equal(peer.sent[0].mode, 'all');
  assert.equal(peer.child.phase, 'starting');
  const first = peer.child.steer('one');
  const second = peer.child.steer('two');
  await peer.flush();
  assert.equal(peer.sent.filter(command => command.type === 'steer').length, 0, 'held until the prompt is accepted');
  peer.answer(peer.last('prompt'), { data: { disposition: 'started' } });
  await peer.flush();
  assert.equal(peer.child.phase, 'running');
  const steers = peer.sent.filter(command => command.type === 'steer');
  assert.deepEqual(steers.map(command => command.message), ['one', 'two']);
  for (const command of steers) peer.answer(command, { data: { disposition: 'queued' } });
  assert.deepEqual(await Promise.all([first, second]), ['queued', 'queued']);
  // Events that are not responses to its own commands go to onEvent.
  peer.child.line(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'bash' }));
  assert.equal(peer.events.at(-1)!.type, 'tool_execution_start');
});

test('rpc-child: at agent_settled what is still queued (and what arrived meanwhile) becomes one more prompt; then it finishes', async () => {
  const peer = rpcPeer();
  await peer.flush();
  peer.answer(peer.last('prompt'), { data: { disposition: 'started' } });
  const late = peer.child.steer('queued while idle');
  await peer.flush();
  peer.answer(peer.last('steer'), { data: { disposition: 'queued' } });
  assert.equal(await late, 'queued');
  peer.child.line(JSON.stringify({ type: 'agent_settled' }));
  await peer.flush();
  assert.equal(peer.child.phase, 'settling');
  const meanwhile = peer.child.steer('typed while settling');
  peer.answer(peer.last('clear_queue'), { data: { steering: ['queued while idle'], followUp: [] } });
  await peer.flush();
  assert.equal(peer.last('prompt').message, 'queued while idle\n\ntyped while settling');
  assert.equal(peer.child.phase, 'starting');
  peer.answer(peer.last('prompt'), { data: { disposition: 'started' } });
  assert.equal(await meanwhile, 'queued');
  assert.equal(peer.child.phase, 'running');
  // Settled with nothing queued: stdin closes (Pi's orderly exit) and later steers are refused as ended.
  peer.child.line(JSON.stringify({ type: 'agent_settled' }));
  await peer.flush();
  peer.answer(peer.last('clear_queue'), { data: { steering: [], followUp: [] } });
  await peer.flush();
  assert.equal(peer.child.phase, 'finishing');
  assert.equal(peer.stdin.writableEnded, true);
  await assert.rejects(peer.child.steer('too late'), { name: 'Error', code: 'ended' } as any);
  peer.child.exited();
  assert.equal(peer.child.phase, 'ended');
  await assert.rejects(peer.child.steer('later still'), /finished/);
});

test('rpc-child: abort takes the queue back, aborts, and closes stdin once settled (or after the wait); a refused prompt fails the run', async () => {
  const peer = rpcPeer();
  await peer.flush();
  peer.answer(peer.last('prompt'), { data: { disposition: 'started' } });
  const aborting = peer.child.abort();
  await peer.flush();
  assert.deepEqual(peer.sent.slice(-2).map(command => command.type), ['clear_queue', 'abort']);
  await assert.rejects(peer.child.steer('during abort'), /finished/);
  peer.child.line(JSON.stringify({ type: 'agent_settled' }));
  await aborting;
  assert.equal(peer.stdin.writableEnded, true);
  assert.equal(peer.sent.filter(command => command.type === 'prompt').length, 1, 'nothing replayed after a stop');

  const silent = rpcPeer();
  await silent.flush();
  silent.answer(silent.last('prompt'), { data: { disposition: 'started' } });
  const started = Date.now();
  await silent.child.abort();
  assert.ok(Date.now() - started >= 150, 'waited for the settle');
  assert.equal(silent.stdin.writableEnded, true);

  const refused = rpcPeer();
  await refused.flush();
  const held = refused.child.steer('held');
  refused.child.line(JSON.stringify({ type: 'response', id: refused.last('prompt').id, command: 'prompt', success: false, error: 'No model' }));
  await assert.rejects(held, /finished/);
  assert.match(refused.failures[0], /The prompt was refused by the subagent: No model/);
  assert.equal(refused.stdin.writableEnded, true);
});

test('steer_subagent: two steers during one step arrive together at the next step boundary, never interrupting the tool', async t => {
  const { call, steer, fake, agents, root } = await setup(t);
  const started = await call({ description: 'steps', prompt: 'steps 600', run_in_background: true });
  const agentId = (started.details as any).agentId as string;
  const agentDir = join(root, 'subagents', 'session-1', agentId);
  await pollUntil(() => existsSync(join(agentDir, 'commands.jsonl')) && commandsOf(agentDir).some(command => command.type === 'prompt'), 'the prompt');
  await delay(100);
  const result = await steer(agentId, '  STEER-A  ');
  assert.match(result.content[0].text, /^Steer queued for agent [0-9a-f-]{36}\. It reaches the agent after its current step ends/);
  assert.deepEqual(result.details, { kind: 'polyforge-subagent-steer', agentId, disposition: 'queued' });
  await steer(agentId, 'STEER-B');
  await agents.settled();
  const notice = fake.messages.at(-1)!.message.content;
  assert.match(notice, /completed: steps/);
  // Both after the task, together (steering mode all), and the first tool ran to its end.
  assert.match(notice, /final; users seen=\["steps 600","STEER-A","STEER-B"\]/);
  const transcript = readFileSync(readdirSessionFile(agentDir), 'utf8');
  assert.ok(transcript.indexOf('STEER-A') > 0);
  // Model steers are recorded, not repeated to the model in the notification.
  assert.deepEqual(fake.entriesOf(STEER_ENTRY_TYPE).map(entry => [entry.agentId, entry.by, entry.text, entry.disposition]),
    [[agentId, 'model', 'STEER-A', 'queued'], [agentId, 'model', 'STEER-B', 'queued']]);
  assert.doesNotMatch(notice, /The user steered/);
});

function readdirSessionFile(agentDir: string): string {
  const name = readdirSync(agentDir).find(file => file.endsWith('.jsonl') && file !== 'commands.jsonl')!;
  return join(agentDir, name);
}

test('a steer that lands in the final step (Pi would leave it queued) is replayed as one more prompt before the agent finishes', async t => {
  const { call, steer, agents, fake, root } = await setup(t);
  const started = await call({ description: 'late', prompt: 'steps 50 600', run_in_background: true });
  const agentId = (started.details as any).agentId as string;
  const agentDir = join(root, 'subagents', 'session-1', agentId);
  // After both step boundaries (2 × 50 ms), during the 600 ms final step.
  await delay(350);
  await steer(agentId, 'STEER-LATE');
  await agents.settled();
  const prompts = commandsOf(agentDir).filter(command => command.type === 'prompt').map(command => command.message);
  assert.deepEqual(prompts, ['steps 50 600', 'STEER-LATE']);
  assert.match(fake.messages.at(-1)!.message.content, /completed: late[\s\S]*Result:\nfollowed up: STEER-LATE/);
});

test('steer_subagent errors: invalid message, unknown id, another session, already finished, run by another Pi process', async t => {
  const { call, steer, root } = await setup(t);
  const done = await call({ description: 'quick', prompt: 'ok' });
  const doneId = (done.details as any).agentId as string;
  await assert.rejects(steer(doneId, '   '), /message must be a non-empty string/);
  await assert.rejects(steer(doneId, 'x'.repeat(8 * 1024 + 1)), /exceeds 8 KiB/);
  await assert.rejects(steer('00000000-0000-4000-8000-000000000000', 'hi'), /no agent 00000000-0000-4000-8000-000000000000 was started in this session/);
  await assert.rejects(steer('../escape', 'hi'), /unknown agent_id/);
  await assert.rejects(steer(doneId, 'hi'), new RegExp(`Agent ${doneId} has already finished \\(completed\\)`));
  // A running agent of another session is unknown here.
  const fake2 = fakePi();
  const other = registerSubagents(fake2.pi, { root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs: 2_000, hostEnv: {} })!;
  const ctx2 = fake2.ctx('session-2', root);
  await fake2.emit('session_start', ctx2);
  later(t, () => fake2.emit('session_shutdown', ctx2));
  const hang = await fake2.tools.get('Agent')!.execute('t2', { description: 'hang', prompt: 'hang', run_in_background: true }, undefined, undefined, ctx2);
  const hangId = (hang.details as any).agentId as string;
  await assert.rejects(steer(hangId, 'hi'), /no agent .* was started in this session/);
  await other.steer({ sessionId: 'session-2', agentId: hangId, message: 'fine', by: 'model' });
  // A record on disk that another live process runs.
  const dir = join(root, 'subagents', 'session-1', 'foreign');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent.json'), JSON.stringify({ agentId: 'foreign', sessionId: 'session-1', status: 'running',
    childPid: process.pid, childStart: procStartTime(process.pid) }));
  await assert.rejects(steer('foreign', 'hi'), /run by another Pi process/);
});

/** Writes a steer request into an agent's inbox as the host does; resolves with its answer. */
async function inboxRequest(agentDir: string, message: unknown): Promise<any> {
  const id = crypto.randomUUID();
  const inbox = join(agentDir, 'inbox');
  writeFileSync(join(inbox, `${id}.tmp`), JSON.stringify({ message }));
  const { renameSync } = await import('node:fs');
  renameSync(join(inbox, `${id}.tmp`), join(inbox, `${id}.req.json`));
  const ack = join(inbox, `${id}.ack.json`);
  await pollUntil(() => existsSync(ack), 'the ack', 5_000);
  assert.equal(existsSync(join(inbox, `${id}.req.json`)), false, 'the request was taken');
  return JSON.parse(readFileSync(ack, 'utf8'));
}

test('a steer from the host inbox reaches the agent, is recorded as the user\'s and is listed in the completion notification', async t => {
  const { call, fake, agents, root } = await setup(t);
  const started = await call({ description: 'page steer', prompt: 'steps 500', run_in_background: true });
  const agentId = (started.details as any).agentId as string;
  const agentDir = join(root, 'subagents', 'session-1', agentId);
  assert.deepEqual(await inboxRequest(agentDir, 'USER-STEER from the page'), { disposition: 'queued' });
  assert.deepEqual((await inboxRequest(agentDir, '')).error, 'invalid');
  await agents.settled();
  assert.deepEqual(fake.entriesOf(STEER_ENTRY_TYPE).map(entry => [entry.by, entry.text]), [['user', 'USER-STEER from the page']]);
  const notice = fake.messages.at(-1)!.message.content;
  assert.match(notice, /users seen=\["steps 500","USER-STEER from the page"\]/);
  assert.match(notice, /The user steered this agent once while it ran \(it followed these instructions too\):\n- USER-STEER from the page$/);
  // After the end nobody watches the inbox: the host sees agent.json is no longer running and refuses before writing.
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'agent.json'), 'utf8')).status, 'completed');
});

test('stale inbox requests (from an earlier run) are answered ended at start; a foreground agent can be steered from the page', async t => {
  const { call, updates, root } = await setup(t);
  const running = call({ description: 'fg', prompt: 'steps 500' });
  await pollUntil(() => updates.some(update => (update.details as any).sessionFile), 'the session file');
  const agentDir = join(join((updates.at(-1)!.details as any).sessionFile, '..'));
  assert.deepEqual(await inboxRequest(agentDir, 'FG-USER-STEER'), { disposition: 'queued' });
  const result = await running;
  assert.match(result.content[0].text, /users seen=\["steps 500","FG-USER-STEER"\]/);
  assert.match(result.content[0].text, /The user steered this agent once while it ran[^\n]*\n- FG-USER-STEER$/);
  // A request left in an inbox before a run starts there belongs to no run.
  const { openInbox } = await import('../subagents/steer.ts');
  const dir = join(root, 'stale-agent');
  mkdirSync(join(dir, 'inbox'), { recursive: true });
  const id = crypto.randomUUID();
  writeFileSync(join(dir, 'inbox', `${id}.req.json`), JSON.stringify({ message: 'old' }));
  const inbox = openInbox(dir, async () => ({ disposition: 'queued' }), 60_000);
  assert.equal(JSON.parse(readFileSync(join(dir, 'inbox', `${id}.ack.json`), 'utf8')).error, 'ended');
  // One that arrives as the run ends (before any scan saw it) is answered by close().
  const late = crypto.randomUUID();
  writeFileSync(join(dir, 'inbox', `${late}.req.json`), JSON.stringify({ message: 'late' }));
  inbox.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'inbox', `${late}.ack.json`), 'utf8')), { error: 'ended', message: 'The subagent has finished.' });
});

test('steerLines lists at most the latest three user steers, flattened and cut to 1 KiB', () => {
  assert.deepEqual(steerLines([{ by: 'model', text: 'm', at: 1, disposition: 'queued' }]), []);
  const notes = ['a', 'b\nc', 'd', 'x'.repeat(2000)].map((text, index) => ({ by: 'user' as const, text, at: index, disposition: 'queued' as const }));
  const lines = steerLines(notes);
  assert.equal(lines[1], 'The user steered this agent 4 times while it ran (it followed these instructions too):');
  assert.equal(lines[2], '(1 earlier steer not shown)');
  assert.deepEqual(lines.slice(3, 5), ['- b c', '- d']);
  assert.equal(lines[5].length, 2 + 1024);
});

test('a stop drops what is queued: a steer after Stop is refused as ended', async t => {
  const { call, steer, updates } = await setup(t);
  const controller = new AbortController();
  const running = call({ description: 'hang', prompt: 'hang' }, controller.signal);
  await pollUntil(() => updates.some(update => (update.details as any).toolCount === 1), 'the child to start');
  const agentId = (updates.at(-1)!.details as any).agentId as string;
  controller.abort();
  await assert.rejects(steer(agentId, 'after stop'), /has already finished/);
  await assert.rejects(running, /Agent stopped/);
});

test('a guard killed outright: the extension closes the child\'s stdin and takes what is left of its group down', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-guardkill-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const sessionDir = join(dir, 'agent');
  const child = spawnGuarded({ command: process.execPath, args: [fakeChild, '--session-dir', sessionDir, '--session-id', 'a'],
    cwd: dir, env: process.env, graceMs: 300, onLine: () => {} });
  await child.ready;
  await pollUntil(() => existsSync(join(sessionDir, 'pid')), 'the child to start');
  const childPid = Number(readFileSync(join(sessionDir, 'pid'), 'utf8'));
  // The child reads commands from the extension through the guard's stdin.
  child.stdin.write(`${JSON.stringify({ type: 'get_state', id: 'x' })}\n`);
  await pollUntil(() => existsSync(join(sessionDir, 'commands.jsonl')), 'the child to read a command');
  process.kill(child.pid, 'SIGKILL');
  const exit = await child.done;
  assert.equal(exit.signal, 'SIGKILL');
  assert.equal(child.stdin.destroyed, true);
  await pollUntil(() => procStartTime(childPid) === null, 'the child to be gone');
  assert.equal(groupAlive(child.pid), false);
});
