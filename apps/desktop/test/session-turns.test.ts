// carries: packages/ui/src/session/session-turns.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDuration } from '@polyforge/ui/kit/browser';
import { layoutTurns, processLabel, wakeLabel } from '@polyforge/ui/session/model';
import type { TurnRow } from '@polyforge/ui/session/model';

type Row = TurnRow & { id: string };
const user = (id: string, timestamp?: number): Row => ({ id, role: 'user', timestamp });
const reply = (id: string, timestamp?: number): Row => ({ id, role: 'assistant', timestamp });
const tool = (id: string): Row => ({ id, tool: true });
const silent = (id: string): Row => ({ id, role: 'assistant', silent: true });
const settled = { running: false, interrupted: false };
const ids = (rows: Row[] | undefined) => rows?.map(row => row.id);
type Shape = { flat?: string[]; anchor?: string; process?: string[]; final?: string; messages?: number; tools?: number;
  durationMs?: number; answered?: boolean; after?: string[] };
const shape = (rows: Row[], options = settled) => layoutTurns(rows, options).map((turn): Shape => turn.kind === 'flat'
  ? { flat: ids(turn.rows) }
  : { anchor: turn.anchor?.id, process: ids(turn.process), final: turn.final?.id, messages: turn.messages,
    tools: turn.tools, durationMs: turn.durationMs, answered: turn.answered, ...(turn.after.length ? { after: ids(turn.after) } : {}) });

const rounds = (rows: Row[], options = settled) => layoutTurns(rows, options).flatMap(turn => turn.kind === 'flat' ? []
  : [{ shown: ids(turn.shown), current: ids(turn.current), woken: turn.woken, compacted: turn.compacted, open: turn.open }]);
/** The wakes that have not answered: their rows, those shown beside the fold line, and whether they stay open (running). */
const wakes = (rows: Row[], options: Parameters<typeof layoutTurns>[1] = settled) => layoutTurns(rows, options).flatMap(turn =>
  turn.kind === 'turn' && turn.wake ? [{ rows: ids(turn.wake.rows), shown: ids(turn.wake.shown), open: turn.wake.open }] : []);

test('a finished turn folds the replies and tool calls before its final answer', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  assert.deepEqual(shape([user('u', at), reply('a1', at + 1_000), tool('t1'), tool('t2'), reply('a2', at + 14_000)]), [
    { anchor: 'u', process: ['a1', 't1', 't2'], final: 'a2', messages: 1, tools: 2, durationMs: 14_000, answered: true },
  ]);
});

test('a turn without a process stays flat, and so does one without any reply', () => {
  assert.deepEqual(shape([user('u'), reply('a')]), [{ flat: ['u', 'a'] }]);
  assert.deepEqual(shape([user('u'), tool('t1'), tool('t2')]), [{ flat: ['u', 't1', 't2'] }]);
  assert.deepEqual(shape([user('u')]), [{ flat: ['u'] }]);
});

test('tool calls alone before the answer fold with no message count', () => {
  const [turn] = shape([user('u'), tool('t'), reply('a')]);
  assert.deepEqual(turn, { anchor: 'u', process: ['t'], final: 'a', messages: 0, tools: 1, durationMs: undefined, answered: true });
  assert.equal(processLabel({ messages: 0, tools: 1 }), '1 次工具调用');
});

test('a turn that ends on a tool call takes its last reply as the answer, folds what came before and shows the calls after it', () => {
  // pi-web findFinalAssistantIndex: the last reply with text, whatever follows it.
  assert.deepEqual(shape([user('u'), reply('a1'), tool('t1'), reply('a2'), tool('t2')]), [
    { anchor: 'u', process: ['a1', 't1'], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true, after: ['t2'] },
  ]);
  // Thinking alone among the calls after it shows with them.
  assert.deepEqual(shape([user('u'), tool('t1'), reply('a'), silent('s'), tool('t2'), tool('t3')]), [
    { anchor: 'u', process: ['t1'], final: 'a', messages: 0, tools: 1, durationMs: undefined, answered: true, after: ['s', 't2', 't3'] },
  ]);
  // With nothing before the answer it stays flat, in order.
  assert.deepEqual(shape([user('u'), reply('a'), tool('t')]), [{ flat: ['u', 'a', 't'] }]);
  // Stopped there, the process stays open as for any stopped turn.
  assert.deepEqual(shape([user('u'), reply('a1'), tool('t1'), reply('a2'), tool('t2')], { running: false, interrupted: true }), [
    { anchor: 'u', process: ['a1', 't1'], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: false, after: ['t2'] },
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
    { anchor: 'u1', process: ['a1', 't1'], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true },
    { flat: ['steer', 'b1'] },
  ]);
});

