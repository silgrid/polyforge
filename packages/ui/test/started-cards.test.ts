// carries: packages/ui/src/session/started-session.ts, packages/ui/src/session/model/session-groups.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letterText } from '@polyforge/contract';
import type { Message, Session } from '@polyforge/contract';
import type { SessionActivity } from '../src/session/session-activity.ts';
import { placeStarted, startedCards, startedStates, startedTitles } from '../src/session/started-session.ts';

const row = (id: string, fields: Partial<Session> = {}): Session => ({
  id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, createdAt: 0, lastMessageAt: 0, ...fields });
const child = (id: string, createdAt: number, fields: Partial<Session> = {}) => row(id, { startedBy: 'own', createdAt, lastMessageAt: createdAt, ...fields });
const result = (from: string, timestamp: number | undefined, words = '看完了，没有问题。'): Message =>
  ({ role: 'user', timestamp, text: letterText({ id: `result:${from}-${timestamp}`, from: `session:${from}`, source: 'agent', sender: { own: true } }, words) });
const cards = (sessions: Session[], messages: Message[] = [], activity: Record<string, SessionActivity> = {}) =>
  startedCards('own', sessions, startedTitles('own', sessions), messages, id => activity[id]);

type Row = { key: string; timestamp?: number };
const said = (key: string, timestamp?: number): Row => ({ key, timestamp }), call = (key: string): Row => ({ key });
const placed = (rows: Row[], sessions: Session[], hasMore = false) =>
  placeStarted<Row>(rows, cards(sessions), hasMore, ({ row }) => ({ key: `[${row.id}]` })).map(({ key }) => key).join(' ');

test('a card stands at the end of the stretch of commands it was started in, two of one command one after the other', () => {
  const own = row('own'), rows = [said('ask', 10), said('one', 20), call('start'), call('test'), said('two', 50), call('look'), said('three', 80)];
  assert.equal(placed(rows, [child('b', 31), child('a', 30), own]), 'ask one start test [a] [b] two look three');
  assert.equal(placed(rows, [child('a', 30), child('b', 60), child('c', 90), own]), 'ask one start test [a] two look [b] three [c]');
});

test('a card is in its place whether a message is dated when it begins or when it ends, or not at all', () => {
  const sessions = [child('a', 30), row('own')];
  assert.equal(placed([said('ask', 10), call('start'), said('ended', 40), call('look'), said('next', 60)], sessions), 'ask start [a] ended look next');
  assert.equal(placed([said('ask', 10), said('undated'), call('start'), said('undated'), said('next', 60)], sessions), 'ask undated start undated [a] next');
});

test('a card of a page not loaded yet comes with that page', () => {
  const sessions = [child('a', 30), row('own')], latest = [said('two', 50), said('three', 80)];
  assert.equal(placed(latest, sessions, true), 'two three');
  assert.equal(placed([said('ask', 10), call('start'), ...latest], sessions, true), 'ask start [a] two three');
});

test('a card stays on top when an edit of the first message cut off everything before it', () => {
  assert.equal(placed([said('edited', 90), said('answer', 95)], [child('a', 30), row('own')]), '[a] edited answer');
  assert.equal(placed([], [child('a', 30), row('own')]), '[a]');
  assert.equal(placed([said('edited', 90)], [child('a', 30)]), '[a] edited');
});

test('what was started before the conversation was handed over has no card, but a state', () => {
  const sessions = [child('a', 30), child('b', 70), row('own', { createdAt: 50 }), row('old', { archived: true, handedTo: 'own', createdAt: 5 })];
  assert.equal(placed([said('note', 60), said('answer', 80)], sessions), 'note [b] answer');
  assert.deepEqual(cards(sessions).map(({ row, at, state }) => [row.id, at, state]), [['a', undefined, 'ended'], ['b', 70, 'ended']]);
});

test('what was started before the harness was changed keeps its card, above the line of the change', () => {
  const sessions = [child('a', 30), child('b', 70), row('own', { createdAt: 50 }), row('old', { archived: true, handedTo: 'own', continued: true, createdAt: 5 })];
  const line = said('line', 50);
  assert.equal(placed([said('ask', 10), call('start'), line, said('go on', 52), said('answer', 80)], sessions), 'ask start [a] line go on [b] answer');
  assert.equal(placed([said('ask', 10), call('start'), line, said('edited', 90), said('answer', 95)], sessions), 'ask start [a] line [b] edited answer');
  assert.equal(placed([said('go on', 52), said('answer', 80)], sessions, true), 'go on [b] answer');
});

test('one whose model was changed has one card, at the time of the first and with the harness and state of the last', () => {
  const sessions = [child('third', 60, { harness: 'codex', lastMessageAt: 70 }), child('second', 50, { archived: true, handedTo: 'third' }),
    child('first', 30, { harness: 'claude', archived: true, handedTo: 'second' }), row('own')];
  const [card, ...more] = cards(sessions, [result('third', 75)]);
  assert.deepEqual([card!.row.id, card!.row.harness, card!.at, card!.state, more.length], ['third', 'codex', 30, 'completed', 0]);
  assert.equal(cards(sessions, [result('first', 75)])[0]!.state, 'completed');
});

test('a card says what its session does, else what its last letter said', () => {
  const state = (messages: Message[], fields: Partial<Session> = {}, activity?: SessionActivity) => {
    const [card] = cards([child('a', 30, { lastMessageAt: 40, ...fields }), row('own')], messages, activity && { a: activity });
    return [startedStates[card!.state], card!.conclusion];
  };
  assert.deepEqual(state([], {}, 'awaiting'), ['待确认', undefined]);
  assert.deepEqual(state([], {}, 'running'), ['运行中', undefined]);
  assert.deepEqual(state([], {}, 'background'), ['运行中', undefined]);
  assert.deepEqual(state([result('a', 41)]), ['已完成', '看完了，没有问题。']);
  assert.deepEqual(state([result('a', 41, '出错停下了：API Error 500')]), ['失败', '出错停下了：API Error 500']);
  assert.deepEqual(state([result('a', 41, '被停止了，没做完。')]), ['已停止', '被停止了，没做完。']);
  assert.deepEqual(state([result('a', 20, '出错停下了：断线'), result('a', 41)]), ['已完成', '看完了，没有问题。']);
  assert.deepEqual(state([]), ['已结束', undefined]);
  assert.deepEqual(state([result('a', 41)], { archived: true }), ['已归档', '看完了，没有问题。']);
});

test('a letter counts no more once its session was given more to do, though that ended without one', () => {
  const sent = (lastMessageAt: number, activity?: SessionActivity) => {
    const [card] = cards([child('a', 30, { lastMessageAt }), row('own')], [result('a', 41)], activity && { a: activity });
    return [card!.state, card!.conclusion];
  };
  assert.deepEqual(sent(40), ['completed', '看完了，没有问题。']);
  assert.deepEqual(sent(40, 'running'), ['running', undefined]);
  assert.deepEqual(sent(40, 'awaiting'), ['awaiting', undefined]);
  assert.deepEqual(sent(50, 'running'), ['running', undefined]);
  assert.deepEqual(sent(60), ['ended', undefined]);
});

test('a deleted session has no card, and neither has one another session started', () => {
  assert.deepEqual(cards([child('a', 30, { handedTo: 'gone' }), child('b', 30, { startedBy: 'other' }), row('own')], [result('a', 41)]), []);
});
