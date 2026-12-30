// carries: packages/session/src/agy-background.ts packages/session/src/adapters/agy-subagents.ts
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { later } from '../../../../test/fixtures/teardown.ts';
import { agyAgents } from './agy-subagents.ts';

type Event = Record<string, any>;
const uuid = (at: number) => `aaaaaaaa-0000-4000-8000-${String(at).padStart(12, '0')}`;
const [main, a, b, c] = [0, 1, 2, 3].map(uuid) as [string, string, string, string];

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-agy-tracker-')), home = process.env.HOME;
  later(t, () => { process.env.HOME = home; rmSync(root, { recursive: true, force: true }); });
  process.env.HOME = root;
  let made = 0;
  const put = (id: string, kind: string, name: string, value: unknown) => {
    const dir = join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', kind);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const letter = (to: string, sender: string, content: string, more: object = {}) =>
    put(to, 'messages', `m${++made}`, { sender, content, timestamp: new Date(Date.now() + made).toISOString(), ...more });
  const files = (parent: string, child: string, call: string, role: string, argumentsJson = JSON.stringify({ Role: role })) => {
    put(parent, 'subagents', child, {});
    letter(child, parent, 'Do it.', { sourceMetadata: { tool: { toolCall: { id: call, name: 'invoke_subagent', argumentsJson } } } });
  };
  const start = () => {
    const events: Event[] = [], agents = agyAgents(main, event => events.push(event));
    later(t, () => agents.settle('stopped'));
    return { events, agents,
      card: (call: string) => events.findLast(event => event.type === 'subagent_update' && event.toolCallId === call)?.agent,
      dispatch(call: string, role: string) {
        const card = agents.called({ name: 'invoke_subagent', toolCallId: call, rawInput: { Role: role, Prompt: 'Do it.', TypeName: 'self' } });
        card?.show();
        return card?.args.description;
      },
      wake: (child: string) => agents.called({ name: 'send_message', toolCallId: 'tell', rawInput: { Recipient: child, Message: 'More.' } }),
    };
  };
  return { put, letter, files, start, ...start() };
}

test('a letter agy left broken is passed over, and the rest is read', async t => {
  const { put, letter, files, agents, dispatch, card } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  files(main, a, 'call_1', 'One');
  files(main, b, 'call_2', 'Two', '{"Role":');
  put(b, 'messages', 'odd', { sender: main });
  for (const [at, broken] of ['{"sender":', 'null', '[]', '"words"', { sender: a, content: 'no time' }, { sender: a, content: 7, timestamp: new Date().toISOString() }].entries()) put(main, 'messages', `broken${at}`, broken);
  letter(main, a, 'Done.');
  await pause(1_200);
  assert.partialDeepStrictEqual(card('call_1'), { status: 'completed', result: 'Done.', agentId: a });
  assert.doesNotThrow(() => agents.called({ name: 'invoke_subagent', toolCallId: 'call_3' })?.show());
});

test('whichever comes first, the start or its files, there is one card', t => {
  const { letter, files, agents, dispatch, card } = world(t);
  agents.begin();
  assert.equal(dispatch('call_1', 'Sleeper'), 'Sleeper');
  files(main, a, 'call_1', 'Sleeper');
  files(main, b, 'call_2', 'Sleeper');
  assert.equal(agents.takeCall(`${a}:x`, true), 'Sleeper');
  assert.equal(dispatch('call_2', 'Sleeper'), 'Sleeper 2');
  assert.equal(agents.takeCall(`${b}:x`, true), 'Sleeper 2');
  letter(main, b, 'Slept.');
  agents.settle('completed');
  assert.partialDeepStrictEqual(card('call_2'), { status: 'completed', result: 'Slept.', agentId: b, toolCount: 1 });
});

test('a letter counts only for those started or woken in this turn, and the end of an old call for nobody', t => {
  const { letter, files, start, agents, dispatch, card, events } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  dispatch('call_2', 'Two');
  files(main, a, 'call_1', 'One');
  files(main, b, 'call_2', 'Two');
  agents.settle('stopped');
  agents.begin();
  const from = events.length;
  letter(main, a, 'Too late.');
  assert.equal(agents.takeCall(`${a}:old`, false), 'One');
  dispatch('call_3', 'Three');
  agents.settle('completed');
  assert.deepEqual(events.slice(from).filter(event => event.toolCallId !== 'call_3'), []);
  assert.equal(card('call_1').status, 'stopped');

  const again = start();
  again.agents.begin();
  assert.equal(again.agents.takeCall(`${a}:old`, false), 'One');
  again.wake(b);
  letter(main, b, 'Here it is.');
  letter(main, a, 'Still too late.');
  assert.doesNotThrow(() => again.agents.called({ name: 'send_message', toolCallId: 'tell' }));
  again.agents.settle('completed');
  assert.deepEqual(again.events.flatMap(event => event.type === 'subagent_update' ? [[event.toolCallId, event.agent.status, event.agent.result, event.agent.toolCount]] : []),
    [['call_2', 'completed', 'Here it is.', 0]]);
});

