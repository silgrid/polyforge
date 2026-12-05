// carries: apps/client/src/renderer/session-turns.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDuration } from '../src/renderer/format.ts';
import { layoutTurns, processLabel } from '../src/renderer/session-turns.ts';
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
  assert.equal(formatDuration(0), '0 秒');
  assert.equal(formatDuration(185_000), '3 分 5 秒');
  assert.equal(formatDuration(3_725_000), '1 小时 2 分 5 秒');
  assert.equal(formatDuration(-5), '0 秒');
});

// D24: a round the agent runs without a user message — woken by background work that ended (its notice row), or any
// other round the runtime starts by itself — continues the turn before it instead of starting one.
const notice = (id: string, timestamp?: number): Row => ({ id, role: 'notice', timestamp });

test('a wake-up continues the turn before it: its notice in place, its reply the answer, the earlier answer folded', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  const rows = [user('u', at), tool('bg_run'), reply('a1', at + 4_000), notice('n', at + 34_000), tool('bg_output'), reply('b1', at + 36_000)];
  assert.deepEqual(shape(rows), [
    { anchor: 'u', process: ['bg_run', 'a1', 'n', 'bg_output'], outside: [], final: 'b1', messages: 1, tools: 2, durationMs: 36_000, answered: true },
  ]);
  // The turn after it still starts at its user message.
  assert.deepEqual(shape([...rows, user('u2'), reply('c')]).map(turn => 'anchor' in turn ? turn.anchor : turn.flat?.[0]), ['u', 'u2']);
});

test('a round with no notice row — one the runtime started by itself — continues the turn too', () => {
  assert.deepEqual(shape([user('u'), reply('a1'), reply('b1'), tool('t'), reply('b2')]), [
    { anchor: 'u', process: ['a1', 'b1', 't'], outside: [], final: 'b2', messages: 2, tools: 1, durationMs: undefined, answered: true },
  ]);
});

test('while the wake-up runs the whole turn is flat and has no answer; once it ends the turn folds as one', () => {
  const rows = [user('u'), tool('bg_run'), reply('a1'), notice('n'), tool('bg_output')];
  assert.deepEqual(shape(rows, { running: true, interrupted: false }), [{ flat: ['u', 'bg_run', 'a1', 'n', 'bg_output'] }]);
  assert.deepEqual(layoutTurns(rows, { running: true, interrupted: false }).map(turn => turn.final), [undefined]);
  // Before the wake the turn had folded on its first answer.
  assert.deepEqual(shape(rows.slice(0, 3)), [
    { anchor: 'u', process: ['bg_run'], outside: [], final: 'a1', messages: 0, tools: 1, durationMs: undefined, answered: true },
  ]);
  assert.deepEqual(shape([...rows, reply('b1')]), [
    { anchor: 'u', process: ['bg_run', 'a1', 'n', 'bg_output'], outside: [], final: 'b1', messages: 1, tools: 2, durationMs: undefined, answered: true },
  ]);
  // A wake-up that ends on a call, or was stopped, leaves the turn open with no answer.
  assert.deepEqual(shape(rows), [
    { anchor: 'u', process: ['bg_run', 'a1', 'n', 'bg_output'], outside: [], final: undefined, messages: 1, tools: 2, durationMs: undefined, answered: false },
  ]);
});

test('a wake-up keeps the turn\'s one head; a reply by another model shows the switch, open and folded', () => {
  const glm5 = { id: 'glm-5.3', provider: 'zai' };
  const k2 = { id: 'kimi-k2', provider: 'moonshot' };
  const rows = [user('u'), tool('bg_run'), { ...reply('a1'), model: glm5 }, notice('n'), { ...reply('b1'), model: k2 }];
  const [turn] = layoutTurns(rows, settled);
  assert.equal(turn.head?.model?.id, 'glm-5.3');
  assert.deepEqual([...turn.switched].map(row => row.id), ['b1']);
  assert.equal(turn.kind === 'turn' && turn.finalSwitchedFolded, true);
  // The same model: no switch anywhere.
  const same = layoutTurns([...rows.slice(0, 4), { ...reply('b1'), model: glm5 }], settled)[0];
  assert.deepEqual([...same.switched], []);
  assert.equal(same.kind === 'turn' && same.finalSwitchedFolded, false);
});

test('a page that starts at a wake-up\'s notice folds it into the rows it has, under one head', () => {
  const [turn] = layoutTurns([notice('n'), tool('t'), reply('b1')], settled);
  assert.equal(turn.kind, 'turn');
  assert.ok(turn.head);
  assert.deepEqual(turn.kind === 'turn' && { anchor: turn.anchor, process: ids(turn.process), final: turn.final?.id }, { anchor: undefined, process: ['n', 't'], final: 'b1' });
});

