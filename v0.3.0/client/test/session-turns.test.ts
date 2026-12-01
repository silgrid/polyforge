// carries: v0.3.0/client/src/renderer/session-turns.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTurnDuration, layoutTurns, processLabel } from '../src/renderer/session-turns.ts';
import type { TurnRow } from '../src/renderer/session-turns.ts';

type Row = TurnRow & { id: string };
const user = (id: string, timestamp?: number): Row => ({ id, role: 'user', timestamp });
const reply = (id: string, timestamp?: number): Row => ({ id, role: 'assistant', timestamp });
const tool = (id: string, active = false): Row => ({ id, tool: true, active });
const settled = { running: false, interrupted: false };
const ids = (rows: Row[] | undefined) => rows?.map(row => row.id);
const shape = (rows: Row[], options = settled) => layoutTurns(rows, options).map(turn => turn.kind === 'flat'
  ? { flat: ids(turn.rows) }
  : { anchor: turn.anchor?.id, process: ids(turn.process), outside: ids(turn.outside), final: turn.final?.id, messages: turn.messages,
    tools: turn.tools, durationMs: turn.durationMs, answered: turn.answered });

test('a finished turn folds the replies and tool calls before its final answer', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  assert.deepEqual(shape([user('u', at), reply('a1', at + 1_000), tool('t1'), tool('t2'), reply('a2', at + 14_000)]), [
    { anchor: 'u', process: ['a1', 't1', 't2'], outside: [], final: 'a2', messages: 1, tools: 2, durationMs: 14_000, answered: true },
  ]);
});

test('a turn without a process stays flat, and so does one without any reply', () => {
  assert.deepEqual(shape([user('u'), reply('a')]), [{ flat: ['u', 'a'] }]);
  assert.deepEqual(shape([user('u'), tool('t1'), tool('t2')]), [{ flat: ['u', 't1', 't2'] }]);
  assert.deepEqual(shape([user('u')]), [{ flat: ['u'] }]);
});

test('tool calls alone before the answer fold with no message count', () => {
  const [turn] = shape([user('u'), tool('t'), reply('a')]);
  assert.deepEqual(turn, { anchor: 'u', process: ['t'], outside: [], final: 'a', messages: 0, tools: 1, durationMs: undefined, answered: true });
  assert.equal(processLabel({ messages: 0, tools: 1 }), '1 次工具调用');
});

test('a turn that ends on a tool call has no answer and stays open', () => {
  assert.deepEqual(shape([user('u'), reply('a'), tool('t')]), [
    { anchor: 'u', process: ['a', 't'], outside: [], final: undefined, messages: 1, tools: 1, durationMs: undefined, answered: false },
  ]);
});

test('the turn in progress stays flat; finished, it folds', () => {
  const rows = [user('u1'), reply('a1'), tool('t1'), reply('a2'), user('u2'), reply('b1'), tool('t2'), reply('b2')];
  const running = shape(rows, { running: true, interrupted: false });
  assert.equal(running.length, 2);
  assert.equal(running[0].answered, true);
  assert.deepEqual(running[1], { flat: ['u2', 'b1', 't2', 'b2'] });
  assert.deepEqual(shape(rows).map(turn => turn.answered), [true, true]);
});

test('a steering message starts a new turn; the one before folds once it has an answer', () => {
  const rows = [user('u1'), reply('a1'), tool('t1'), reply('a2'), user('steer'), reply('b1')];
  assert.deepEqual(shape(rows, { running: true, interrupted: false }), [
    { anchor: 'u1', process: ['a1', 't1'], outside: [], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true },
    { flat: ['steer', 'b1'] },
  ]);
});

test('only the last turn stays open after a stop or an error', () => {
  const rows = [user('u1'), reply('a1'), tool('t1'), reply('a2'), user('u2'), reply('b1'), tool('t2'), reply('b2')];
  assert.deepEqual(shape(rows, { running: false, interrupted: true }).map(turn => turn.answered), [true, false]);
});

test('a running sub-agent the live turn reports on stays outside the fold and out of the counts', () => {
  assert.deepEqual(shape([user('u'), tool('agent', true), tool('t'), reply('a1'), tool('done-agent'), reply('a2')]), [
    { anchor: 'u', process: ['t', 'a1', 'done-agent'], outside: ['agent'], final: 'a2', messages: 1, tools: 2, durationMs: undefined, answered: true },
  ]);
  // With nothing else before the answer there is nothing to fold.
  assert.deepEqual(shape([user('u'), tool('agent', true), reply('a')]), [{ flat: ['u', 'agent', 'a'] }]);
});

test('a page that starts inside a turn folds its rows without a duration', () => {
  assert.deepEqual(shape([reply('a1', 1_000), tool('t'), reply('a2', 9_000), user('u', 10_000), reply('b', 11_000)]), [
    { anchor: undefined, process: ['a1', 't'], outside: [], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true },
    { flat: ['u', 'b'] },
  ]);
});

test('a missing or inverted time leaves the duration out', () => {
  const duration = (rows: Row[]) => {
    const [turn] = layoutTurns(rows, settled);
    return turn.kind === 'turn' ? turn.durationMs : 'flat';
  };
  assert.equal(duration([user('u'), tool('t'), reply('a', 5_000)]), undefined);
  assert.equal(duration([user('u', 9_000), tool('t'), reply('a', 5_000)]), undefined);
  assert.equal(duration([user('u', 1_000), tool('t'), reply('a', 5_000)]), 4_000);
});

test('several turns mix folded and flat', () => {
  assert.deepEqual(shape([user('u1'), reply('a1'), user('u2'), tool('t'), reply('a2'), user('u3'), reply('a3'), tool('t3')]).map(turn =>
    'flat' in turn ? 'flat' : turn.answered ? 'folded' : 'open'), ['flat', 'folded', 'open']);
});

test('the fold line names its parts and leaves out what is zero or unknown', () => {
  assert.equal(processLabel({ messages: 2, tools: 3, durationMs: 14_999 }), '2 条消息 · 3 次工具调用 · 耗时 14 秒');
  assert.equal(processLabel({ messages: 1, tools: 0 }), '1 条消息');
  assert.equal(formatTurnDuration(0), '0 秒');
  assert.equal(formatTurnDuration(185_000), '3 分 5 秒');
  assert.equal(formatTurnDuration(3_725_000), '1 小时 2 分 5 秒');
  assert.equal(formatTurnDuration(-5), '0 秒');
});

test('a notice — background work that ended and woke the agent — starts a turn of its own', () => {
  const notice = (id: string, timestamp?: number): Row => ({ id, role: 'notice', timestamp });
  assert.deepEqual(shape([user('u'), reply('a1'), tool('t'), reply('a2'), notice('n', 1_000), reply('b1', 1_500), tool('t2'), reply('b2', 4_000)]), [
    { anchor: 'u', process: ['a1', 't'], outside: [], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true },
    { anchor: 'n', process: ['b1', 't2'], outside: [], final: 'b2', messages: 1, tools: 1, durationMs: 3_000, answered: true },
  ]);
});
