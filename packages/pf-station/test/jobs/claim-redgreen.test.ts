// The lane's red-green slice (polyforge#286 dev.29 E2): a repeated claim is refused — a work item active on this
// Cell, or one whose submit already waits on the queue, answers DAEMON-409 with Go's words and enqueues nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { T, bench, benchCell, jobInfo, json } from './fakes.ts';

test('a repeated claim is refused: active job → 409, queued submit → 409, nothing enqueued twice', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_1', slug: 'proj#1', project: 'proj', status: 'queued' });
  const b = bench(cell);
  // the first submit: accepted, left on the queue (no free slot)
  const first = await b.call('POST', '/jobs/wi_1/claim', { priority: 'normal' });
  assert.equal(first.status, 200);
  assert.deepEqual(json(first), { accepted: true, work_item_id: 'wi_1', state: 'queued', queued_reason: 'waiting for a free execution slot' });
  // the repeat while it waits: refused, the queue keeps one entry
  const again = await b.call('POST', '/jobs/wi_1/claim', {});
  assert.equal(again.status, 409);
  assert.deepEqual(json(again), { code: 'DAEMON-409', detail: 'work item is already queued on this daemon' });
  assert.equal(cell.queue.enqueued.length, 1);
  // once it runs here: the repeat is refused as active
  cell.queue.pending = [];
  cell.rt.jobs.set('wi_1', jobInfo({ workItem: 'wi_1', state: 'running' }));
  const active = await b.call('POST', '/jobs/proj%231/claim', {});
  assert.equal(active.status, 409);
  assert.deepEqual(json(active), { code: 'DAEMON-409', detail: 'work item is already active on this daemon' });
  assert.equal(cell.queue.enqueued.length, 1);
});
