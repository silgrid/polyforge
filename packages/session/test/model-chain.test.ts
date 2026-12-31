// carries: packages/session/src/service/model-chain.ts, packages/session/src/service/pages.ts, packages/session/src/service/turns.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentModel, HarnessPicks } from '@polyforge/contract';
import { allowAll, sessions, type Adapter, type Harness, type RuntimeInput, type Session } from '../index.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';
import { eventually, later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 20_000 }, user = { kind: 'user' } as const, hour = 3_600_000;
const big = { harness: 'codex', model: { id: 'big' } } as const, small = { harness: 'codex', model: { id: 'small' } } as const;
const glm = (provider: string) => ({ harness: 'pi', model: { provider, id: 'glm' } }) as const;

async function world(t: TestContext, ...models: AgentModel[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'model-chain-')));
  later(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const missing = new Set<Harness>(), live = new Map<string, RuntimeInput['onEvent']>();
  let account = 'one';
  const w = { ready: Promise.resolve(true), observed: {} as HarnessPicks };
  const adapter = (harness: Harness): Adapter => ({ available: async () => !missing.has(harness) && await w.ready, account: () => ({ key: account, name: account }),
    accessCapability: async () => ({ refusal: () => undefined }),
    catalog: async () => ({ models: ['big', 'small', 'other'].map(id => ({ id, name: id, efforts: ['high'] })) }),
    async start({ id, onEvent, onExit }) {
      return {
        options: () => ({ ...w.observed, busy: false }),
        async prompt() {
          onEvent({ type: 'agent_start' });
          live.set(id, onEvent);
        },
        async deliver() {},
        async configure() {},
        close() { setImmediate(() => onExit()); },
        async abort() { onEvent({ type: 'prompt_error', errorMessage: 'Request was aborted.' }); onEvent({ type: 'agent_settled', aborted: true }); } };
    } }) as Adapter;
  const service = sessions({ state: join(root, 'state'), workspace: root,
    adapters: { pi: adapter('pi'), claude: adapter('claude'), codex: adapter('codex'), antigravity: adapter('antigravity') } });
  later(t, () => Promise.all([...service.hosts.values()].map(host => host.close())));
  const agent = await saveAgent(input => service.agents.change(user, input), { name: '查错', prompt: '查。', models });
  const row = (id: string) => service.rows(user).sessions.find(session => session.id === id)!;
  const command = (id: string, input: { type: string; message?: string; change?: object }) =>
    service.command(user, { session: service.store.sessions.get(id)!, input, images: [], verify() {}, admitWrite() {} });
  return Object.assign(w, { service, missing, row, command, use(name: string) { account = name; },
    async open() { return (await service.ensure(user, { agent, cwd: root })).sessionId; },
    async ask(id: string) { await command(id, { type: 'prompt', message: '看改动' }); await eventually(() => assert.ok(live.has(id))); },
    emit(id: string, event: Parameters<RuntimeInput['onEvent']>[0]) { live.get(id)!(event); },
    fail(id: string, errorMessage: string, more = {}) { live.get(id)!({ type: 'prompt_error', errorMessage, ...more }); live.get(id)!({ type: 'agent_settled' }); },
    /** The model the next session of the agent starts with. */
    async first(access?: Session['access']) {
      const parent = service.store.create('claude', root, { access });
      const { harness, requested } = await service.startFrom(user, parent.id, { agent, text: '看改动' });
      return [harness, requested?.model];
    } });
}