test('only the last turn stays open after a stop or an error', () => {
  const rows = [user('u1'), reply('a1'), tool('t1'), reply('a2'), user('u2'), reply('b1'), tool('t2'), reply('b2')];
  assert.deepEqual(shape(rows, { running: false, interrupted: true }).map(turn => turn.answered), [true, false]);
});

test('a reply of thinking alone folds with the process and counts as no message; it is never the answer', () => {
  assert.deepEqual(shape([user('u'), silent('s1'), tool('t'), reply('a1'), silent('s2'), tool('t2'), reply('a2')]), [
    { anchor: 'u', process: ['s1', 't', 'a1', 's2', 't2'], final: 'a2', messages: 1, tools: 2, durationMs: undefined, answered: true },
  ]);
  // Thinking after the last text does not undo the answer (pi-web findFinalAssistantIndex): it folds with the process,
  // nothing shows under the answer.
  assert.deepEqual(shape([user('u'), silent('s1'), tool('t'), reply('a1'), silent('s2')]), [
    { anchor: 'u', process: ['s1', 't', 's2'], final: 'a1', messages: 0, tools: 1, durationMs: undefined, answered: true },
  ]);
  assert.deepEqual(shape([user('u'), reply('a1'), silent('s')]), [
    { anchor: 'u', process: ['s'], final: 'a1', messages: 0, tools: 0, durationMs: undefined, answered: true },
  ]);
});

test("an answer's own thinking folds: a turn of one reply with thinking shows a fold over its text", () => {
  const thought = (id: string): Row => ({ id, role: 'assistant', thinking: true });
  assert.deepEqual(shape([user('u'), thought('a')]), [
    { anchor: 'u', process: [], final: 'a', messages: 0, tools: 0, durationMs: undefined, answered: true },
  ]);
  // Without thinking to fold it stays flat.
  assert.deepEqual(shape([user('u'), reply('a')]), [{ flat: ['u', 'a'] }]);
  // Running, nothing folds yet.
  assert.deepEqual(shape([user('u'), thought('a')], { running: true, interrupted: false }), [{ flat: ['u', 'a'] }]);
});

test('every call before the answer folds and counts, a sub-agent still running among them (the running list is its live place)', () => {
  assert.deepEqual(shape([user('u'), tool('agent'), tool('t'), reply('a1'), tool('done-agent'), reply('a2')]), [
    { anchor: 'u', process: ['agent', 't', 'a1', 'done-agent'], final: 'a2', messages: 1, tools: 3, durationMs: undefined, answered: true },
  ]);
  // Even with nothing else before the answer: the turn folds over it.
  assert.deepEqual(shape([user('u'), tool('a1'), tool('a2'), tool('a3'), reply('a')]), [
    { anchor: 'u', process: ['a1', 'a2', 'a3'], final: 'a', messages: 0, tools: 3, durationMs: undefined, answered: true },
  ]);
  // Woken, the turn before the wake keeps it in its fold.
  const rows: Row[] = [user('u'), tool('agent'), reply('a1'), { id: 'n', role: 'notice' }, tool('t'), reply('b1')];
  const live = { running: true, interrupted: false };
  assert.deepEqual(shape(rows, live), [
    { anchor: 'u', process: ['agent'], final: 'a1', messages: 0, tools: 1, durationMs: undefined, answered: true },
  ]);
});

