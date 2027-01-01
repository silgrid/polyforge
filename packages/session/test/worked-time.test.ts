// carries: packages/session/src/host*.ts packages/session/src/work-clock.ts packages/session/src/store.ts
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import { allowAll, sessions, type Adapter, type RuntimeInput } from '@polyforge/session/host';
import { WorkClock } from '../src/work-clock.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const user = { kind: 'user' };
const minute = 60_000;

async function open(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-worked-time-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29) });
  later(t, async () => mock.timers.reset());
  let input!: RuntimeInput;
  const claude = { async start(given: RuntimeInput) {
    input = given;
    return { protocol: 'fake', account: undefined, access: () => allowAll, options: () => ({ busy: false }), async configure() {}, async prompt() {}, async abort() {}, async answer() {}, close() { given.onExit(); } };
  } } as unknown as Adapter;
  const service = sessions({ state: root, workspace: root, adapters: { pi: claude, claude }, publish() {} });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const { id } = await service.start(user, { harness: 'claude', cwd: root });
  const session = service.store.sessions.get(id)!;
  const emit = (event: Record<string, unknown>) => input.onEvent(event as never);
  const pass = (minutes: number) => mock.timers.tick(minutes * minute);
  const speak = (role: string, text: string) => emit({ type: 'message_end', message: { role, content: [{ type: 'text', text }], timestamp: Date.now() } });
  const ask = (id: string, agent?: string) => emit({ type: 'extension_ui_request', id, method: 'confirm', title: '可以吗', message: '改文件', ...(agent && { agent }) });
  const settled = (id: string) => emit({ type: 'extension_ui_closed', id });
  return { emit, pass, speak, ask, settled,
    async worked() {
      let age;
      while (!(age = service.store.tally(session))) await new Promise(setImmediate);
      return age.worked / minute;
    },
    async say(text: string) {
      void service.turn(user, { id, text, source: 'user' }).catch(() => undefined);
      while (!service.hosts.get(id)?.status().running || !input) await new Promise(setImmediate);
      await new Promise(setImmediate);
      speak('user', text);
    } };
}

test('the host records how long a turn worked, without the waits for its user', async t => {
  const s = await open(t);
  await s.say('修一下');
  s.pass(3);
  s.speak('assistant', '要改这个文件');
  assert.equal(await s.worked(), 3);
  s.pass(1);
  s.ask('one');
  s.pass(50);
  s.settled('one');
  s.pass(2);
  s.speak('assistant', '改好了');
  assert.equal(await s.worked(), 6);
});

test('the time before a turn the harness opens by itself is not worked', async t => {
  const s = await open(t);
  await s.say('跑测试');
  s.pass(1);
  s.speak('assistant', '在后台跑');
  s.emit({ type: 'agent_settled' });
  s.pass(300);
  s.emit({ type: 'agent_start' });
  s.pass(4);
  s.speak('assistant', '测试过了');
  assert.equal(await s.worked(), 5);
});

test('of two questions of its own the last one answered lets it go on', async t => {
  const s = await open(t);
  await s.say('修一下');
  s.pass(1);
  s.ask('one');
  s.ask('two');
  s.pass(10);
  s.settled('one');
  s.pass(10);
  s.settled('two');
  s.pass(2);
  s.speak('assistant', '改好了');
  assert.equal(await s.worked(), 3);
});

test('the question of a sub-agent in the background does not stop the clock, one left from the turn before neither', async t => {
  const s = await open(t);
  await s.say('边审边改');
  s.pass(1);
  s.ask('agent', '审查');
  s.pass(40);
  s.speak('assistant', '改好了');
  assert.equal(await s.worked(), 41);
  s.emit({ type: 'agent_settled' });
  s.pass(300);
  await s.say('再改一处');
  s.pass(1);
  s.ask('own');
  s.pass(5);
  s.settled('own');
  s.pass(30);
  s.speak('assistant', '好了');
  assert.equal(await s.worked(), 72);
});

test('a sub-agent the turn waits for stops the clock with its question', async t => {
  const s = await open(t);
  await s.say('派人看一下');
  s.emit({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'Agent', args: {} });
  s.emit({ type: 'subagent_update', toolCallId: 'call', toolName: 'Agent', agent: { status: 'running', toolCount: 0, tools: [] } });
  s.pass(2);
  s.ask('agent', '审查');
  s.pass(20);
  s.settled('agent');
  s.pass(1);
  s.speak('assistant', '看完了');
  assert.equal(await s.worked(), 3);
});

test('a second question on top of the first stops the clock once', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const clock = new WorkClock();
  t.mock.timers.tick(5);
  clock.pause();
  t.mock.timers.tick(10);
  clock.pause();
  t.mock.timers.tick(10);
  assert.equal(clock.worked, 5);
  clock.resume();
  t.mock.timers.tick(1);
  assert.equal(clock.worked, 6);
  clock.lap();
  assert.equal(clock.worked, 0);
});
