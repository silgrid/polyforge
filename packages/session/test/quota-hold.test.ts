// carries: packages/session/index.ts packages/session/src/host.ts packages/session/src/service/watch.ts packages/session/src/adapters/claude.ts
// A step's or a ticket butler's turn whose Claude Code account has used up its allowance: it stays open and goes on in its session.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClaudeAdapter, createPiAdapter, sessions, type Adapter, type RuntimeInput } from '@polyforge/session/service';
import { markTurn } from '../src/adapters/types.ts';
import { claudeAccounts, handClock } from '../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const user = { kind: 'user' };
const goOn = '订阅额度恢复了，从停下的地方接着做；已经做完的不要重做。';
const [asDefault, asB] = ['login of default', 'login of B'];
type Kind = 'step' | 'butler' | 'chat';

function host(t: TestContext) {
  const h = claudeAccounts(t);
  const clock = handClock(t);
  const events: { kind: string; until?: string; cause?: string }[] = [];
  const service = sessions({
    state: h.state, workspace: h.workspace, limits: { stallWindowMs: -1, stepTimeoutMs: 0 },
    adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => h.binary, h.state) },
    publish: (_topic, kind, { until, cause }) => {
      if (kind !== 'session.row') events.push({ kind, ...(until ? { until: String(until) } : {}), ...(cause ? { cause: String(cause) } : {}) });
    },
  });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const reset = Math.ceil(Date.now() / 1000) * 1000 + 3_600_000;
  return {
    ...h, ...clock, service, events, reset,
    async open(kind: Kind) {
      const { id } = await service.start(user, { harness: 'claude', cwd: h.workspace,
        ...(kind === 'step' && { profile: { kind: 'step' as const, env: {} } }),
        ...(kind === 'butler' && { profile: { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: 'fixture' } },
          butler: { cell: 'c', project: 'p', wi: 'w', generation: 1 } }) });
      return id;
    },
    /** Sends `text` and tells what became of its turn. */
    turn(id: string, text: string) {
      const turn: { over?: string; done: Promise<void> } = { done: service.turn(user, { id, text })
        .then(() => { turn.over = 'done'; }, error => { turn.over = String((error as { detail?: string }).detail); }) };
      return turn;
    },
    held: (id: string, until = reset + 60_000) => h.until('the wait', () => service.quotaUntil(id) === until && !service.hosts.get(id)!.held),
    waits: () => events.filter(event => event.kind === 'step.quota_wait').map(event => event.until),
    ended: () => events.filter(event => event.kind === 'step.ended').map(event => event.cause),
  };
}
const iso = (ms: number) => new Date(ms).toISOString();

test('a step held at its limit goes on once in its session', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  assert.equal(turn.over, undefined);
  assert.deepEqual(h.ended(), []);
  h.lift();
  h.fire(h.reset + 60_000);
  h.fire(h.reset + 60_000);
  await turn.done;
  assert.equal(turn.over, 'done');
  await h.until('the end', () => h.ended().length === 1);
  assert.deepEqual(h.ended(), ['ended_without_result']);
  assert.deepEqual(h.waits(), [iso(h.reset + 60_000), undefined]);
  assert.deepEqual(h.prompts(), [['brief', asDefault], [goOn, asDefault]]);
  assert.equal(h.starts().length, 1);
});

test("a held butler's turn does not fail", T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('butler');
  const turn = h.turn(id, 'wake');
  await h.held(id);
  assert.equal(turn.over, undefined);
  h.lift();
  h.fire(h.reset + 60_000);
  await turn.done;
  assert.equal(turn.over, 'done');
  assert.deepEqual(h.prompts(), [['wake', asDefault], [goOn, asDefault]]);
  // Ended by the host, it is over without a word to the account.
  const next = h.reset + 86_400_000;
  h.limit(asDefault, next);
  const parked = h.turn(id, 'again');
  await h.held(id, next + 60_000);
  h.service.endQuotaWait(id);
  await parked.done;
  assert.equal(parked.over, 'done');
  h.fire(next + 60_000);
  await delay(200);
  assert.equal(h.prompts().length, 3);
});

test('a letter waits for the allowance and arrives once; the owner writing tries at once and leaves the time as it was', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  const letter = { id, text: 'letter', source: 'agent' as const };
  assert.deepEqual(await h.service.deliver(user, letter), { accepted: false, deferred: true, reason: 'session-busy' });
  let accepted = 0;
  const off = h.service.onAvailable(id, 'agent', () => {
    void h.service.deliver(user, letter).then(result => { if (typeof result === 'object' && result.accepted) { accepted++; off(); } }, () => {});
  });
  await h.service.deliver(user, { id, text: 'try' });
  await h.until('the second refusal', () => h.waits().length === 3);
  await h.held(id);
  assert.deepEqual(h.waits(), [iso(h.reset + 60_000), undefined, iso(h.reset + 60_000)]);
  assert.equal(turn.over, undefined);
  h.lift();
  await h.service.deliver(user, { id, text: 'try again' });
  await turn.done;
  await h.until('the letter', () => accepted === 1);
  await h.until('its prompt', () => h.prompts().length === 4);
  assert.deepEqual(h.prompts().map(([text]) => text), ['brief', 'try', 'try again', 'letter']);
});

test('a stopped session does not go on', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  await h.service.stop(user, { id });
  await turn.done;
  assert.equal(turn.over, 'Session stopped.');
  assert.equal(h.service.quotaUntil(id), undefined);
  h.lift();
  h.fire(h.reset + 60_000);
  await delay(200);
  assert.deepEqual(h.prompts(), [['brief', asDefault]]);
  assert.deepEqual(h.ended(), []);
});

