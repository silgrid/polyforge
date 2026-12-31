// carries: packages/session/src/agent-timers.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentTimer } from '@polyforge/contract';
import { sessions, type Adapter } from '../index.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';
import { eventually } from '../../../test/fixtures/teardown.ts';
import { createAgentTimers, type TimerHooks } from '../src/agent-timers.ts';

function setup(t: TestContext, startAt = Date.parse('2026-12-31T00:00:00Z')) {
  const state = mkdtempSync(join(tmpdir(), 'agent-timers-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let clock = startAt;
  const opened: { agent: string; workspace: string; project?: string; timer: string; sessionId: string }[] = [];
  const sent: { sessionId: string; text: string; sendId: string }[] = [];
  const agents = new Set(['review', 'custom', 'liaison']);
  let seq = 0;
  const hooks: TimerHooks = {
    agent: id => agents.has(id) ? {} : undefined,
    async open(input) {
      const sessionId = `s-${++seq}`;
      opened.push({ ...input, sessionId });
      return { sessionId, onDuty: false };
    },
    async sendPrompt(sessionId, text, sendId) {
      sent.push({ sessionId, text, sendId });
    },
    admitDuty: () => ({ outcome: 'accepted', submitted: Promise.resolve() }),
    onAvailable: () => () => {},
    echoed: () => false,
    sessionState: id => ({ id, exists: true }),
  };
  const timers = createAgentTimers(state, hooks, { now: () => clock });
  t.after(() => timers.stop());
  const file = join(state, 'agent-timers.json');
  const setClock = (ms: number) => { clock = ms; };
  return { state, file, timers, opened, sent, agents, setClock, reopen: () => createAgentTimers(state, hooks, { now: () => clock }) };
}

const sample: AgentTimer = {
  id: 't1',
  at: '09:00',
  zone: 'Asia/Shanghai',
  workspace: '/work/app',
  project: 'gmi/polyforge',
  text: '检查依赖更新',
};

test('turning off the switch or pausing a timer prevents firing and does not record misses when re-enabled', async t => {
  const { timers, opened, setClock } = setup(t, Date.parse('2026-12-31T00:00:00Z'));
  timers.save('review', true, [sample]);
  assert.equal(timers.view().review!.timers[0]!.next, Date.parse('2026-12-31T01:00:00Z'));

  timers.save('review', false, [sample]);
  assert.equal(timers.view().review!.on, false);
  assert.equal(timers.view().review!.timers[0]!.next, undefined);
  await timers.tick(Date.parse('2026-12-31T01:00:10Z'));
  await timers.tick(Date.parse('2026-12-31T02:00:00Z'));
  assert.equal(opened.length, 0);
  assert.equal(timers.view().review!.timers[0]!.last, undefined);

  setClock(Date.parse('2026-12-31T02:00:00Z'));
  timers.save('review', true, [sample]);
  assert.equal(timers.view().review!.timers[0]!.next, Date.parse('2027-01-01T01:00:00Z'));
  assert.equal(timers.view().review!.timers[0]!.last, undefined);

  timers.save('review', true, [{ ...sample, paused: true }]);
  assert.equal(timers.view().review!.timers[0]!.paused, true);
  assert.equal(timers.view().review!.timers[0]!.next, undefined);
  await timers.tick(Date.parse('2027-01-01T01:00:10Z'));
  assert.equal(opened.length, 0);
  assert.equal(timers.view().review!.timers[0]!.last, undefined);

  setClock(Date.parse('2027-01-01T01:30:00Z'));
  timers.save('review', true, [sample]);
  assert.equal(timers.view().review!.timers[0]!.next, Date.parse('2027-01-02T01:00:00Z'));
  assert.equal(timers.view().review!.timers[0]!.last, undefined);
});

test('editing a timer schedule updates next, and deleting an agent removes its timers from the file', t => {
  const { file, timers, reopen } = setup(t, Date.parse('2026-12-31T00:00:00Z'));
  timers.save('custom', true, [sample]);
  assert.equal(timers.view().custom!.timers[0]!.next, Date.parse('2026-12-31T01:00:00Z'));

  timers.save('custom', true, [{ ...sample, at: '10:30' }]);
  assert.equal(timers.view().custom!.timers[0]!.next, Date.parse('2026-12-31T02:30:00Z'));
  assert.equal(reopen().view().custom!.timers[0]!.next, Date.parse('2026-12-31T02:30:00Z'));

  timers.remove('custom');
  assert.equal(timers.view().custom, undefined);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')), 'custom'), false);
});

test('invalid timer inputs and liaison or missing agents are refused without writing', t => {
  const { file, timers } = setup(t);
  assert.throws(() => timers.save('missing', true, [sample]), { httpStatus: 404 });
  assert.throws(() => timers.save('liaison', true, [sample]), { httpStatus: 409 });
  for (const bad of [
    { ...sample, at: '25:00' },
    { ...sample, at: '9:00' },
    { ...sample, days: [] },
    { ...sample, days: [0] },
    { ...sample, days: [8] },
    { ...sample, every: 5 },
    { ...sample, days: [1], every: 4 },
    { ...sample, zone: 'Mars/Olympus' },
    { ...sample, workspace: '' },
    { ...sample, text: '   ' },
    { ...sample, text: '字'.repeat(2001) },
    { ...sample, id: '' },
  ]) {
    assert.throws(() => timers.save('review', true, [bad]), { httpStatus: 400 }, JSON.stringify(bad));
  }
  assert.throws(() => timers.save('review', 'yes', [sample]), { httpStatus: 400 });
  assert.throws(() => timers.save('review', true, [sample, sample]), { httpStatus: 400 });
  assert.equal(existsSync(file), false);
});

test('Shanghai timer runs at Shanghai 09:00 regardless of host timezone', async t => {
  const { timers, opened, sent } = setup(t, Date.parse('2026-12-31T00:00:00Z'));
  timers.save('review', true, [sample]);
  await timers.tick(Date.parse('2026-12-31T00:59:59Z'));
  assert.equal(opened.length, 0);
  await timers.tick(Date.parse('2026-12-31T01:00:15Z'));
  assert.equal(opened.length, 1);
  assert.equal(sent[0]!.sendId, `timer:t1:${Date.parse('2026-12-31T01:00:00Z')}`);
  assert.equal(timers.view().review!.timers[0]!.next, Date.parse('2027-01-01T01:00:00Z'));
});

test('tick write errors, startup resume errors and submission callback errors are logged and isolated', async t => {
  const state = mkdtempSync(join(tmpdir(), 'agent-timers-err-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const file = join(state, 'agent-timers.json');
  const due = Date.parse('2026-12-31T01:00:00Z');
  writeFileSync(file, JSON.stringify({
    broken: {
      on: true,
      timers: [{ id: 't-bad', at: '09:00', zone: 'Asia/Shanghai', workspace: '/work/a', text: '坏的', next: due + 86_400_000, going: { at: due, session: 's-bad', sent: false } }],
    },
    healthy: {
      on: true,
      timers: [{ id: 't-ok', at: '09:00', zone: 'Asia/Shanghai', workspace: '/work/a', text: '好的', next: due + 86_400_000, going: { at: due, session: 's-ok', sent: false } }],
    },
    lateFail: {
      on: true,
      timers: [{ id: 't-sub', at: '09:00', zone: 'Asia/Shanghai', workspace: '/work/a', text: '提交失败', next: due + 86_400_000, going: { at: due, session: 's-sub', sent: false } }],
    },
  }));
  const delivered: string[] = [];
  const hooks: TimerHooks = {
    agent: () => ({ onDuty: true }),
    open: async () => ({ sessionId: 's-new', onDuty: false }),
    sendPrompt: async () => {},
    admitDuty(sessionId, text) {
      if (sessionId === 's-bad') throw new Error('harness unavailable');
      if (sessionId === 's-sub') return { outcome: 'accepted', submitted: Promise.reject(new Error('submit boom')) };
      delivered.push(`${sessionId}:${text}`);
      return { outcome: 'accepted', submitted: Promise.resolve() };
    },
    onAvailable: () => () => {},
    echoed: () => false,
    sessionState: id => ({ id, exists: true }),
  };
  const timers = createAgentTimers(state, hooks, { now: () => due + 5_000 });
  t.after(() => timers.stop());
  timers.start();
  await eventually(() => {
    const said = Object.entries(timers.view()).map(([agent, { timers: [timer] }]) => [agent, timer!.last?.text]);
    assert.deepEqual(Object.fromEntries(said), {
      broken: '跳过了：harness unavailable',
      healthy: '已发给值守会话',
      lateFail: '跳过了：submit boom',
    });
  });
  assert.deepEqual(delivered, ['s-ok:好的']);

  const unwritable = mkdtempSync(join(tmpdir(), 'agent-timers-ro-'));
  t.after(() => rmSync(unwritable, { recursive: true, force: true }));
  const roFile = join(unwritable, 'agent-timers.json');
  const initialJson = JSON.stringify({ review: { on: true, timers: [{ ...sample, next: due }] } });
  writeFileSync(roFile, initialJson);
  const logged: string[] = [];
  const { write } = process.stderr;
  process.stderr.write = ((chunk: string) => { logged.push(String(chunk)); return true; }) as typeof write;
  t.after(() => { process.stderr.write = write; });

  const opened: string[] = [];
  const roTimers = createAgentTimers(unwritable, {
    ...hooks,
    open: async ({ timer }) => { opened.push(timer); return { sessionId: 's1', onDuty: false }; },
  }, { now: () => due + 5_000 });
  t.after(() => roTimers.stop());
  roTimers.view();
  rmSync(roFile);
  mkdirSync(roFile);
  await assert.doesNotReject(() => roTimers.tick(due + 5_000));
  assert.equal(opened.length, 0);
  assert.ok(logged.some(line => line.includes('agent-timers') && line.includes('rename') && line.includes('file exists')));

  rmSync(roFile, { recursive: true });
  writeFileSync(roFile, initialJson);
  await roTimers.tick(due + 10_000);
  assert.deepEqual(opened, ['t1']);
});

test('deleting an agent through agents.change removes its timers from agent-timers.json', async t => {
  const state = mkdtempSync(join(tmpdir(), 'agent-timers-del-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const idle: Adapter = { available: async () => true, start: async () => { throw new Error('unused'); } };
  const service = sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } });
  t.after(() => service.stopTimers());
  const user = { kind: 'user' } as const;
  const id = await saveAgent(input => service.agents.change(user, input), { name: '可删智能体', prompt: '干活。' });
  await service.agents.change(user, { action: 'timers', id, on: true, timers: [{ ...sample, workspace: state }] });
  const file = join(state, 'agent-timers.json');
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')), id), true);

  await service.agents.change(user, { action: 'delete', id });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')), id), false);
  assert.equal(service.agents.read().timers?.[id], undefined);
});
