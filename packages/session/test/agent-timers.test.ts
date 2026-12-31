// carries: packages/session/src/agent-timers.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentTimer } from '@polyforge/contract';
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
    agentExists: id => agents.has(id),
    agentOnDuty: () => false,
    workspaceRegistered: () => true,
    resolveProject: async (_workspace, project) => project,
    async openSession(input) {
      const sessionId = `s-${++seq}`;
      opened.push({ ...input, sessionId });
      return { sessionId, onDuty: false };
    },
    async sendPrompt(sessionId, text, sendId) {
      sent.push({ sessionId, text, sendId });
    },
    admitDuty: () => ({ outcome: 'accepted', submitted: Promise.resolve() }),
    onAvailable: () => () => {},
    heir: id => id,
    echoed: () => false,
    sessionState: () => ({ exists: true }),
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
    { ...sample, workspace: 'relative/path' },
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
