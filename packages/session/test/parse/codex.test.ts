// carries: packages/session/src/parse/codex.ts, packages/session/src/parse/usage.ts, packages/session/src/sessionjsonl/contextusage.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodexFailures, CodexTranslator, StreamParser, type CodexTurnError } from '../../src/parse/index.ts';
import { ContextReader, contextUsage } from '../../src/sessionjsonl/index.ts';
import { watchTurn, type TurnLimits } from '../../src/service/watch.ts';
import { RecSink } from './helpers.ts';

type Data = Record<string, unknown>;
const event = (method: string, params: Data = {}, threadId = 'main') => JSON.stringify({ method, params: { threadId, turnId: 't1', ...params } });
const thread = JSON.stringify({ id: 'acp-2', result: { thread: { id: 'main' }, model: 'gpt-6.1-sol' } });
const turn = (status: string, more: Data = {}) => ({ turn: { id: 't1', rootTurnId: 't1', status, error: null, ...more } });
const begin = event('turn/started', turn('inProgress'));
const end = event('turn/completed', turn('completed'));
const agentTurn = (method: string, id = 'a1') => event(method, { turn: { id, rootTurnId: 't1', status: 'inProgress' } }, 'agent');
const command = (id: string, status = 'inProgress') => ({ item: { type: 'commandExecution', id, command: "/bin/bash -lc 'make all'", status } });
const started = (id: string) => event('item/started', command(id));
const completed = (id: string) => event('item/completed', command(id, 'completed'));
const words = (delta: string, threadId?: string) => event('item/agentMessage/delta', { itemId: 'm', delta }, threadId);
const said = (text: string, phase: string | null = null, threadId?: string) => event('item/completed', { item: { type: 'agentMessage', id: 'm', text, phase } }, threadId);
const usage = (total: number, threadId?: string, last = total) => event('thread/tokenUsage/updated', { tokenUsage: {
  total: { totalTokens: total + 20, inputTokens: total, cachedInputTokens: 200, outputTokens: 20, reasoningOutputTokens: 5 },
  last: { totalTokens: last + 20, inputTokens: last, cachedInputTokens: 200, outputTokens: 20, reasoningOutputTokens: 5 }, modelContextWindow: 475_000 } }, threadId);
const limited = { message: 'exceeded retry limit', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, additionalDetails: null };

function signals(...lines: string[]) {
  const sink = new RecSink();
  const translator = new CodexTranslator(sink);
  for (const line of lines) translator.feed(line);
  return sink.log;
}