test('the last reply of a session gives its model and effort, also one that only calls a tool', T, async t => {
  const w = await world(t, { ...big, effort: 'high' });
  const { store } = w.service;
  const id = await w.open();
  const lastReply = (at = id) => w.service.pageHistory(at, 50).lastReply;
  const call = () => w.emit(id, { type: 'tool_execution_start', toolCallId: randomUUID(), toolName: 'Read', args: {} });
  const say = (model: string) => w.emit(id, { type: 'message_end', message: { role: 'assistant', model, content: '好。' } });
  w.observed = { model: { id: 'big' }, effort: 'low' };
  await w.ask(id);
  assert.equal(lastReply(), undefined, 'nothing answered yet');
  say('<synthetic>');
  assert.equal(lastReply(), undefined, 'an API error is no reply');
  call();
  assert.deepEqual(lastReply(), { model: { id: 'big' }, effort: 'low' });
  say('big');
  w.observed = { model: { id: 'small' } };
  for (let calls = 0; calls < 60; calls++) call();
  assert.deepEqual(lastReply(), { model: { id: 'small' }, effort: 'high' });

  say('small');
  for (let calls = 0; calls < 60; calls++) call();
  say('<synthetic>');
  w.emit(id, { type: 'agent_settled' });
  assert.deepEqual(lastReply(), { model: { id: 'small' }, effort: 'high' });

  const next = store.create('claude', w.service.state, { requested: { effort: 'max' } });
  store.update(next, { continues: id });
  assert.equal(lastReply(next.id), undefined, 'what another harness answered is not its own');
  store.append(next.id, { role: 'assistant', model: 'claude-opus-5-6', provider: 'claude', content: '好。' });
  assert.deepEqual(lastReply(next.id), { model: { id: 'claude-opus-5-6' }, effort: 'max' });

  const pi = store.create('pi', w.service.state);
  store.append(pi.id, { role: 'assistant', model: 'glm', provider: 'a', content: '好。' });
  assert.deepEqual(lastReply(pi.id), { model: { id: 'glm', provider: 'a' } });
});

/** Each as its harness, or the host in its place, says it. */
const own = {
  '会话运行时被系统强制结束（SIGKILL），本轮未完成。可能因为内存不足。': 'the system', 'write failed: ENOSPC: no space left on device': 'the host', 'EACCES: permission denied, open': 'the host',
  'ACP stopReason=refusal': 'refused', "API Error: Opus 5.6's safeguards flagged this message": 'refused',
  'Prompt is too long': 'too long', "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.": 'too long', '400: context length exceeded': 'too long',
}, theModel = [
  "You've hit your 5-hour limit · resets 4:04pm (UTC)", '402: You’ve hit your usage limit.', 'Credit balance is too low', '403: {"message":"账号余额不足"}', 'Not logged in · Please run /login', '401: Unauthorized',
  'ACP session/prompt failed (-32000): Authentication required', "There's an issue with the selected model (opus-x). It may not exist or you may not have access to it.",
  'API Error: Request rejected (429)', '503: overloaded', 'API Error: Connection error.', 'Could not start the session runtime.', 'Runtime could not complete the prompt.', 'something nobody has seen before',
];

test('only a stop, the host or the task itself keeps the model', T, async t => {
  const w = await world(t, big, small);
  for (const error of theModel) {
    const id = await w.open();
    await w.ask(id);
    w.fail(id, error);
    await eventually(() => assert.deepEqual(w.row(id).modelOut, { tried: [{ model: 'big（Codex）', why: error }], next: small }));
  }
  for (const [error, whose] of Object.entries(own)) {
    const id = await w.open();
    await w.ask(id);
    w.fail(id, error);
    await delay(20);
    assert.deepEqual([w.service.busy(id), w.row(id).modelOut], [false, undefined], `${whose}: ${error}`);
  }
  const stopped = await w.open();
  await w.ask(stopped);
  await w.command(stopped, { type: 'abort' });
  await delay(20);
  assert.deepEqual([w.service.busy(stopped), w.row(stopped).modelOut], [false, undefined]);
});

