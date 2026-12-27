// carries: packages/ui/src/session/session-history.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { History, HistoryNotice, HistoryTool, Message } from '@polyforge/contract';
import { HeardRows, historyBefore, joinEarlier, keepLoadedHistory, keepWake, recentHistory } from '@polyforge/ui/session/model';

const message = (entryId: string | undefined, text = entryId ?? 'live'): Message =>
  ({ role: 'user', text, ...(entryId === undefined ? {} : { entryId }) });
const tool = (entryId: string): HistoryTool => ({ entryId, key: `call-${entryId}`, name: 'bash', status: 'success' });
const notice = (entryId: string): HistoryNotice => ({ entryId, source: 'background_task', text: `notice ${entryId}` });

/** Rows `ids` in order: a message on each, a call on the ones in `tools`, a notice on the ones in `notices`. */
function history(ids: string[], rest: Partial<History> & { toolIds?: string[]; noticeIds?: string[] } = {}): History {
  const { toolIds = [], noticeIds, ...fields } = rest;
  return {
    entryIds: ids,
    messages: ids.map(id => message(id)),
    tools: toolIds.map(tool),
    ...(noticeIds ? { notices: noticeIds.map(notice) } : {}),
    hasMore: false,
    ...fields,
  };
}
const ids = (rows: { entryId?: string }[] | undefined) => rows?.map(row => row.entryId);

test('a tail that holds the whole session, or meets no shown row under another cursor, replaces the shown pages as the same object', { timeout: 10_000 }, () => {
  const shown = history(['a', 'b', 'c', 'd'], { hasMore: true, before: 'a', toolIds: ['b'], noticeIds: ['c'] });
  const whole = history(['a', 'b', 'c', 'd', 'e']);
  assert.equal(keepLoadedHistory(shown, whole), whole);
  // A session rewritten under the page (a compaction, an edit): its tail starts at no shown row.
  const moved = history(['x', 'y'], { hasMore: true, before: 'x' });
  assert.equal(keepLoadedHistory(shown, moved), moved);
  // An empty tail with a cursor of its own starts nowhere.
  const blank = history([], { hasMore: true, before: 'z' });
  assert.equal(keepLoadedHistory(shown, blank), blank);
});

