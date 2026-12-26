// carries: packages/execution/src/tools/start.ts packages/session/src/host.ts packages/session/src/claude-account.ts
// Another Claude Code account put in use while a ticket's step and its butler wait: both go on in their own session.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/service';
import { runTools } from '../../src/index.ts';
import { claudeAccounts } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { world } from './world.ts';

const T = { timeout: 60_000 };
const header: LaneHeader = { format: LANE_FORMAT, summary: 'Accounts', lane: 'accounts', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' }, { id: 'beta', run: 'session', brief: 'beta.md' }] };

function host(t: Parameters<typeof claudeAccounts>[0]) {
  const h = claudeAccounts(t);
  const failed: unknown[] = [], ended: unknown[] = [];
  const w = world(t, header, { memberFailed: failure => { failed.push(failure); } });
  Object.assign(w.settings.step, { alpha: { models: ['claude:fixture'] }, beta: { models: ['claude:fixture'] } });
  const service = sessions({ state: h.state, workspace: w.root,
    adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => h.binary, h.state) },
    publish: (_topic, kind, data) => { if (kind === 'step.ended') ended.push((data as { cause?: string }).cause); } });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const tools = runTools({ ...w.options, sessions: service, sessionHarness: id => service.store.sessions.get(id)?.harness });
  /** What each start ran on: session, sign-in, whether it went on with its history. */
  const starts = () => h.starts().map(({ kind, session, signIn, resumed }) => [kind, session, signIn, resumed]);
  return { ...h, ...w, service, tools, failed, ended, starts, idle: (id: string) => h.until('the turn to end', () => !service.busy(id)) };
}
const user = { kind: 'user' };

test('a step awake or woken again goes on in its session on the account in use; no session is made, no step counted as failed', T, async t => {
  const h = host(t);
  const b = await h.add('B'), c = await h.add('C');
  await h.use('default');
  await h.tools.call(h.owner, '/run/start', { wi: h.wi });
  const { state, session: id } = await h.tools.wake({ wi: h.wi, step: 'beta', from: 'alpha' }) as { state: string; session: string };
  assert.equal(state, 'started');
  await h.until('the brief', () => h.prompts().length === 1);
  await h.idle(id);
  await h.use(b);
  await h.service.deliver(user, { id, text: 'a letter' });
  await h.idle(id);
  assert.deepEqual([h.ended.filter(cause => cause !== undefined && cause !== 'ended_without_result'), h.failed], [[], []]);
  assert.deepEqual(await h.tools.wake({ wi: h.wi, step: 'beta', from: 'alpha' }), { state: 'awake', session: id, step: 'beta' });
  // The capsule goes to sleep and is woken again later.
  await h.tools.close(id);
  await h.service.close(id);
  await h.use(c);
  const again = await h.tools.wake({ wi: h.wi, step: 'beta', from: 'alpha' });
  assert.deepEqual([again.state, again.session], ['started', id]);
  await h.service.deliver(user, { id, text: 'a later letter' });
  await h.idle(id);
  assert.deepEqual(h.starts(), [['step', id, 'login of default', false], ['step', id, 'login of B', true], ['step', id, 'login of C', true]]);
  assert.deepEqual(h.prompts().slice(1), [['a letter', 'login of B'], ['a later letter', 'login of C']]);
  assert.deepEqual([...h.service.store.sessions.keys()], [id]);
  assert.deepEqual(h.failed, []);
});

test('a ticket butler goes on in its session on the account in use, and whoever watches it hears of no exit', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  const profile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: 'fixture' } };
  const { id } = await h.service.start(user, { harness: 'claude', cwd: h.root, profile, butler: { cell: 'test', project: 'p', wi: h.wi, generation: 1 } });
  let exits = 0;
  h.service.hosts.get(id)!.watchExit(() => { exits++; });
  await h.service.turn(user, { id, text: 'one' });
  await h.use(b);
  await h.service.turn(user, { id, text: 'two' });
  assert.deepEqual(h.starts(), [['session', id, 'login of default', false], ['session', id, 'login of B', true]]);
  assert.deepEqual(h.history(id), [{ text: 'one', signIn: 'login of default' }, { text: 'two', signIn: 'login of B' }]);
  assert.equal(exits, 0);
  assert.ok(h.service.hosts.has(id));
});
