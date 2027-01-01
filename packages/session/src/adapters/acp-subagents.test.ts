// carries: packages/session/src/agy-background.ts packages/session/src/adapters/agy-subagents.ts packages/session/src/adapters/acp.ts packages/session/src/harness/antigravity.ts packages/session/src/adapters/fixtures/acp.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { presets } from '../access/index.ts';
import { createAntigravityAdapter } from '../harness/antigravity.ts';
import type { RuntimeInput } from './types.ts';

const opts = { timeout: 30_000 };
const [a, b, c] = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map(first => `${first}-0000-4000-8000-000000000000`) as [string, string, string];
type Event = Record<string, any>;
type Step = [string, ...unknown[]];

async function world(t: TestContext, access: RuntimeInput['access'] = presets['allow-all']) {
  const root = mkdtempSync(join(tmpdir(), 'pf-agy-agents-')), bin = join(root, 'acp.mjs'), home = process.env.HOME;
  later(t, () => { process.env.HOME = home; rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  process.env.HOME = root;
  copyFileSync(new URL('./fixtures/acp.mjs', import.meta.url), bin);
  chmodSync(bin, 0o755);
  const start = async () => {
    const events: Event[] = [];
    const runtime = await createAntigravityAdapter(() => bin, root).start({ id: randomUUID(), cwd: root, stateDir: join(root, 'state'), access,
      onEvent: event => events.push(event), onExit() {} });
    later(t, () => runtime.close());
    const card = (call: string) => events.findLast(event => event.type === 'subagent_update' && event.toolCallId === call)?.agent;
    return { events, runtime, card,
      play: (...steps: Step[]) => runtime.prompt(`agents ${JSON.stringify(steps)}`),
      idle: () => eventually(() => assert.equal(runtime.options!().busy, false)),
      shows: (call: string, expected: object) => eventually(() => assert.partialDeepStrictEqual(card(call) ?? {}, expected)),
      calls: () => events.flatMap(event => event.type === 'tool_execution_start' ? [[event.toolCallId, event.toolName, event.args?.description]] : []),
      tasks: () => new Map(events.flatMap(event => event.type === 'background_task' ? [[event.taskId, [event.label, event.status]]] : [])),
      said: () => events.flatMap(event => event.type === 'message_end' && event.message.role === 'assistant' ? [event.message.content.map((block: Event) => block.text).join('')] : []),
    };
  };
  return { start, ...await start() };
}

test('two sub-agents of one name and one task are two cards, each with its own calls, and none of those in the conversation', opts, async t => {
  const { play, idle, card, calls, tasks, events } = await world(t);
  await play(['spawn', 'call_1', 'Sleeper', a, 'Sleep.'], ['spawn', 'call_2', 'Sleeper', b, 'Sleep.'], ['below', a, c],
    ['run', b, 'x', 'sleep 1'], ['run', a, 'x', 'sleep 1'], ['run', c, 'x', 'echo below'], ['ran', c, 'x'], ['ran', b, 'x'], ['run', b, 'y', 'sleep 2'], ['ran', b, 'y'], ['ran', a, 'x'],
    ['letter', b, 'B slept.'], ['letter', a, 'A slept.']);
  await idle();
  assert.deepEqual(calls(), [['call_1', 'Agent', 'Sleeper'], ['call_2', 'Agent', 'Sleeper 2']]);
  assert.partialDeepStrictEqual(events.find(event => event.type === 'tool_execution_start')!.args, { prompt: 'Sleep.', subagent_type: 'self' });
  assert.partialDeepStrictEqual(card('call_1'), { status: 'completed', toolCount: 1, agentId: a, result: 'A slept.', background: true });
  assert.partialDeepStrictEqual(card('call_2'), { status: 'completed', toolCount: 2, agentId: b, result: 'B slept.' });
  assert.deepEqual([...tasks()], [[a, ['Sleeper', 'completed']], [b, ['Sleeper 2', 'completed']]]);
  assert.ok(events.filter(event => event.type === 'background_task').every(event => event.detail === 'transcript'));
  assert.ok(events.findLastIndex(event => event.type === 'background_task') < events.findIndex(event => event.type === 'agent_settled'));
});

test('the one that reports first is done first, while the main model says nothing', opts, async t => {
  const { play, card, shows, tasks, said, runtime } = await world(t);
  await play(['spawn', 'call_1', 'Quick', a], ['spawn', 'call_2', 'Slow', b], ['wait', 50], ['letter', a, '42'], ['wait', 2500], ['letter', b, 'late'], ['hold']);
  await shows('call_1', { status: 'completed', result: '42', agentId: a, toolCount: 0 });
  assert.partialDeepStrictEqual(card('call_2'), { status: 'running', agentId: b });
  assert.deepEqual(tasks().get(b), ['Slow', 'running']);
  await shows('call_2', { status: 'completed', result: 'late' });
  assert.deepEqual([said(), runtime.options!().busy], [[], true]);
});

test('a second letter replaces the first, whether or not it worked in between; one without a letter ends with the turn', opts, async t => {
  const { play, idle, shows, card, events } = await world(t);
  await play(['spawn', 'call_1', 'Twice', a], ['spawn', 'call_2', 'Silent', b], ['letter', a, 'halfway'], ['wait', 1200], ['run', a, 'x', 'ls'], ['ran', a, 'x'], ['wait', 300],
    ['letter', a, 'one'], ['wait', 5], ['letter', a, 'two'], ['wait', 1200], ['letter', a, 'three']);
  await shows('call_1', { status: 'completed', result: 'halfway' });
  await shows('call_1', { status: 'running', toolCount: 1 });
  await shows('call_1', { status: 'completed', result: 'two' });
  await idle();
  assert.partialDeepStrictEqual(card('call_1'), { status: 'completed', result: 'three' });
  const last = events.filter(event => event.type === 'subagent_update' && event.toolCallId === 'call_1').slice(-2);
  assert.deepEqual(last.map(({ agent, record }) => [agent.status, agent.result, record]), [['completed', 'two', true], ['completed', 'three', true]]);
  assert.deepEqual([card('call_2').status, card('call_2').result], ['completed', undefined]);
});

test('a card to confirm names the sub-agent that asks, and one that is refused is stopped', opts, async t => {
  const { play, idle, card, shows, events, runtime } = await world(t, presets.ask);
  await play(['spawn', 'call_1', 'Sleeper', a], ['spawn', 'call_2', 'Sleeper', b], ['ask', b, 'x', 'git push'], ['ask', a, 'x', 'git push'], ['letter', a, 'Pushed.'], ['wait', 1500]);
  for (const [at, confirmed, agent] of [[0, false, 'Sleeper 2'], [1, true, 'Sleeper']] as const) {
    await eventually(() => assert.equal(events.filter(event => event.type === 'extension_ui_request').length, at + 1));
    const asked = events.findLast(event => event.type === 'extension_ui_request')!;
    assert.equal(asked.agent, agent);
    await runtime.answer!(asked.id, { confirmed });
  }
  await shows('call_2', { status: 'stopped' });
  await idle();
  assert.deepEqual([card('call_1').status, card('call_2').status], ['completed', 'stopped']);
});

for (const [name, deaf] of [['agy that stops', []], ['agy that does not answer', [['deaf']]]] as [string, Step[]][]) {
  test(`stopping ends those still running, not the one that reported: ${name}`, opts, async t => {
    const { play, idle, card, shows, tasks, runtime, events } = await world(t);
    await play(...deaf, ['spawn', 'call_1', 'Done', a], ['spawn', 'call_2', 'Busy', b], ['run', b, 'x', 'sleep 60'], ['letter', a, 'Here it is.'], ['hold']);
    await shows('call_2', { toolCount: 1 });
    await eventually(() => assert.ok(tasks().has(a)));
    await runtime.abort();
    assert.partialDeepStrictEqual(card('call_1'), { status: 'completed', result: 'Here it is.' });
    assert.partialDeepStrictEqual(card('call_2'), { status: 'stopped', toolCount: 1 });
    assert.deepEqual([...tasks().values()], [['Done', 'completed'], ['Busy', 'stopped']]);
    if (deaf.length) return;
    const from = events.length;
    await play(['letter', b, 'Written before the stop.', 60_000], ['say', 'next']);
    await idle();
    assert.deepEqual(events.slice(from).map(event => event.type).filter(type => /tool|subagent|background/.test(type)), []);
  });
}

test('a process that dies leaves its sub-agents stopped', opts, async t => {
  const { play, shows, runtime, card } = await world(t);
  await play(['spawn', 'call_1', 'Busy', a], ['run', a, 'x', 'sleep 60'], ['hold']);
  await shows('call_1', { toolCount: 1 });
  await runtime.close();
  assert.equal(card('call_1').status, 'stopped');
});

test('once stopped, a turn takes no more cards and changes none; what the main model says last stays', opts, async t => {
  const { play, idle, runtime, events, card, calls, said } = await world(t);
  await play(['spawn', 'call_1', 'Busy', a], ['dispatch', 'call_2', 'Half'], ['late', ['dispatched', 'call_2', 'failed'], ['dispatch', 'call_3', 'Late'], ['say', 'last words']], ['hold']);
  await eventually(() => assert.equal(calls().length, 2));
  await runtime.abort();
  assert.deepEqual([card('call_1').status, card('call_2').status, card('call_3')], ['stopped', 'stopped', undefined]);
  assert.deepEqual([calls().map(([id]) => id), said()], [['call_1', 'call_2'], ['last words']]);
  const from = events.length;
  await play(['tell', a, 'Go on.'], ['run', a, 'x', 'ls'], ['dispatched', 'call_1', 'failed'], ['dispatched', 'call_2', 'failed'], ['dispatched', 'call_3', 'failed'], ['say', 'next']);
  await idle();
  assert.deepEqual(events.slice(from).flatMap(event => event.type.startsWith('tool_execution') ? [event.toolName] : []), ['Run send_message', 'Run send_message']);
  assert.equal(card('call_1').status, 'completed');
});

test('a start that fails at once has failed, and one the process died in is over', opts, async t => {
  const { play, idle, card, events, runtime } = await world(t);
  await play(['dispatch', 'call_1', 'Refused', 'failed'], ['dispatch', 'call_2', 'Refused later'], ['dispatched', 'call_2', 'failed']);
  await idle();
  assert.deepEqual([card('call_1').status, card('call_2').status], ['failed', 'failed']);
  await play(['dispatch', 'call_3', 'Cut off'], ['wait', 50], ['die']);
  await eventually(() => assert.equal(runtime.access!(), undefined));
  const rest = events.filter(event => event.toolCallId === 'call_3').map(event => [event.type, event.agent?.status]);
  assert.deepEqual(rest, [['tool_execution_start', undefined], ['subagent_update', 'running'], ['tool_execution_end', undefined], ['subagent_update', 'stopped']]);
});

test('one that ended goes on with its own card in a later turn, and after a restart', opts, async t => {
  const h = await world(t);
  await h.play(['spawn', 'call_1', 'Sleeper', a], ['wait', 5], ['spawn', 'call_2', 'Sleeper', b], ['letter', a, 'one'], ['letter', b, 'one']);
  await h.idle();
  await h.play(['tell', b, 'Once more.'], ['wait', 300], ['letter', b, 'two'], ['wait', 1500], ['hold']);
  await h.shows('call_2', { status: 'completed', result: 'two' });
  assert.equal(h.card('call_1').result, 'one');
  await h.runtime.close();

  const again = await h.start();
  await again.play(['tell', b, 'And again.'], ['wait', 300], ['run', b, 'z', 'echo'], ['ran', b, 'z'], ['spawn', 'call_3', 'Sleeper', c], ['letter', b, 'three']);
  await again.idle();
  assert.equal(again.card('call_1'), undefined);
  assert.partialDeepStrictEqual(again.card('call_2'), { status: 'completed', result: 'three', agentId: b, toolCount: 1 });
  assert.deepEqual([...again.tasks()], [[b, ['Sleeper 2', 'completed']], [c, ['Sleeper 3', 'completed']]]);
});

test('without the files its calls stay in the conversation and its card ends with the turn', opts, async t => {
  const { play, idle, calls, card, tasks } = await world(t);
  await play(['spawn', 'call_1', 'Lost', null], ['run', a, 'x', 'ls'], ['ran', a, 'x']);
  await idle();
  assert.deepEqual(calls(), [['call_1', 'Agent', 'Lost'], [`${a}:x`, 'ls', undefined]]);
  assert.deepEqual([card('call_1').status, card('call_1').agentId], ['completed', undefined]);
  assert.equal(tasks().size, 0);
});

test('a turn truncated at max_tokens stops sub-agents still running and leaves reported ones completed', opts, async t => {
  const { play, idle, card, tasks, events } = await world(t);
  await play(['spawn', 'call_1', 'Done', a], ['spawn', 'call_2', 'Busy', b], ['run', b, 'x', 'sleep 60'],
    ['letter', a, 'Finished.'], ['wait', 1200], ['stopReason', 'max_tokens']);
  await idle();
  assert.partialDeepStrictEqual(card('call_1'), { status: 'completed', result: 'Finished.' });
  assert.partialDeepStrictEqual(card('call_2'), { status: 'stopped', toolCount: 1 });
  assert.deepEqual([...tasks().values()], [['Done', 'completed'], ['Busy', 'stopped']]);
  assert.equal(events.findLast(event => event.type === 'agent_settled')?.truncated, true);
});