// D23-L1: a turn reads as one reply under one head; a reply by another model than the one shown before it names it.
const glm = { id: 'glm-5.3', provider: 'zai' };
const kimi = { id: 'kimi-k2', provider: 'moonshot' };
const by = (row: Row, model: { id: string; provider?: string }): Row => ({ ...row, model });
const heading = (rows: Row[], options: Parameters<typeof layoutTurns>[1] = settled) => layoutTurns(rows, options).map(turn => ({
  head: turn.head?.model?.id ?? (turn.head ? 'harness' : undefined),
  switched: rows.filter(row => turn.switched.has(row)).map(row => row.id),
  ...(turn.kind === 'turn' ? { folded: turn.finalSwitchedFolded } : {}),
}));

test('a turn has one head, with its first recorded model; one with no reply or call has none', () => {
  assert.deepEqual(heading([user('u'), tool('t'), by(reply('a1'), glm), tool('t2'), by(reply('a2'), glm)]),
    [{ head: 'glm-5.3', switched: [], folded: false }]);
  assert.deepEqual(heading([user('u'), tool('t')]), [{ head: 'harness', switched: [] }]);
  assert.deepEqual(heading([user('u'), reply('a')]), [{ head: 'harness', switched: [] }]);
  assert.deepEqual(heading([user('u')]), [{ head: undefined, switched: [] }]);
  // A page that starts inside a turn heads its rows too.
  assert.deepEqual(heading([tool('t'), by(reply('a'), kimi)]), [{ head: 'kimi-k2', switched: [], folded: false }]);
});

test('a switch mid-turn shows on the reply where it happened, and on the answer that follows the folded process', () => {
  const rows = [user('u'), by(reply('a1'), glm), tool('t1'), by(reply('a2'), kimi), tool('t2'), by(reply('a3'), kimi)];
  assert.deepEqual(heading(rows), [{ head: 'glm-5.3', switched: ['a2'], folded: true }]);
  // Back to the first model: open, it shows twice; folded, the answer is the head's model again.
  const back = [...rows.slice(0, 5), by(reply('a3'), glm)];
  assert.deepEqual(heading(back), [{ head: 'glm-5.3', switched: ['a2', 'a3'], folded: false }]);
  // A reply with no recorded model neither switches nor hides a later switch.
  assert.deepEqual(heading([user('u'), by(reply('a1'), glm), tool('t'), reply('a2'), tool('t2'), by(reply('a3'), kimi)]),
    [{ head: 'glm-5.3', switched: ['a3'], folded: true }]);
  // The same model ID under an unreported provider is no switch.
  assert.deepEqual(heading([user('u'), by(reply('a1'), glm), tool('t'), by(reply('a2'), { id: 'glm-5.3' })]),
    [{ head: 'glm-5.3', switched: [], folded: false }]);
});

test('the turn in progress is headed by the runtime model until a reply records its own', () => {
  const running = { running: true, interrupted: false, runtimeModel: kimi };
  assert.deepEqual(heading([user('u'), tool('t')], running), [{ head: 'kimi-k2', switched: [] }]);
  assert.deepEqual(heading([user('u'), tool('t'), by(reply('a'), glm)], running), [{ head: 'glm-5.3', switched: [] }]);
  // Only the turn in progress: an earlier turn without a recorded model shows the harness alone.
  assert.deepEqual(heading([user('u1'), tool('t'), reply('a'), user('u2'), tool('t2')], running),
    [{ head: 'harness', switched: [], folded: false }, { head: 'kimi-k2', switched: [] }]);
});

test('a turn that ended names its answer, flat or folded; a running turn and one ending on a call have none', () => {
  const finals = (rows: Row[], options: Parameters<typeof layoutTurns>[1] = settled) => layoutTurns(rows, options).map(turn => turn.final?.id);
  assert.deepEqual(finals([user('u1'), reply('a'), user('u2'), reply('b1'), tool('t'), reply('b2')]), ['a', 'b2']);
  assert.deepEqual(finals([user('u'), tool('agent', true), reply('a')]), ['a']);
  assert.deepEqual(finals([user('u'), reply('a'), tool('t')]), [undefined]);
  assert.deepEqual(finals([user('u'), tool('t')]), [undefined]);
  assert.deepEqual(finals([user('u1'), reply('a'), user('u2'), reply('b1'), tool('t'), reply('b2')], { running: true, interrupted: false }),
    ['a', undefined]);
});
