// A submit against an unbinding reload (polyforge#286 dev.31 B10, the G-2 window D25 left open): the claim route checks
// the execution plane, awaits the hub, then enqueues; the reload that removes the Cell's last workspace closes the
// plane and then checks the Cell's held work. The two run interleaved here — the real claim route over the job bench,
// the real reload over a Cell core whose plane, admission reservation and queue length the bench's Cell reads (as the
// engine's CellEngine does) — and either order must leave no submit queued on a closed plane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { PfError } from '@polyforge/pf-core/errors';
import { beginAdmit, executionDisabled, reloadConfig } from '../../src/cells/index.ts';
import type { QueueEntry } from '../../src/jobs/index.ts';
import { fileCell } from '../cells/helpers-a.ts';
import { T, bench, benchCell, json } from './fakes.ts';

/** A gate the test opens: `wait` resolves once `open` ran. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Polls until `ready` holds (at most 2 s). */
async function until(ready: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!ready()) {
    if (Date.now() > end) throw new Error('timed out waiting for the interleaving point');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The job bench's Cell over a real Cell core: the plane, the reservation and the queue length are the core's. */
function scene(t: TestContext) {
  const c = fileCell(t);
  const cell = benchCell({
    execDisabledRefusal: () => {
      const why = executionDisabled(c.core);
      return why === '' ? null : new PfError('DAEMON-409', `execution is disabled on this Cell: ${why} — nothing was started; queries, cancel and running work go on`);
    },
    beginAdmit: () => beginAdmit(c.core),
  });
  cell.hub.put({ id: 'wi_1', slug: 'proj#1', project: 'proj', status: 'queued' });
  // the core counts the queue's entries, as the engine's port reads its JobQueue
  c.core.ports.queue.lenQueued = () => cell.queue.pending.length;
  const unbind = () => {
    writeFileSync(c.path, '');
    return reloadConfig(c.core);
  };
  return { c, cell, b: bench(cell), unbind };
}

test('an unbind that lands while a submit awaits the hub closes the plane first: the submit is refused, nothing queued (B10)', T, async (t) => {
  const { c, cell, b, unbind } = scene(t);
  const hub = gate();
  const get = cell.hub.getWorkItem.bind(cell.hub);
  let asked = false;
  cell.hub.getWorkItem = async (id: string) => {
    asked = true;
    await hub.wait;
    return get(id);
  };
  const submit = b.call('POST', '/jobs/wi_1/claim', { priority: 'normal' });
  await until(() => asked);
  // the submit passed its first plane check and waits for the hub; the unbind finds no held work and applies
  await unbind();
  assert.match(executionDisabled(c.core), /no workspace configured/);
  hub.open();
  const answer = await submit;
  assert.equal(answer.status, 409, JSON.stringify(json(answer)));
  assert.match(json(answer).detail, /^execution is disabled on this Cell: no workspace configured/);
  assert.deepEqual(cell.queue.enqueued, [], 'a submit was queued on a closed plane');
  assert.equal(cell.queue.waits.size, 0, 'the refused submit left its waiter armed');
  assert.equal(c.core.admitting, 0);
});

test('an unbind that lands while a submit\'s enqueue is being written is refused as held work; the plane reopens (B10)', T, async (t) => {
  const { c, cell, b, unbind } = scene(t);
  const write = gate();
  let writing = false;
  // the real queue appends an entry only once its file write is done (JobQueue.enqueueIf): the entry is not counted meanwhile
  cell.queue.enqueue = async (e: QueueEntry) => {
    writing = true;
    await write.wait;
    cell.queue.enqueued.push(e);
    cell.queue.pending.push(e);
  };
  const submit = b.call('POST', '/jobs/wi_1/claim', { priority: 'normal' });
  await until(() => writing);
  await assert.rejects(unbind(), (err: Error) => {
    assert.match(String(err), /DAEMON-409/);
    assert.match(err.message, /holds work/);
    return true;
  });
  assert.equal(executionDisabled(c.core), '', 'the refused unbind left the plane closed');
  assert.equal(c.core.ports.live.getMapping().isEmpty(), false, 'the refused unbind removed the mapping');
  write.open();
  const answer = await submit;
  assert.equal(answer.status, 200, JSON.stringify(json(answer)));
  assert.equal(json(answer).state, 'queued');
  assert.equal(cell.queue.enqueued.length, 1);
  assert.equal(c.core.admitting, 0);
  // once the submit is queued, the unbind is still refused for it
  await assert.rejects(unbind(), /1 queued submit/);
});