test('a page that starts inside a turn folds its rows without a duration', () => {
  assert.deepEqual(shape([reply('a1', 1_000), tool('t'), reply('a2', 9_000), user('u', 10_000), reply('b', 11_000)]), [
    { anchor: undefined, process: ['a1', 't'], final: 'a2', messages: 1, tools: 1, durationMs: undefined, answered: true },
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
  assert.deepEqual(shape([user('u1'), reply('a1'), user('u2'), tool('t'), reply('a2'), user('u3'), reply('a3'), tool('t3'), reply('a4'),
    user('u4'), tool('t4')]).map(turn => 'flat' in turn ? 'flat' : turn.answered ? 'folded' : 'open'), ['flat', 'folded', 'folded', 'flat']);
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
    { anchor: 'u', process: ['bg_run', 'a1', 'n', 'bg_output'], final: 'b1', messages: 0, tools: 2, durationMs: 36_000, answered: true },
  ]);
  // Folded, the round before the wake still shows its last reply: it is often written to the owner.
  assert.deepEqual(rounds(rows), [{ shown: ['a1'], current: [], woken: 1, compacted: 0, open: false }]);
  // The turn after it still starts at its user message.
  assert.deepEqual(shape([...rows, user('u2'), reply('c')]).map(turn => 'anchor' in turn ? turn.anchor : turn.flat?.[0]), ['u', 'u2']);
});

test('a round with no notice row — one the runtime started by itself — continues the turn too', () => {
  assert.deepEqual(shape([user('u'), reply('a1'), reply('b1'), tool('t'), reply('b2')]), [
    { anchor: 'u', process: ['a1', 'b1', 't'], final: 'b2', messages: 2, tools: 1, durationMs: undefined, answered: true },
  ]);
});

