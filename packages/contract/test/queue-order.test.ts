// carries: packages/contract/src/contract/queue-order.ts packages/contract/src/card-status.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueOrder, type QueueKeys } from '../src/contract/queue-order.ts';
import { cardStatuses, queueSections } from '../src/index.ts';

/** A row by its age (day 1 the oldest), as `p#<n>`. */
const row = (n: number, day: number, over: Partial<QueueKeys> = {}): QueueKeys =>
  ({ slug: `p#${n}`, status: 'draft', priority: 'normal', createdAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, after: [], ...over });
const order = (...rows: QueueKeys[]) => queueOrder(rows, (keys) => keys).map(({ slug }) => Number(slug.slice(2)));

test('the sections hold every status of the 队列 group once, in their order', () => {
  assert.deepEqual(queueSections.map((section) => section.label), ['排队中', '等你核对', '等你确认', '草稿']);
  assert.deepEqual(queueSections.flatMap((section) => [...section.statuses]).sort(),
    cardStatuses.filter((status) => status.group === 'queue').map((status) => status.value).sort());
});

test('the line comes first, then tickets to check, then tickets to confirm, then drafts, whatever their priority', () => {
  assert.deepEqual(order(row(1, 1, { priority: 'urgent' }), row(2, 2, { status: 'awaiting_analysis', priority: 'high' }), row(3, 3, { status: 'ready' }),
    row(4, 4, { status: 'start_failed' }), row(5, 5, { status: 'queued', priority: 'low' }), row(6, 6, { status: 'running' }),
    row(7, 7, { status: 'awaiting_check', priority: 'low' })), [3, 4, 5, 7, 2, 1]);
});

test('in a section the priority decides, then the age; an unknown priority counts as normal', () => {
  assert.deepEqual(order(row(1, 3), row(2, 2), row(3, 1, { priority: 'low' }), row(4, 9, { priority: 'urgent' }), row(5, 8, { priority: 'high' }),
    row(6, 1, { priority: '' })), [4, 5, 6, 2, 1, 3]);
});

test('a ticket shows after the tickets of its section it waits for, also through others, and the rest keep their place', () => {
  assert.deepEqual(order(row(1, 1, { priority: 'urgent', after: ['p#2'] }), row(2, 9, { priority: 'low', after: ['p#3'] }), row(3, 8, { priority: 'low' }),
    row(4, 5)), [4, 3, 2, 1]);
  // One in another section, or not in the queue at all, holds nothing back.
  assert.deepEqual(order(row(1, 1, { status: 'queued', after: ['p#2', 'p#9'] }), row(2, 2), row(3, 3, { status: 'queued' })), [1, 3, 2]);
});

test('tickets that wait for each other go by age and hold up nobody', () => {
  assert.deepEqual(order(row(1, 3, { priority: 'urgent', after: ['p#2'] }), row(2, 1, { after: ['p#3'] }), row(3, 2, { priority: 'high', after: ['p#1'] })), [2, 3, 1]);
  assert.deepEqual(order(row(1, 1, { after: ['p#1'] }), row(2, 2)), [1, 2]);
  // One behind the circle follows all of it, one the circle waits for precedes it.
  assert.deepEqual(order(row(1, 1, { after: ['p#2'] }), row(2, 4, { after: ['p#3', 'p#5'] }), row(3, 3, { after: ['p#2'] }), row(4, 5), row(5, 6)), [4, 5, 3, 2, 1]);
  // The same age twice in a circle still ends.
  assert.deepEqual(order(row(1, 1, { after: ['p#2'] }), row(2, 1, { after: ['p#1'] })), [1, 2]);
});