test('an overlapping tail keeps the shown rows before its first row, its own rows after them, and the shown cursor', { timeout: 10_000 }, () => {
  const live = message(undefined);
  const shown = history(['a', 'b', 'c', 'd'], { hasMore: true, before: 'a', toolIds: ['a', 'c'], noticeIds: ['b', 'd'] });
  shown.messages.splice(2, 0, live);
  const tail = history(['c', 'd', 'e'], { hasMore: true, before: 'c', toolIds: ['e'], noticeIds: ['d'] });
  const kept = keepLoadedHistory(shown, tail);
  assert.deepEqual(kept.entryIds, ['a', 'b', 'c', 'd', 'e']);
  // A shown row without a history id (a live message) is not kept: the tail is the truth from its first row on.
  assert.deepEqual(ids(kept.messages), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(ids(kept.tools), ['a', 'e']);
  assert.deepEqual(ids(kept.notices), ['b', 'd']);
  assert.equal(kept.before, 'a');
  assert.equal(kept.hasMore, true);
  // The rows keep their objects, so they do not render again (history-reuse.ts).
  assert.equal(kept.messages[0], shown.messages[0]);
  assert.equal(kept.tools[0], shown.tools[0]);
  assert.equal(kept.notices?.[0], shown.notices?.[0]);
  assert.equal(kept.messages[2], tail.messages[0]);
  assert.equal(kept.tools[1], tail.tools[0]);
  assert.equal(kept.notices?.[1], tail.notices?.[0]);
  // The shown rows stay as they were.
  assert.deepEqual(shown.entryIds, ['a', 'b', 'c', 'd']);
});

test('a tail under the shown cursor that starts at no shown row, or at the first one, keeps only its own rows', { timeout: 10_000 }, () => {
  const shown = history(['a', 'b', 'c'], { hasMore: true, before: 'a', toolIds: ['b'], noticeIds: ['c'] });
  for (const tail of [history(['x', 'y'], { hasMore: true, before: 'a', toolIds: ['y'] }), history(['a', 'q'], { hasMore: true, before: 'a' })]) {
    const kept = keepLoadedHistory(shown, tail);
    assert.notEqual(kept, tail);
    assert.deepEqual(kept.entryIds, tail.entryIds);
    assert.deepEqual(ids(kept.messages), tail.entryIds);
    assert.deepEqual(kept.tools, tail.tools);
    assert.deepEqual(kept.notices, []);
    assert.equal(kept.before, 'a');
    assert.equal(kept.hasMore, true);
  }
});

test('an earlier page joins the shown rows once, also after the latest ones were read again, longer or shorter', { timeout: 10_000 }, () => {
  const page = history(['a', 'b', 'c'], { hasMore: true, before: 'a' });
  const joined = joinEarlier(page, history(['d', 'e'], { hasMore: true, before: 'd' }), 'd')!;
  assert.deepEqual(joined.entryIds, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(joined.before, 'a');
  assert.equal(joined.hasMore, true);
  const longer = joinEarlier(page, history(['c', 'd', 'e'], { hasMore: true, before: 'c' }), 'd')!;
  assert.deepEqual(longer.entryIds, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(longer.messages.length, 5);
  assert.equal(joinEarlier(page, history(['x', 'y'], { hasMore: true, before: 'x' }), 'd'), undefined);
});

test('notices missing on either side read as none once a tail is merged', { timeout: 10_000 }, () => {
  const shown = history(['a', 'b', 'c'], { hasMore: true, before: 'a' });
  const plain = keepLoadedHistory(shown, history(['b', 'c'], { hasMore: true, before: 'b' }));
  assert.deepEqual(plain.notices, []);
  const fromTail = keepLoadedHistory(shown, history(['b', 'c'], { hasMore: true, before: 'b', noticeIds: ['c'] }));
  assert.deepEqual(ids(fromTail.notices), ['c']);
  const fromShown = keepLoadedHistory(history(['a', 'b'], { hasMore: true, before: 'a', noticeIds: ['a', 'b'] }),
    history(['b'], { hasMore: true, before: 'b' }));
  assert.deepEqual(ids(fromShown.notices), ['a']);
});

test('a wake longer than the tail keeps its notice and the answer before it, then what came live, then the tail', { timeout: 10_000 }, () => {
  const reply = (entryId: string): Message => ({ role: 'assistant', text: entryId, entryId });
  const shown: History = { entryIds: ['u', 'a', 'n1', 't1', 'b', 'n2'], messages: [message('u'), reply('a'), reply('b')], tools: [tool('t1')],
    notices: [notice('n1'), notice('n2')], hasMore: true, before: 'u' };
  const live = (id: string) => ({ tool: { key: `call-${id}`, name: 'bash', status: 'success' as const } });
  const heard = [live('x1'), { message: { ...reply('m1'), entryId: 'm1' } }, live('x2'), live('x3')];
  const tail = history([], { hasMore: true, before: 'x2' });
  Object.assign(tail, { entryIds: ['x2', 'x3'], tools: [tool('x2'), tool('x3')] });
  // From the round whose answer the last wake came after; earlier rows are one page back, under a cursor of their own.
  const kept = keepWake(shown, heard, tail, false);
  assert.deepEqual(kept.entryIds, ['n1', 't1', 'b', 'n2', 'heard-call-x1', 'm1', 'x2', 'x3']);
  assert.deepEqual([kept.before, kept.hasMore], ['n1', true]);
  assert.deepEqual(kept.tools.map(item => item.key), ['call-t1', 'call-x1', 'call-x2', 'call-x3']);
  assert.deepEqual([ids(kept.messages), ids(kept.notices)], [['b', 'm1'], ['n1', 'n2']]);
  // With earlier pages read, all of them; the first wake keeps the turn from its user message.
  assert.deepEqual(keepWake(shown, heard, tail, true).entryIds.slice(0, 3), ['u', 'a', 'n1']);
  // The wake the shown rows begin inside is theirs only while they are kept from their first row.
  const inside = { ...shown, wake: notice('n0') };
  assert.deepEqual([keepWake(inside, heard, tail, true).wake, keepWake(inside, heard, tail, false).wake], [notice('n0'), undefined]);
  const first = { ...shown, entryIds: ['u', 'a', 'n1'], messages: [message('u'), reply('a')], tools: [], notices: [notice('n1')] };
  assert.equal(keepWake(first, heard, tail, false).entryIds[0], 'u');
  // Read again, what was kept meets the next tail.
  assert.deepEqual(keepWake(kept, [], history(['x3'], { hasMore: true, before: 'x3' }), false).entryIds, [...kept.entryIds]);
  // Nothing in common (a session rewritten, rows missed), the whole session, or no wake: the tail as it is.
  const moved = history(['y', 'z'], { hasMore: true, before: 'y' }), whole = history(['u', 'a']);
  assert.equal(keepWake(shown, heard, moved, false), moved);
  assert.equal(keepWake(shown, heard, whole, false), whole);
  assert.equal(keepWake({ ...shown, notices: [] }, heard, tail, false), tail);
  assert.equal(keepWake({ ...shown, notices: shown.notices!.map(row => ({ ...row, source: 'error' })) }, heard, tail, false), tail);
  assert.equal(keepWake({ ...shown, entryIds: [...shown.entryIds, 'v'], messages: [...shown.messages, message('v')] }, heard, tail, false), tail);
});

test('after a gap no live row joins what the page shows until a read that started after it succeeds', { timeout: 10_000 }, () => {
  const shown = history(['u', 'n'], { hasMore: true, before: 'u', noticeIds: ['n'] });
  shown.messages.pop();
  const heard = new HeardRows();
  const merge = (tail: History) => keepWake(shown, heard.following.map(row => typeof row === 'string'
    ? { tool: { key: row, name: 'bash', status: 'success' as const } } : { message: row }), tail, false);
  const tail = (from: number, to: number): History => {
    const rows = Array.from({ length: to - from + 1 }, (_, n) => `t${from + n}`);
    return { entryIds: rows, messages: [], tools: rows.map(tool), hasMore: true, before: `t${from}` };
  };
  // Steps 1–100 went by unheard; 101 comes before the history is read.
  const late = heard.read();
  heard.lose();
  heard.add('call-t101');
  late(shown);
  const loaded = tail(52, 101), read = heard.read();
  assert.equal(merge(loaded), loaded);
  read(loaded);
  // From that read on the rows follow it again.
  heard.add('call-t102');
  assert.deepEqual(heard.following, ['call-t102']);
});

test('「从此处编辑」 shows the rows before the edited one, under the same cursor', { timeout: 10_000 }, () => {
  const shown = history(['a', 'b', 'c', 'd'], { hasMore: true, before: 'a', toolIds: ['a', 'b', 'c'], noticeIds: ['b', 'd'] });
  shown.messages.push(message(undefined));
  const cut = historyBefore(shown, 'c');
  assert.deepEqual(cut.entryIds, ['a', 'b']);
  assert.deepEqual(ids(cut.messages), ['a', 'b']);
  assert.deepEqual(ids(cut.tools), ['a', 'b']);
  assert.deepEqual(ids(cut.notices), ['b']);
  assert.equal(cut.before, 'a');
  assert.equal(cut.hasMore, true);
  assert.equal(cut.messages[0], shown.messages[0]);
  // From the first row nothing stays; notices the read did not carry stay absent.
  const first = historyBefore(history(['a', 'b'], { toolIds: ['a'] }), 'a');
  assert.deepEqual(first.entryIds, []);
  assert.deepEqual(first.messages, []);
  assert.deepEqual(first.tools, []);
  assert.equal(first.notices, undefined);
  assert.equal('notices' in first, true);
});

test('「从此处编辑」 on a row the history does not hold leaves it the same object', { timeout: 10_000 }, () => {
  const shown = history(['a', 'b'], { noticeIds: ['a'] });
  assert.equal(historyBefore(shown, 'z'), shown);
});

test('the turns follow the newest read, and an edit cuts them', { timeout: 10_000 }, () => {
  const turns = (...rows: string[]) => rows.map(entryId => ({ entryId, text: `turn ${entryId}` }));
  const shown = history(['c', 'd'], { hasMore: true, before: 'c', turns: turns('a', 'b', 'c', 'd') });
  // The latest rows read again: their turns are the session's.
  const tail = history(['d', 'e'], { hasMore: true, before: 'd', turns: turns('a', 'b', 'c', 'd', 'e') });
  const kept = keepLoadedHistory(shown, tail);
  assert.deepEqual([kept.entryIds, kept.turns], [['c', 'd', 'e'], tail.turns]);
  // An earlier page has none: the shown ones stay. Without any, the key is not there.
  assert.deepEqual(joinEarlier(history(['a', 'b'], { before: 'a' }), shown, 'c')!.turns, shown.turns);
  assert.equal('turns' in joinEarlier(history(['a', 'b']), history(['c'], { before: 'c' }), 'c')!, false);
  // A wake kept across a read.
  const woken = history(['c', 'n'], { hasMore: true, before: 'c', messages: [message('c'), { role: 'assistant', text: 'reply', entryId: 'c2' }],
    noticeIds: ['n'], turns: turns('a', 'c') });
  const wake = keepWake(woken, [], history(['n', 'e'], { hasMore: true, before: 'n', turns: turns('a', 'c', 'e') }), false);
  assert.deepEqual([wake.entryIds, wake.turns], [['c', 'n', 'e'], turns('a', 'c', 'e')]);
  // An edit shows the session up to the edited message; one the host has not listed yet cuts no turn.
  assert.deepEqual(historyBefore(shown, 'd').turns, turns('a', 'b', 'c'));
  assert.deepEqual(historyBefore({ ...shown, turns: turns('a', 'b', 'c') }, 'd').turns, turns('a', 'b', 'c'));
  assert.equal('turns' in historyBefore(history(['a', 'b']), 'b'), false);
});

test('a return to a session keeps its last turns, or those from the turn being read on', () => {
  // 40 turns of 4 rows: a question, two calls and an answer.
  const rows = Array.from({ length: 160 }, (_, n) => `r${n}`);
  const whole: History = { ...history(rows, { toolIds: rows.filter((_, n) => n % 4 === 1 || n % 4 === 2) }),
    messages: rows.flatMap((id, n) => n % 4 === 0 ? [message(id)] : n % 4 === 3 ? [{ ...message(id), role: 'assistant' as const }] : []) };
  const latest = recentHistory(whole);
  // The last 100 rows, from a question on; the rows before them are the next page.
  assert.deepEqual([latest.entryIds[0], latest.entryIds.at(-1), latest.before, latest.hasMore], ['r60', 'r159', 'r60', true]);
  assert.equal(latest.messages[0]!.entryId, 'r60');
  assert.equal(latest.tools[0]!.entryId, 'r61');
  assert.equal(recentHistory({ ...whole, wake: notice('n') }).wake, undefined);
  // Read further up, an answer included: from its question on. Near the end, as at the end.
  assert.equal(recentHistory(whole, 'r43').entryIds[0], 'r40');
  // A question: what ends the turn before may stand over it.
  assert.equal(recentHistory(whole, 'r40').entryIds[0], 'r36');
  assert.equal(recentHistory(whole, 'r150').entryIds[0], 'r60');
  // Nothing to leave out: the same object, its own cursor kept.
  assert.equal(recentHistory(whole, 'r0'), whole);
  const short = history(['a', 'b', 'c'], { hasMore: true, before: 'a' });
  assert.equal(recentHistory(short), short);
});
