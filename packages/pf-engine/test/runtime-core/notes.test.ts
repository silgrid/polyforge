// The wrapped seal gives the run notes left open their default mark before the session ends, and leaves a note a
// step marked alone; a failed mark never holds the close; a blocked or failed close marks nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { api } from '@polyforge/pf-core/contract';
import { FinishBlocked, FinishWrapped, markOpenNotes, start, stop } from '@polyforge/pf-engine/runtime/core';
import { FakeHub, newTestRuntime } from './helpers.ts';

function note(id: string, kind: string, state = 'open'): api.RunNote {
  return {
    id, work_item_id: 'wi', slug: 'p#1', kind, title: id, body: '', evidence: '', step: 'build', round: 1, spawn: 1, machine_id: 'm',
    noted_at: 't', created_at: 't', state,
  };
}

test('a wrapped close marks the open notes by kind, in wrapping before done', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const wi = 'wi_notes_wrap';
  try {
    hub.notes.set(wi, [note('a', 'decision'), note('b', 'notice'), note('c', 'risk'), note('d', 'question', 'handled'), note('e', 'out_of_scope')]);
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishWrapped);
    const tail = hub.log.filter((l) => l.startsWith('mark ') || l.startsWith('end '));
    assert.deepEqual(tail, [`end ${wi} wrapping`, `mark ${wi} a handled`, `mark ${wi} b follow_up`, `mark ${wi} c follow_up`, `mark ${wi} e follow_up`, `end ${wi} done`]);
    assert.deepEqual(hub.notes.get(wi)!.map((n) => n.state), ['handled', 'follow_up', 'follow_up', 'handled', 'follow_up']);
  } finally {
    await rig.cleanup();
  }
});

test('a blocked close marks nothing', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const wi = 'wi_notes_block';
  try {
    hub.notes.set(wi, [note('a', 'decision')]);
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishBlocked);
    assert.equal(hub.log.filter((l) => l.startsWith('mark ')).length, 0);
    assert.equal(hub.notes.get(wi)![0]!.state, 'open');
  } finally {
    await rig.cleanup();
  }
});

test('markOpenNotes: a failing hub only logs; a repeat marks nothing twice', { timeout: 20_000 }, async () => {
  const failing = { workItemNotes: async (): Promise<api.RunNotesList> => { throw new Error('aihub down'); }, markNote: async (): Promise<api.RunNote> => { throw new Error('unreached'); } };
  assert.equal(await markOpenNotes(failing, 'wi'), 0);
  const hub = new FakeHub();
  hub.notes.set('wi', [note('a', 'decision'), note('b', 'notice')]);
  assert.equal(await markOpenNotes(hub, 'wi'), 2);
  assert.equal(await markOpenNotes(hub, 'wi'), 0);
});