test('a refusal after the reset waits for the new reset', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  const next = h.reset + 86_400_000;
  h.limit(asDefault, next);
  h.pass(3_700_000);
  h.fire(h.reset + 60_000);
  await h.held(id, next + 60_000);
  assert.equal(turn.over, undefined);
  assert.deepEqual(h.waits(), [iso(h.reset + 60_000), undefined, iso(next + 60_000)]);
  assert.deepEqual(h.ended(), []);
  assert.equal(h.prompts().length, 2);
});

test('a refusal that names no new reset ends the step', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  h.pass(3_700_000);
  h.fire(h.reset + 60_000);
  await turn.done;
  assert.match(turn.over!, /5-hour limit/);
  await h.until('the end', () => h.ended().length === 1);
  assert.deepEqual(h.ended(), ['rate_limited']);
  assert.equal(h.service.quotaUntil(id), undefined);
  assert.equal(h.prompts().length, 2);
});

test('a reset weeks away is waited for in full, with no request before it', T, async t => {
  const h = host(t);
  await h.use('default');
  const reset = h.reset + 30 * 86_400_000;
  h.limit(asDefault, reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id, reset + 60_000);
  h.fire(Date.now() + 2 ** 31 - 1);
  await delay(200);
  assert.equal(h.prompts().length, 1);
  assert.equal(h.service.quotaUntil(id), reset + 60_000);
  assert.deepEqual(h.waits(), [iso(reset + 60_000)]);
  h.lift();
  h.fire(reset + 60_000);
  await turn.done;
  assert.equal(turn.over, 'done');
  assert.equal(h.prompts().length, 2);
});

test('another account in use is tried at once', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  await h.use(b);
  h.service.retryQuota();
  await turn.done;
  assert.equal(turn.over, 'done');
  assert.deepEqual(h.prompts(), [['brief', asDefault], [goOn, asB]]);
  assert.deepEqual(h.starts().map(row => [row.session, row.signIn, row.resumed]), [[id, asDefault, false], [id, asB, true]]);
});

test('an account put in use during the turn is tried as soon as the old one refuses', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'hold');
  await h.until('the prompt', () => h.prompts().length === 1);
  await h.use(b);
  h.service.retryQuota();
  h.tell('go');
  await turn.done;
  assert.equal(turn.over, 'done');
  assert.deepEqual(h.prompts(), [['hold', asDefault], [goOn, asB]]);
});

test('background work ends on its account before another one is tried', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  const id = await h.open('step');
  await h.turn(id, 'background').done;
  h.limit(asDefault, h.reset);
  const turn = h.turn(id, 'next');
  await h.held(id);
  await h.use(b);
  h.service.retryQuota();
  await delay(200);
  assert.equal(h.prompts().length, 2);
  h.tell('bg-end');
  await turn.done;
  assert.equal(turn.over, 'done');
  assert.deepEqual(h.prompts(), [['background', asDefault], ['next', asDefault], [goOn, asB]]);
});

test('the account never changes by itself', T, async t => {
  const h = host(t);
  await h.add('B');
  await h.use('default');
  h.limit(asDefault, h.reset);
  const id = await h.open('step');
  const turn = h.turn(id, 'brief');
  await h.held(id);
  h.service.retryQuota();
  await delay(200);
  assert.equal(h.prompts().length, 1);
  const next = h.reset + 86_400_000;
  h.limit(asDefault, next);
  h.fire(h.reset + 60_000);
  await h.held(id, next + 60_000);
  h.lift();
  h.fire(next + 60_000);
  await turn.done;
  assert.deepEqual([...new Set(h.rows().map(row => row.signIn))], [asDefault]);
});

test('a turn the harness begins by itself: refused, its waiting step is held; answered, the held turn goes on', T, async t => {
  const { state, workspace } = claudeAccounts(t);
  const prompts: string[] = [], tokens: string[] = [];
  let input!: RuntimeInput;
  const adapter: Adapter = { available: async () => true, async start(started) {
    input = started;
    return { async prompt(text, _images, token) { prompts.push(text); tokens.push(token ?? ''); started.onEvent({ type: 'agent_start' }); },
      async abort() {}, close() {} };
  } };
  const service = sessions({ state, workspace, stayRound: () => true, adapters: { pi: adapter, claude: adapter } });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const { id } = await service.start(user, { harness: 'claude', cwd: workspace, profile: { kind: 'step', env: {} } });
  const settle = (token?: string) => input.onEvent(token === undefined ? { type: 'agent_settled' } : markTurn({ type: 'agent_settled' }, token));
  const refuse = () => input.onEvent({ type: 'prompt_error', errorMessage: 'limit', resetsAt: Date.now() + 3_600_000 });
  const first = service.turn(user, { id, text: 'brief' });
  await delay(20);
  settle(tokens[0]);
  await first;
  input.onEvent({ type: 'agent_start' });
  refuse();
  settle();
  assert.notEqual(service.quotaUntil(id), undefined);
  input.onEvent({ type: 'agent_start' });
  settle();
  await delay(20);
  assert.deepEqual(prompts, ['brief', goOn]);
  assert.equal(service.quotaUntil(id), undefined);
});

test('a plain 429 ends the step as before', T, async t => {
  const h = host(t);
  await h.use('default');
  h.limit(asDefault);
  const step = await h.open('step');
  const turn = h.turn(step, 'brief');
  await turn.done;
  assert.match(turn.over!, /429/);
  await h.until('the end', () => h.ended().length === 1);
  assert.deepEqual(h.ended(), ['rate_limited']);
  // A conversation of the owner's own says so and is theirs to go on with.
  h.limit(asDefault, h.reset);
  const chat = await h.open('chat');
  const said = h.turn(chat, 'hello');
  await said.done;
  assert.match(said.over!, /5-hour limit/);
  assert.deepEqual(h.waits(), []);
});