test('the model thinking, writing, a tool and the end of the turn each reach the watchdog as what they are', () => {
  assert.deepEqual(signals(thread, begin, event('item/reasoning/summaryTextDelta', { delta: 'hm' }), words('hi'), started('c1'),
    event('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'x' }), completed('c1'), usage(1200), end), [
    'noise', 'waiting', 'output:thinking', 'output:text', `tool_start:commandExecution:{"command":"/bin/bash -lc 'make all'"}`,
    'tool_active:c1', 'tool_end:commandExecution', 'waiting', 'context_window:gpt-6.1-sol:475000', 'alive', 'turn_end:true:']);
  assert.deepEqual(signals('not json', event('configWarning'), JSON.stringify({ id: 0, method: 'item/commandExecution/requestApproval', params: {} }),
    JSON.stringify({ id: 'acp-3', error: { code: -32600, message: 'unknown model' } })), ['noise', 'noise', 'alive', 'error:unknown model']);
  const translator = new CodexTranslator(new RecSink());
  assert.deepEqual([translator.name(), translator.granularity()], ['codex', 'token']);
});

test('every kind of tool call is a running tool; what is no tool call is not', () => {
  const start = (item: Data) => signals(event('item/started', { item: { id: 'i', ...item } }));
  assert.deepEqual(start({ type: 'fileChange', changes: [{ path: '/w/a' }, { path: '/w/b' }] }), ['tool_start:fileChange:{"path":"/w/a /w/b"}']);
  assert.deepEqual(start({ type: 'mcpToolCall', server: 'probe', tool: 'echo', arguments: { s: 'hi' } }), ['tool_start:mcpToolCall:{"s":"hi"}']);
  assert.deepEqual(start({ type: 'webSearch', query: 'q' }), ['tool_start:webSearch:{"query":"q"}']);
  for (const type of ['userMessage', 'contextCompaction', 'subAgentActivity']) assert.deepEqual(start({ type }), ['alive'], type);
  assert.deepEqual(start({ type: 'reasoning' }), ['output:thinking']);
});

test('a command still open when the turn ends, or when the model has gone on, runs in the background and is no tool of the turn', () => {
  const [, , ...ended] = signals(begin, started('c1'), end, event('item/commandExecution/outputDelta', { itemId: 'c1' }), completed('c1'));
  assert.deepEqual(ended, ['tool_end:commandExecution', 'turn_end:true:', 'noise', 'alive']);
  const [, , ...on] = signals(begin, started('c1'), usage(1200), completed('c1'));
  assert.deepEqual(on, ['context_window::475000', 'tool_end:commandExecution', 'waiting', 'alive']);
});

test('a sub-agent at work is one tool of the turn, and its own words, errors and end are not the turn\'s', () => {
  assert.deepEqual(signals(begin, agentTurn('turn/started'), words('inner', 'agent'), agentTurn('turn/completed'), event('thread/status/changed', {}, 'agent'), end),
    ['waiting', 'tool_start:Agent:', 'tool_start:Agent:', 'tool_end:Agent', 'waiting', 'alive', 'turn_end:true:']);
  assert.deepEqual(signals(begin, agentTurn('turn/started'), end, words('inner', 'agent')), ['waiting', 'tool_start:Agent:', 'tool_end:Agent', 'turn_end:true:', 'alive']);
});

test('an error carries its status in front, where a page and the watchdog look for it', () => {
  const failures = new CodexFailures();
  const read = (message: string, codexErrorInfo: CodexTurnError['codexErrorInfo'], additionalDetails?: string) =>
    failures.read({ message, codexErrorInfo, additionalDetails });
  assert.deepEqual(failures.read(limited), { message: '429: exceeded retry limit' });
  assert.deepEqual(read('signed out', 'unauthorized', 'log in'), { message: '401: signed out\nlog in' });
  assert.deepEqual(read('odd', { httpConnectionFailed: { httpStatusCode: null } }), { message: 'odd' });
  assert.deepEqual(read('odd', null), { message: 'odd' });
  for (const kind of ['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded']) assert.deepEqual(read('cap', kind), { message: '402: cap' });
  assert.deepEqual(read('bad', 'badRequest'), { message: '400: bad' });
  assert.deepEqual(read('no more', 'usageLimitExceeded'), { message: '402: no more' }, 'no time to wait for');
  const at = Math.floor(Date.now() / 1000) + 3600, window = { usedPercent: 100, windowDurationMins: 300 };
  failures.limits({ primary: { ...window, resetsAt: at }, secondary: { ...window, resetsAt: at + 60 } });
  failures.limits({ primary: null, secondary: null });
  assert.deepEqual(read('no more', 'usageLimitExceeded'), { message: '429: no more', resetsAt: (at + 60) * 1000 });
  assert.deepEqual(read('busy', 'rateLimitExceeded'), { message: '429: busy' });
  assert.deepEqual(signals(event('error', { error: limited, willRetry: true }), event('error', { error: limited, willRetry: false }),
    event('turn/completed', turn('failed', { error: limited })), event('turn/completed', turn('interrupted'))),
  ['waiting', 'error:429: exceeded retry limit', 'error:429: exceeded retry limit', 'turn_end:false:429: exceeded retry limit', 'turn_end:true:']);
});

function watch(limits: TurnLimits, t: { mock: { timers: { enable(o: { apis: ('setTimeout' | 'Date')[] }): void; tick(ms: number): void } } }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const seen: string[] = [];
  const watched = watchTurn('codex', { stallWindowMs: -1, stepTimeoutMs: 0, ...limits }, (kind, cause) => seen.push(cause ? `${kind}:${cause}` : kind));
  return { watched, seen, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('a background command outlives the tool limit while the model works in the same turn and in a later one', t => {
  const { watched, seen, tick } = watch({ silenceWindowMs: 1000, toolWindowMs: 3000 }, t);
  for (const line of [begin, started('c1'), usage(1200)]) watched.feed(line);
  for (let i = 0; i < 5; i++) { tick(900); watched.feed(words('.')); }
  watched.feed(end);
  watched.waiting();
  tick(60_000);
  watched.requestStarted();
  watched.feed(begin);
  for (let i = 0; i < 5; i++) { tick(900); watched.feed(words('.')); }
  assert.deepEqual(seen, []);
  tick(1000);
  assert.deepEqual(seen, ['step.stalled:model_hung']);
  watched.close();
});

test('a command in the foreground gets the tool limit, a silent model the silence limit', t => {
  const { watched, seen, tick } = watch({ silenceWindowMs: 1000, toolWindowMs: 3000 }, t);
  for (const line of [begin, started('c1')]) watched.feed(line);
  tick(2999);
  assert.deepEqual(seen, []);
  tick(1);
  assert.deepEqual(seen, ['step.stalled:tool_hung']);
  watched.close();
});

test('a sub-agent that keeps working keeps the waiting turn alive', t => {
  const { watched, seen, tick } = watch({ silenceWindowMs: 1000, toolWindowMs: 3000 }, t);
  for (const line of [begin, agentTurn('turn/started'), words('waiting for it')]) watched.feed(line);
  for (let i = 0; i < 5; i++) { tick(900); watched.feed(words('.', 'agent')); }
  tick(2500);
  assert.deepEqual(seen, []);
  watched.feed(agentTurn('turn/completed'));
  tick(1000);
  assert.deepEqual(seen, ['step.stalled:model_hung']);
  watched.close();
});

test('a rate limit Codex keeps retrying is reported after an hour', t => {
  const { watched, seen, tick } = watch({ silenceWindowMs: 10 * 60 * 60_000 }, t);
  watched.feed(begin);
  watched.feed(event('error', { error: limited, willRetry: true }));
  tick(60 * 60_000);
  assert.deepEqual(seen, ['step.model_wait']);
});

test('a task counts fresh input and output of every thread, and reports the final answer of its own', () => {
  const parser = new StreamParser('codex');
  const feed = (...lines: string[]) => lines.forEach(line => parser.feed(line));
  feed(thread, begin, words('looking'));
  assert.equal(parser.text(), 'looking', 'a run cut short still reports what was written');
  feed(said('looking around', 'commentary'), usage(1200));
  assert.equal(parser.tokens(), 1020);
  feed(agentTurn('turn/started'), said('inner', null, 'agent'), usage(700, 'agent'), usage(2400), end);
  assert.equal(parser.tokens(), 2220 + 520);
  assert.equal(parser.text(), 'looking around');
  feed(said('done', 'final_answer'));
  assert.deepEqual([parser.text(), parser.error()], ['done', '']);
  feed(event('turn/completed', turn('failed', { error: limited })));
  assert.equal(parser.error(), '429: exceeded retry limit');
  const refused = new StreamParser('codex');
  refused.feed(JSON.stringify({ id: 'acp-2', error: { code: -32600, message: 'unknown model' } }));
  assert.equal(refused.error(), 'unknown model');
});

test('the context reading is the last call of the main thread, against the window Codex names', () => {
  const reader = new ContextReader('codex', () => new Date('2026-12-29T00:00:00Z'));
  assert.deepEqual([reader.feed(thread), reader.feed(begin)], [null, null]);
  const context = reader.feed(usage(9000, undefined, 4730))!;
  assert.deepEqual(contextUsage(context, new Map([['gpt-6.1-sol', 475_000]])),
    { model: 'gpt-6.1-sol', tokens: 4750, as_of: '2026-12-29T00:00:00Z', window: 475_000, percent: 1 });
  reader.feed(agentTurn('turn/started'));
  assert.equal(reader.feed(usage(100, 'agent')), null);
  assert.equal(reader.context().tokens, 4750);
});
