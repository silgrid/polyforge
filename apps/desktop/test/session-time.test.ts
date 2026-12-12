// carries: apps/desktop/src/renderer/session-time.ts
// A phone's quiet times (polyforge#318): of the messages that write a time — a prompt, a turn's answer — each less than
// ten minutes after the last time written goes without; a reply before the answer and a message without a time neither
// write one nor move the last.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quietTimeGap, quietTimes } from '../src/renderer/session-time.ts';

const minute = 60_000;
type Row = { role: string; timestamp?: number; text: string };
const at = (role: string, text: string, minutes?: number): Row => ({ role, text, ...minutes === undefined ? {} : { timestamp: minutes * minute } });
const quiet = (rows: Row[]) => [...quietTimes(rows)].map(row => row.text);

test('ten minutes is the gap', () => {
  assert.equal(quietTimeGap, 10 * minute);
});

test('a time shows ten minutes or more after the last one shown, not after the message before', () => {
  // One a minute for a quarter of an hour: the first, then the one ten minutes on.
  const rows = Array.from({ length: 16 }, (_, n) => at(n % 2 ? 'assistant' : 'user', `m${n}`, n));
  assert.deepEqual(quiet(rows), rows.map(row => row.text).filter(text => !['m0', 'm10'].includes(text)));
  // Exactly ten minutes shows; a minute less does not.
  assert.deepEqual(quiet([at('user', 'a', 0), at('assistant', 'b', 9), at('user', 'c', 10)]), ['b']);
});

test('only a prompt and a turn\'s answer write a time: a reply before the answer, a tool, a message without a time do not count', () => {
  const rows = [at('user', '问', 0), at('assistant', '先查一下', 1), at('toolResult', '输出', 12), at('assistant', '答', 12),
    at('user', '再问', 13), at('assistant', '没有时间'), at('user', '第三问', 22)];
  // 先查一下 (not the turn's answer) neither shows nor counts: 答 at 12 shows; 再问 is a minute after it; 没有时间 has none;
  // 第三问 at 22 is ten minutes after 答.
  assert.deepEqual(quiet(rows), ['再问']);
});

test('nothing is quiet in a thread whose times are far apart, or empty', () => {
  assert.deepEqual(quiet([at('user', 'a', 0), at('assistant', 'b', 30), at('user', 'c', 60)]), []);
  assert.deepEqual(quiet([]), []);
});