test('a model out of its allowance rests until the date it gave, for that account and provider', T, async t => {
  const w = await world(t, glm('a'), glm('b'), big), now = Date.now;
  const spend = async (more = {}) => {
    const id = await w.open();
    await w.ask(id);
    w.fail(id, '429: usage limit', more);
    await eventually(() => assert.ok(w.row(id).modelOut));
    return w.row(id).modelOut!;
  };
  await spend();
  assert.deepEqual(await w.first(), ['pi', glm('a').model], 'no date, no rest');
  const until = now() + 3 * hour;
  assert.deepEqual(await spend({ resetsAt: until }), { tried: [{ model: 'glm（Pi）', why: '额度用完了', until }], next: glm('b') });
  assert.deepEqual(await w.first(), ['pi', glm('b').model], 'the same name at another provider is another model');
  w.use('two');
  assert.deepEqual(await w.first(), ['pi', glm('a').model]);
  w.use('one');
  assert.deepEqual(await w.first(), ['pi', glm('b').model]);
  t.mock.method(Date, 'now', () => now() + 3 * hour + 1);
  assert.deepEqual(await w.first(), ['pi', glm('a').model]);
});

test('a session starts with the first model that can be used', T, async t => {
  const gemini = { harness: 'antigravity', model: { id: 'gemini-4-neon-low' } } as const, w = await world(t, gemini, big, glm('a'));
  assert.deepEqual(await w.first(), ['antigravity', gemini.model]);
  assert.deepEqual(await w.first({ ...allowAll, network: 'off' }), ['codex', big.model], 'Antigravity cannot be kept off the network');
  w.missing.add('antigravity').add('codex');
  assert.deepEqual(await w.first(), ['pi', glm('a').model]);
  const id = await w.open();
  await w.ask(id);
  const said = JSON.stringify(w.service.store.history(id, 10).messages);
  assert.match(said, /gemini-4-neon-low（Antigravity）：Antigravity 尚未就绪[^"]*big（Codex）：Codex 尚未就绪[^"]*这次用备用：glm（Pi）。/);
  w.missing.add('pi');
  await assert.rejects(w.open(), { httpStatus: 409, detail: /^Antigravity 尚未就绪.*Codex 尚未就绪.*Pi 尚未就绪/ });
  w.missing.clear();

  const alone = await world(t, big);
  alone.missing.add('codex');
  await assert.rejects(alone.first(), { httpStatus: 409, detail: /尚未就绪.*。现在能用的：Pi、Claude Code、Antigravity。$/ });
  await assert.rejects(alone.first({ ...allowAll, network: 'off' }), { httpStatus: 409, detail: /尚未就绪.*。现在能用的：Pi、Claude Code。$/ });

  const rest = await world(t, big), only = await rest.open();
  await rest.ask(only);
  rest.fail(only, '402: usage limit', { resetsAt: Date.now() + hour });
  assert.deepEqual(await rest.first(), ['codex', big.model], 'one model never rests');
  const both = await world(t, big, small);
  for (const model of [big, small]) {
    const spent = await both.open();
    await both.ask(spent);
    both.fail(spent, '402: usage limit', { resetsAt: Date.now() + hour });
    await eventually(() => assert.equal(both.row(spent).modelOut?.tried.at(-1)!.model, `${model.model.id}（Codex）`));
  }
  assert.deepEqual(await both.first(), ['codex', big.model], 'with every one at rest the first is tried');
});

test('a model the user picks takes back what was offered, also what is still being looked for', T, async t => {
  const w = await world(t, big, small, glm('a')), other = { type: 'set_harness_options', change: { model: { id: 'other' } } };
  const id = await w.open();
  await w.ask(id);
  w.fail(id, '402: usage limit');
  await eventually(() => assert.ok(w.row(id).modelOut?.next));
  await w.command(id, other);
  assert.equal(w.row(id).modelOut, undefined);
  await assert.rejects(w.command(id, { type: 'next_model' }), { httpStatus: 409, detail: '没有可以换的模型了。' });

  const slow = Promise.withResolvers<boolean>(), next = await w.open();
  await w.ask(next);
  w.ready = slow.promise;
  w.fail(next, '402: usage limit');
  await w.command(next, other);
  slow.resolve(true);
  await delay(50);
  assert.equal(w.row(next).modelOut, undefined);
});
