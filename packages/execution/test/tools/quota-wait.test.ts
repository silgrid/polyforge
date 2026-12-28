// carries: packages/execution/src/tools/start.ts packages/execution/src/guard/index.ts packages/session/src/service/turns.ts
// A step whose Claude Code account runs out at night: the ticket stays where it is and the same session goes on after the reset.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/host';
import { runTools } from '../../src/index.ts';
import { claudeAccounts, handClock } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { world } from './world.ts';

const T = { timeout: 60_000 };
const wi = 'W1', signIn = 'login of default';
const header: LaneHeader = { format: LANE_FORMAT, summary: 'Quota', lane: 'quota', steps: [
  { id: 'build', run: 'session', brief: 'build.md', budget: '1h' }] };

/** A ticket whose step ran out of allowance until `reset`, and goes on a minute after. */
async function night(t: Parameters<typeof claudeAccounts>[0]) {
  const h = claudeAccounts(t);
  const w = world(t, header, { async cancel() {} });
  const clock = handClock(t);
  Object.assign(w.settings.step, { build: { models: ['claude:fixture'] } });
  const service = sessions({ state: h.state, workspace: w.root,
    adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => h.binary, h.state) } });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const tools = runTools({ ...w.options, sessions: service, sessionHarness: id => service.store.sessions.get(id)?.harness });
  w.stopWith((id, cause) => tools.close(id, cause));
  await h.use('default');
  const reset = Math.ceil(Date.now() / 1000) * 1000 + 8 * 3_600_000;
  h.limit(signIn, reset);
  await tools.call(w.owner, '/run/start', { wi });
  const build = (more = {}) => tools.call(w.owner, '/agent/start', { wi, role: 'step', step: 'build', ...more });
  const held = async () => {
    await h.until('the wait', () => service.quotaUntil(w.guard.get(wi).session ?? '') === reset + 60_000);
    return w.guard.get(wi).session!;
  };
  await build();
  const session = await held();
  const texts = () => h.prompts().map(([text]) => text!);
  return { ...h, ...w, ...clock, service, tools, build, held, session, reset, texts, due: reset + 60_000,
    kinds: () => w.guard.ledger(wi).map(({ change }) => change.kind) };
}
const goesOn = (text: string) => /^订阅额度恢复了/.test(text);

test('a step out of allowance goes on in the morning: one session, one brief, nothing new in the ledger', T, async t => {
  const h = await night(t);
  const before = h.guard.ledger(wi);
  h.lift();
  h.pass(9 * 3_600_000);
  h.fire(h.due);
  h.fire(h.due);
  await h.until('the answer', () => h.texts().length === 2 && !h.service.hosts.get(h.session)?.status().running);
  await delay(200);
  assert.deepEqual(h.texts().map(goesOn), [false, true]);
  assert.match(h.texts()[0]!, /do work/);
  assert.deepEqual(h.starts().map(row => row.session), [h.session]);
  assert.deepEqual(h.guard.ledger(wi), before);
  const { step, session, rework, status } = h.guard.get(wi);
  assert.deepEqual([step, session, rework, status], ['build', h.session, 0, 'active']);
});

for (const [how, end] of [
  ['paused', h => h.tools.pause(wi)], ['canceled', h => h.tools.cancel(wi)],
  ['stopped', h => h.tools.call(h.owner, '/run/stop', { wi })],
] as [string, (h: Awaited<ReturnType<typeof night>>) => Promise<unknown>][]) {
  test(`a ticket ${how} while its step waits does not move at the reset`, T, async t => {
    const h = await night(t);
    await end(h);
    const kinds = h.kinds();
    h.lift();
    h.fire(h.due);
    await delay(200);
    assert.equal(h.service.quotaUntil(h.session), undefined);
    assert.equal(h.texts().length, 1);
    assert.deepEqual(h.kinds(), kinds);
  });
}

test('after a restart of the host the step resumed by its butler waits again, and no rework is counted', T, async t => {
  const h = await night(t);
  const before = h.guard.ledger(wi).length;
  await h.guard.recover();
  assert.deepEqual(h.guard.ledger(wi).slice(before).map(({ change }) => change),
    [{ kind: 'step.ended', session: h.session, cause: 'station_restart' }]);
  assert.equal(h.service.quotaUntil(h.session), undefined);
  await h.build({ resume: true });
  assert.equal(await h.held(), h.session);
  assert.deepEqual(h.starts().map(row => [row.session, row.resumed]), [[h.session, false], [h.session, true]]);
  assert.equal(h.guard.get(wi).rework, 0);
  h.lift();
  h.fire(h.due);
  await h.until('the answer', () => h.texts().length === 3);
  assert.ok(goesOn(h.texts()[2]!));
});
