// carries: packages/ui/src/session/tool-runs.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyToolRuns, reduceToolRuns } from '@polyforge/ui/session/model';
import type { ToolRuns } from '@polyforge/ui/session/model';

// A history read keeps the live calls it holds, and the ones still running; a call past what it holds lies before its
// tail (the page reads the last 50 rows), and a refreshed page would not show it (「402 次工具调用」).

const call = (state: ToolRuns, key: string, phase: 'start' | 'end') => {
  const identity = { type: 'tool' as const, toolCallId: `call-${key}`, toolName: 'Bash', toolKey: key };
  return reduceToolRuns(state, phase === 'start' ? { ...identity, phase } : { ...identity, phase, output: 'ok', isError: false });
};
const keys = (state: ToolRuns) => ({ previous: state.previous.map(run => run.key), current: [...state.current.values()].map(run => run.key) });
const read = (state: ToolRuns, held: string[]) => reduceToolRuns(state, { type: 'history', keys: new Set(held) });

test('a read drops the calls of earlier turns it does not hold, unless running', () => {
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  state = call(call(state, 'a', 'start'), 'a', 'end');
  state = call(state, 'b', 'start');
  state = call(call(state, 'c', 'start'), 'c', 'end');
  state = reduceToolRuns(state, { type: 'turn-start' });
  assert.deepEqual(keys(read(state, ['c'])), { previous: ['c'], current: [] });
  // b was running when the turn ended: unknown now, it goes too.
  assert.deepEqual(keys(state), { previous: ['a', 'b', 'c'], current: [] });
});

test('after its turn ends, a read drops that turn\'s calls it does not hold too; while the turn runs it keeps them', () => {
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  state = call(call(state, 'early', 'start'), 'early', 'end');
  state = call(call(state, 'late', 'start'), 'late', 'end');
  state = call(state, 'bg', 'start');
  // Running: the read at the turn's start does not hold its calls yet.
  assert.deepEqual(keys(read(state, [])), { previous: [], current: ['early', 'late', 'bg'] });
  state = reduceToolRuns(state, { type: 'turn-end' });
  // Ended: the read's tail starts after `early`; `bg` is unknown now, and not in the read either.
  assert.deepEqual(keys(read(state, ['late'])), { previous: [], current: ['late'] });
  // A read that changes nothing keeps the state itself.
  const held = read(state, ['early', 'late', 'bg']);
  assert.equal(held, state);
});

test('while the turn runs, a read drops the ended calls it does not hold that came before it started: they lie before its tail', () => {
  const at = (state: ToolRuns, key: string, seq: number) => reduceToolRuns(
    reduceToolRuns(state, { type: 'tool', toolCallId: `call-${key}`, toolName: 'Bash', toolKey: key, phase: 'start', seq }),
    { type: 'tool', toolCallId: `call-${key}`, toolName: 'Bash', toolKey: key, phase: 'end', output: 'ok', isError: false, seq });
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  state = at(at(state, 'early', 1), 'held', 2);
  state = reduceToolRuns(state, { type: 'tool', toolCallId: 'call-bg', toolName: 'Bash', toolKey: 'bg', phase: 'start', seq: 3 });
  state = at(state, 'late', 5);
  // The read started after the 4th arrival: `early` lies before its tail, `held` is in it, `bg` runs, `late` came since.
  assert.deepEqual(keys(reduceToolRuns(state, { type: 'history', keys: new Set(['held']), before: 4 })),
    { previous: [], current: ['held', 'bg', 'late'] });
});

test('a sub-agent still running after its turn stays, to report its end', () => {
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  state = call(state, 'agent', 'start');
  state = reduceToolRuns(state, { type: 'tool', toolCallId: 'call-agent', toolName: 'Bash', toolKey: 'agent', phase: 'agent',
    agent: { status: 'running', toolCount: 0, tools: [] } });
  state = call(state, 'agent', 'end');
  state = reduceToolRuns(state, { type: 'turn-end' });
  assert.deepEqual(keys(read(state, [])), { previous: [], current: ['agent'] });
});

test('a background sub-agent reporting after its turn stays that turn\'s call; one this page never saw start has no place', () => {
  const agent = (key: string, status: 'running' | 'completed') => ({ type: 'tool' as const, toolCallId: `call-${key}`, toolName: 'Agent',
    toolKey: key, phase: 'agent' as const, agent: { status, toolCount: 0, tools: [], background: true as const } });
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  state = reduceToolRuns(state, { type: 'tool', toolCallId: 'call-lane', toolName: 'Agent', toolKey: 'lane', phase: 'start' });
  state = reduceToolRuns(state, agent('lane', 'running'));
  state = reduceToolRuns(reduceToolRuns(state, { type: 'turn-end' }), { type: 'turn-start' });
  state = reduceToolRuns(state, agent('lane', 'completed'));
  assert.deepEqual(keys(state), { previous: ['lane'], current: [] });
  assert.equal(state.previous[0].agent?.status, 'completed');
  // Its call before anything this page saw: known by its report alone.
  state = reduceToolRuns(state, agent('older', 'completed'));
  assert.deepEqual(keys(state), { previous: ['lane'], current: ['older'] });
  assert.equal(state.current.get('older')?.unanchored, true);
});

test('a call left unknown by a lost connection runs again once the host replays its start; one that ended stays ended', () => {
  let state = reduceToolRuns(emptyToolRuns, { type: 'turn-start' });
  const start = { type: 'tool' as const, toolCallId: 'call-a', toolName: 'Bash', toolKey: 'a', phase: 'start' as const, args: { command: 'npm test' }, startedAt: 1_000 };
  state = reduceToolRuns(state, start);
  state = call(call(state, 'b', 'start'), 'b', 'end');
  state = reduceToolRuns(reduceToolRuns(state, { type: 'stream-gap' }), { type: 'stream-running' });
  assert.equal(state.current.get('a')?.status, 'unknown');
  state = reduceToolRuns(state, start);
  assert.deepEqual([state.current.get('a')?.status, state.current.get('a')?.startedAt], ['running', 1_000]);
  assert.equal(call(state, 'b', 'start').current.get('b')?.status, 'success');
  assert.equal(call(state, 'a', 'end').current.get('a')?.status, 'success');
});