test('after a restart the end of an old call of the one below is nobody\'s news', t => {
  const { files, start } = world(t);
  files(main, a, 'call_1', 'One');
  files(a, c, 'call_c', 'Below');
  const { agents, events } = start();
  agents.begin();
  assert.equal(agents.takeCall(`${c}:x`, false), 'One');
  agents.settle('completed');
  assert.deepEqual(events, []);
});

test('files that come late lose no letter, and a call stays where it began', async t => {
  const { letter, files, agents, dispatch, card } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  letter(main, a, 'Quick answer.');
  assert.equal(agents.takeCall(`${a}:x`, true), undefined);
  await pause(1_100);
  assert.equal(card('call_1').status, 'running');
  files(main, a, 'call_1', 'One');
  assert.equal(agents.takeCall(`${a}:x`, false), undefined);
  assert.equal(agents.takeCall(`${a}:y`, true), 'One');
  agents.settle('completed');
  assert.partialDeepStrictEqual(card('call_1'), { result: 'Quick answer.', agentId: a, toolCount: 1 });
});

test('a letter from before a sub-agent is woken is not its answer', async t => {
  const { letter, files, agents, dispatch, wake, card } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  files(main, a, 'call_1', 'One');
  agents.settle('stopped');
  await pause(20);
  agents.begin();
  letter(main, a, 'Too late.');
  await pause(50);
  wake(a);
  agents.settle('completed');
  assert.deepEqual([card('call_1').status, card('call_1').result], ['stopped', undefined]);
});

test('a refusal that comes before the files stops the one it names', async t => {
  const { letter, files, agents, dispatch, card } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  letter(main, 'system', `Subagent "${a}" has been explicitly canceled by the user.`);
  await pause(1_100);
  files(main, a, 'call_1', 'One');
  agents.settle('completed');
  assert.equal(card('call_1').status, 'stopped');
});

test('what it said last turn is not what it says after new work', t => {
  const { letter, files, agents, dispatch, card } = world(t);
  agents.begin();
  dispatch('call_1', 'One');
  files(main, a, 'call_1', 'One');
  letter(main, a, 'First answer.');
  agents.settle('completed');
  assert.equal(card('call_1').result, 'First answer.');
  agents.begin();
  agents.takeCall(`${a}:x`, true);
  assert.partialDeepStrictEqual(card('call_1'), { status: 'running', toolCount: 1 });
  agents.settle('completed');
  assert.deepEqual([card('call_1').status, card('call_1').result], ['completed', undefined]);
});

test('what is over is not read again', async t => {
  const { letter, files, start } = world(t);
  for (let at = 10; at < 60; at++) files(main, uuid(at), `call_${at}`, 'Old');
  const { agents, dispatch } = start();
  agents.begin();
  dispatch('call_1', 'New');
  files(main, a, 'call_1', 'New');
  files(a, c, 'call_c', 'Below');
  agents.takeCall(`${a}:x`, true);
  const { readdirSync } = fs;
  let read = 0;
  fs.readdirSync = ((...given: Parameters<typeof readdirSync>) => { read++; return readdirSync(...given); }) as typeof readdirSync;
  syncBuiltinESMExports();
  t.after(() => { fs.readdirSync = readdirSync; syncBuiltinESMExports(); });
  assert.equal(agents.takeCall(`${c}:x`, true), 'New');
  read = 0;
  for (const [call, begins] of [['x', false], ['x', false], ['y', true], ['y', false]] as const) assert.equal(agents.takeCall(`${c}:${call}`, begins), 'New');
  assert.equal(read, 0);
  agents.settle('completed');
  read = 0;
  agents.begin();
  agents.settle('completed');
  assert.equal(read, 0);

  const { readFileSync } = fs;
  agents.begin();
  dispatch('call_2', 'Unknown');
  for (let at = 0; at < 20; at++) letter(main, `${main}/task-${at}`, 'Task finished.');
  agents.takeCall(`${a}:y`, true);
  let opened = 0;
  fs.readFileSync = ((...given: Parameters<typeof readFileSync>) => { opened++; return readFileSync(...given); }) as typeof readFileSync;
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = readFileSync; syncBuiltinESMExports(); });
  agents.takeCall(`${a}:z`, true);
  assert.equal(opened, 0);
});