test('a wake-up stays open while it runs and folds under a line after the stop or end; once it answers the turn folds as one', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  const rows = [user('u', at), tool('bg_run'), reply('a1', at + 4_000), notice('n'), tool('bg_output')];
  const live = { running: true, interrupted: false }, stopped = { running: false, interrupted: true };
  // The turn before the wake stays as it had ended — its answer, its fold and time — while the wake runs, stopped, or
  // ended without a word, live and read back.
  const before = shape(rows.slice(0, 3));
  assert.deepEqual(before, [{ anchor: 'u', process: ['bg_run'], final: 'a1', messages: 0, tools: 1, durationMs: 4_000, answered: true }]);
  for (const options of [live, stopped, settled]) {
    assert.deepEqual(shape(rows, options), before);
    assert.deepEqual(wakes(rows, options), [{ rows: ['n', 'bg_output'], shown: [], open: options === live }]);
  }
  assert.deepEqual(shape([...rows, reply('b1', at + 9_000)]), [
    { anchor: 'u', process: ['bg_run', 'a1', 'n', 'bg_output'], final: 'b1', messages: 0, tools: 2, durationMs: 9_000, answered: true },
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

test('a turn that ended names its answer, flat or folded, ending on a call too; a running turn and one with no reply have none', () => {
  const finals = (rows: Row[], options: Parameters<typeof layoutTurns>[1] = settled) => layoutTurns(rows, options).map(turn => turn.final?.id);
  assert.deepEqual(finals([user('u1'), reply('a'), user('u2'), reply('b1'), tool('t'), reply('b2')]), ['a', 'b2']);
  assert.deepEqual(finals([user('u'), tool('agent'), reply('a')]), ['a']);
  assert.deepEqual(finals([user('u'), reply('a'), tool('t')]), ['a']);
  assert.deepEqual(finals([user('u'), tool('t')]), [undefined]);
  assert.deepEqual(finals([user('u1'), reply('a'), user('u2'), reply('b1'), tool('t'), reply('b2')], { running: true, interrupted: false }),
    ['a', undefined]);
});

// A turn the agent was woken in many times shows, while it runs, only the round since the last wake; the rounds
// before fold under one line 「已唤醒 N 次 · …」, each still showing its last reply. A compaction starts a round too.
const compaction = (id: string): Row => ({ id, role: 'notice', compaction: true });

test('woken twice while it runs: the answered round folds, its reply shown, and the current wake stays open', () => {
  const rows = [user('u'), reply('a1'), tool('t1'), reply('a2'), notice('n1'), notice('n1b'), tool('t2'), reply('b1'), notice('n2'), reply('c1'), tool('t3')];
  const live = { running: true, interrupted: false };
  assert.deepEqual(shape(rows, live), [
    { anchor: 'u', process: ['a1', 't1', 'a2', 'n1', 'n1b', 't2'], final: 'b1', messages: 1, tools: 2, durationMs: undefined, answered: true },
  ]);
  // Two notices in a row are one wake.
  assert.deepEqual(rounds(rows, live), [{ shown: ['a2'], current: [], woken: 1, compacted: 0, open: false }]);
  // What the round said shows beside its line; running, the wake is open.
  assert.deepEqual(wakes(rows, live), [{ rows: ['n2', 'c1', 't3'], shown: ['c1'], open: true }]);
  const [turn] = layoutTurns(rows, live);
  assert.equal(turn.kind === 'turn' && processLabel(turn), '已唤醒 1 次 · 1 条消息 · 2 次工具调用');
});

test('ended, a turn woken twice folds as one: the last reply of each round shown, the last one the answer', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  const rows = [user('u', at), tool('t1'), reply('a1'), notice('n1'), tool('t2'), notice('n2'), reply('b0'), tool('t3'), reply('b1', at + 60_000)];
  assert.deepEqual(shape(rows), [
    { anchor: 'u', process: ['t1', 'a1', 'n1', 't2', 'n2', 'b0', 't3'], final: 'b1', messages: 1, tools: 3, durationMs: 60_000, answered: true },
  ]);
  // The round that ended on a call has no reply to show.
  assert.deepEqual(rounds(rows), [{ shown: ['a1'], current: [], woken: 2, compacted: 0, open: false }]);
  const [turn] = layoutTurns(rows, settled);
  assert.equal(turn.kind === 'turn' && processLabel(turn), '已唤醒 2 次 · 1 条消息 · 3 次工具调用 · 耗时 1 分 0 秒');
  // Stopped during its last round, it reads the same, folded: the page that saw the stop keeps its fold as it was.
  assert.deepEqual(rounds(rows, { running: false, interrupted: true }), [{ shown: ['a1'], current: [], woken: 2, compacted: 0, open: false }]);
  // Ended on a call: nothing answers what the last wakes did, so the turn before them stays and they fold after it, what
  // they said beside their line.
  for (const [list, line] of [[rows.slice(0, -1), { rows: ['n1', 't2', 'n2', 'b0', 't3'], shown: ['b0'] }],
    [rows.slice(0, 5), { rows: ['n1', 't2'], shown: [] }]] as const) {
    assert.deepEqual(shape(list), [{ anchor: 'u', process: ['t1'], final: 'a1', messages: 0, tools: 1, durationMs: undefined, answered: true }]);
    assert.deepEqual(wakes(list), [{ ...line, open: false }]);
  }
});

test('a compaction starts a round as a wake does, named apart', () => {
  const rows = [user('u'), tool('t1'), reply('a1'), compaction('c'), tool('t2'), reply('b1'), notice('n'), tool('t3')];
  const live = { running: true, interrupted: false };
  assert.deepEqual(rounds(rows, live), [{ shown: ['a1'], current: [], woken: 0, compacted: 1, open: false }]);
  assert.deepEqual(wakes(rows, live), [{ rows: ['n', 't3'], shown: [], open: true }]);
  // A compaction alone wakes nothing: the turn the user started goes on in the open.
  const asked = rows.slice(0, 5);
  assert.deepEqual(rounds(asked, live), [{ shown: ['a1'], current: ['c', 't2'], woken: 0, compacted: 1, open: false }]);
  assert.deepEqual(wakes(asked, live), []);
  // One inside a woken round stays under the wake's line.
  assert.deepEqual(wakes([user('u'), reply('a'), notice('n'), tool('t1'), compaction('c'), tool('t2')], live).map(line => line.rows), [['n', 't1', 'c', 't2']]);
  const [turn] = layoutTurns(rows, live);
  assert.equal(turn.kind === 'turn' && processLabel(turn), '上下文压缩 1 次 · 2 次工具调用');
});

test('folded, a shown reply by another model than the one before it marks the switch; open, the marks follow every reply', () => {
  const glm = { id: 'glm-5.3' };
  const kimi = { id: 'kimi-k2' };
  const r = (id: string, model: { id: string }): Row => ({ id, role: 'assistant', model });
  const rows = [user('u'), r('a0', glm), tool('t1'), r('a1', kimi), notice('n'), r('b0', glm), tool('t2'), r('b1', kimi)];
  const [turn] = layoutTurns(rows, settled);
  assert.ok(turn.kind === 'turn');
  // Folded the replies shown are a1 then b1, both kimi after the head's glm: only a1 changed.
  assert.deepEqual(ids([...turn.switchedFolded]), ['a1']);
  assert.deepEqual(ids([...turn.switched]), ['a1', 'b0', 'b1']);
});

test('wakes that answer nothing gather under one line after the answer, which keeps its place', () => {
  const rows = [user('u'), tool('t0'), reply('a'), notice('n1'), tool('t1'), notice('n2'), silent('s'), tool('t2'), notice('n3')];
  for (const options of [settled, { running: true, interrupted: false }]) {
    assert.deepEqual(shape(rows, options).map(turn => [turn.process, turn.final]), [[['t0'], 'a']]);
    assert.deepEqual(wakes(rows, options), [{ rows: ['n1', 't1', 'n2', 's', 't2', 'n3'], shown: [], open: options.running === true }]);
  }
});

test('the answer keeps its place and the calls after it when the turn ended on starting the work that wakes it', () => {
  const rows = [user('u'), reply('a0'), tool('t0'), reply('a'), tool('agent')];
  const ended = shape(rows);
  assert.deepEqual(ended.map(turn => [turn.final, turn.after]), [['a', ['agent']]]);
  for (const options of [settled, { running: true, interrupted: false }]) {
    assert.deepEqual(shape([...rows, notice('n'), tool('t1')], options), ended);
    // With nothing before it to fold too.
    const bare = shape([user('u'), reply('a'), tool('agent'), notice('n'), tool('t1')], options);
    assert.deepEqual(bare.map(turn => [turn.process, turn.final, turn.after]), [[[], 'a', ['agent']]]);
  }
  // A turn with no reply before the wake folds.
  assert.deepEqual(shape([user('u'), tool('t0'), notice('n'), tool('t1')]).map(turn => [turn.process, turn.final]), [[['t0'], undefined]]);
});

test('all a wake says to the owner shows beside its line until it answers', () => {
  const rows = [user('u'), reply('a'), notice('n1'), reply('b1'), tool('t1'), reply('b2'), tool('t2'), notice('n2'), reply('b3'), tool('t3')];
  for (const [options, open] of [[settled, false], [{ running: true, interrupted: false }, true]] as const) {
    assert.deepEqual(wakes(rows, options).map(line => line.shown), [['b1', 'b2', 'b3']]);
    assert.deepEqual(wakes(rows, options).map(line => line.open), [open]);
  }
  assert.deepEqual(wakes([...rows, reply('c')]), []);
});

test('a compaction after an answer is no wake without one: the answer and its time stay', () => {
  const at = Date.UTC(2026, 11, 1, 1);
  const rows = [user('u', at), reply('a', at + 1_000), notice('n'), tool('t'), reply('b', at + 9_000)];
  const [turn] = layoutTurns([...rows, compaction('c')], settled);
  assert.ok(turn.kind === 'turn');
  assert.deepEqual([turn.final?.id, turn.durationMs, turn.wake], ['b', 9_000, undefined]);
  // Woken again right after it, that wake alone has a line.
  assert.deepEqual(wakes([...rows, compaction('c'), notice('n2'), tool('t2')]).map(line => line.rows), [['c', 'n2', 't2']]);
});

test('what failed shows beside the wakes\' line, in order with what they said; every failure shows where nothing folds', () => {
  const failed = (row: Row): Row => ({ ...row, failed: true });
  assert.deepEqual(wakes([user('u'), reply('a'), failed(notice('n1')), tool('t1'), failed(tool('t2')), reply('b'), tool('t3')]),
    [{ rows: ['n1', 't1', 't2', 'b', 't3'], shown: ['n1', 't2', 'b'], open: false }]);
  assert.deepEqual(wakes([user('u'), reply('a'), failed(notice('n1')), tool('t1'), failed(notice('n2')), failed(notice('n3'))]).map(line => line.shown), [['n1', 'n2', 'n3']]);
  // Two failures and nothing else: both, and no line over them.
  assert.deepEqual(wakes([user('u'), reply('a'), failed(notice('n1')), failed(tool('t1')), failed(notice('n2'))]),
    [{ rows: ['n1', 't1', 'n2'], shown: ['n1', 't1', 'n2'], open: false }]);
});

test('the reply being written shows beside the wakes\' line once it has text', () => {
  const live = { running: true, interrupted: false };
  const writing: Row = { id: 'w', role: 'assistant' };
  const rows = [user('u'), reply('a'), notice('n'), reply('b'), tool('t')];
  assert.deepEqual(wakes([...rows, { ...writing, pending: true }], live).map(line => [line.shown, line.open]), [[['b'], true]]);
  assert.deepEqual(wakes([...rows, writing], live).map(line => line.shown), [['b', 'w']]);
});

test('a page that starts inside a wake folds it under the line; its answer, or a message of the user before the end, folds it as any turn', () => {
  const inWake = { ...settled, inWake: true };
  assert.deepEqual(wakes([tool('t1'), tool('t2')], inWake).map(line => [line.rows, line.open]), [[['t1', 't2'], false]]);
  assert.deepEqual(wakes([tool('t1'), tool('t2')], { ...inWake, running: true }).map(line => line.open), [true]);
  // A compaction inside it is part of it.
  assert.deepEqual(wakes([tool('t1'), compaction('c'), tool('t2')], inWake).map(line => line.rows), [['t1', 'c', 't2']]);
  assert.deepEqual(wakes([tool('t1'), reply('a')], inWake), []);
  assert.deepEqual(wakes([user('u'), tool('t1')], inWake), []);
});

test('a page that starts at a wake folds it under the line alone; one that starts inside a round whose start it has not read stays open', () => {
  for (const options of [settled, { running: true, interrupted: false }]) {
    assert.deepEqual(wakes([notice('n'), tool('t1')], options).map(line => [line.rows, line.open]), [[['n', 't1'], options.running === true]]);
    assert.deepEqual(shape([notice('n'), tool('t1')], options).map(turn => turn.process), [[]]);
    assert.deepEqual(shape([tool('t1'), tool('t2')], options), [{ flat: ['t1', 't2'] }]);
    assert.deepEqual(wakes([user('u'), notice('n'), tool('t1')], options), []);
  }
});

test('the wakes\' line names what woke the turn and how it ended, apart from what it only started', () => {
  const agent = { title: '开发版频道', kind: '子 Agent ', state: '已完成' };
  const task = (title: string | undefined, state: string) => ({ title, kind: '后台任务', state });
  const line = (causes: Parameters<typeof wakeLabel>[0]['causes'], started: string[] = [], tools = 0) => wakeLabel({ causes, started, tools });
  assert.deepEqual(line([agent], ['合入检查'], 3), { title: '开发版频道', state: ' · 子 Agent 已完成', rest: ' · 合入检查 已启动 · 3 次工具调用' });
  assert.equal(line([task('合入检查', '失败（退出码 1）')]).state, ' · 后台任务失败（退出码 1）');
  // A task whose name the page does not know is said to be one.
  assert.deepEqual(line([task(undefined, '已停止')], [], 1), { title: '', state: '后台任务已停止', rest: ' · 1 次工具调用' });
  assert.deepEqual(line([agent, task('合入检查', '已完成')], ['a', 'b']), { title: '合入检查', state: ' 等 2 项 · 已完成', rest: ' · 2 个后台任务已启动' });
  assert.equal(line([agent, task('a', '失败（退出码 1）'), task('b', '失败（退出码 2）'), task(undefined, '已停止')]).state, ' 等 4 项 · 1 项已完成、2 项失败、1 项已停止');
  // One whose words say no state is not counted as done.
  assert.equal(line([agent, { title: '某项通知' }]).state, ' 等 2 项 · 1 项已完成');
  assert.deepEqual(line([], [], 12), { title: '', state: '', rest: '12 次工具调用' });
});

const failure = (id: string): Row => ({ id, role: 'notice', error: true, failed: true });
const wakeUp = (id: string): Row => ({ id, role: 'notice' });
/** What a page shows with every fold closed. */
const folded = (rows: Row[], options = settled) => layoutTurns(rows, options).flatMap(turn => turn.kind === 'flat' ? ids(turn.rows)!
  : [turn.anchor, ...turn.process.filter(row => turn.shown.includes(row)), ...turn.current, turn.final, ...turn.after, ...turn.wake?.shown ?? []]
    .flatMap(row => row?.id ?? []));

test('a turn that failed ends in its error row, live and read back: it starts no round, counts as none and stays outside the fold', () => {
  for (const options of [settled, { running: false, interrupted: true }]) {
    // Nothing but the error; the error after a call; the error after some words, alone and with a process before them.
    assert.deepEqual(shape([user('u'), failure('e')], options), [{ flat: ['u', 'e'] }]);
    assert.deepEqual(shape([user('u'), tool('t'), failure('e')], options), [{ flat: ['u', 't', 'e'] }]);
    assert.deepEqual(shape([user('u'), reply('a'), failure('e')], options), [{ flat: ['u', 'a', 'e'] }]);
    const worked = [user('u'), tool('t'), reply('a'), failure('e')];
    assert.deepEqual(folded(worked, options), ['u', 'a', 'e']);
    assert.deepEqual(rounds(worked, options).map(({ woken, compacted }) => [woken, compacted]), [[0, 0]]);
    // The context was compacted after the answer, then the model failed.
    const compacted = [user('u'), tool('t'), reply('a'), { id: 'c', role: 'notice', compaction: true } as Row, failure('e')];
    assert.deepEqual(folded(compacted, options), ['u', 'a', 'e']);
    assert.deepEqual(rounds(compacted, options).map(turn => turn.compacted), [1]);
  }
});

test('a wake that failed shows its error beside the wake\'s line; an error before a wake is no part of that wake', () => {
  const failed = [user('u'), tool('t'), reply('a'), wakeUp('n'), failure('e')];
  assert.deepEqual(wakes(failed), [{ rows: ['n', 'e'], shown: ['e'], open: false }]);
  assert.deepEqual(rounds(failed).map(turn => turn.woken), [0]);
  // The turn failed, then its background work ended: the error keeps its place, while the wake runs and once it answered.
  const woken = [user('u'), tool('t'), failure('e'), wakeUp('n'), tool('t2')];
  assert.deepEqual(folded(woken, { running: true, interrupted: false }), ['u', 'e']);
  assert.deepEqual(wakes(woken, { running: true, interrupted: false }), [{ rows: ['n', 't2'], shown: [], open: true }]);
  assert.deepEqual(layoutTurns([user('u'), failure('e'), wakeUp('n'), tool('t2')], { running: true, interrupted: false })
    .map(turn => turn.kind === 'turn' && ids(turn.process)), [[]]);
  assert.deepEqual(folded([...woken, reply('b')]), ['u', 'e', 'b']);
  assert.deepEqual(rounds([...woken, reply('b')]).map(turn => turn.woken), [1]);
});

test('a line on which account a message goes to stands between two turns: neither folds it, and it is no wake', () => {
  const account: Row = { id: 'n', role: 'notice', account: true };
  const rows = [user('u'), reply('a1'), reply('a2'), account, user('v'), tool('t'), reply('b')];
  assert.deepEqual(shape(rows).map(({ flat, process, final }) => flat ?? [process, final]), [[['a1'], 'a2'], ['n'], [['t'], 'b']]);
  assert.deepEqual(rounds(rows).map(turn => turn.woken), [0, 0]);
  // The message itself has not come yet.
  assert.deepEqual(shape(rows.slice(0, 4), { running: true, interrupted: false }).map(({ flat, final }) => flat ?? final), ['a2', ['n']]);
});
