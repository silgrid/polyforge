// watch-gone.test.ts (polyforge#305 B2): `pf watch <wi_id> --once` of a work item this Cell released because the
// AIHub has no such work item (work_item_gone) answers its retained events instead of CORE-404 — the release's event
// lives on in the station's events store, while neither a local job nor the AIHub knows the work item any more. A
// work item with no retained event is still refused.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { protocol } from '@polyforge/pf-core/contract';
import type { WatchObserve } from '../../src/watch/index.ts';
import { T, dec, fakeCell, json, station } from './fixtures.ts';

function observeEvents(byWI: Record<string, protocol.EventEntry[]>): WatchObserve {
  return {
    markClosing: () => {},
    progress: async () => null,
    events: () => ({
      append: async () => {},
      sinceAfter: async (wi: string, after: number) => (byWI[wi] ?? []).filter((e) => (e.seq ?? 0) > after),
      lastSeq: async (wi: string) => Math.max(0, ...(byWI[wi] ?? []).map((e) => e.seq ?? 0)),
    }),
  };
}

const goneEvent: protocol.EventEntry = {
  seq: 7,
  at: '2026-12-06T10:00:00Z',
  kind: 'work_item_gone',
  body: { detail: 'the AIHub has no work item wi_gone (work item wi_gone) for this Cell' },
} as protocol.EventEntry;

test('TestPF305WatchOfAReleasedWorkItemShowsWorkItemGone: retained events answer 200, the release event among them', T, async () => {
  const cell = fakeCell({ obs: observeEvents({ wi_gone: [goneEvent] }) });
  const res = await station(cell).get('/jobs/wi_gone/watch?after=0');
  assert.equal(res.status, 200, `a released work item's events must be shown: ${dec(res.body ?? new Uint8Array())}`);
  const snap = json(res) as protocol.WatchSnapshot;
  assert.equal(snap.work_item, 'wi_gone');
  assert.equal(snap.last_seq, 7);
  assert.deepEqual((snap.events ?? []).map((e) => e.kind), ['work_item_gone']);
});

test('TestPF305WatchWithoutEventsStillRefusesAnUnknownWorkItem', T, async () => {
  const cell = fakeCell({ obs: observeEvents({}) });
  const res = await station(cell).get('/jobs/wi_nowhere/watch?after=0');
  assert.equal(res.status, 404);
  assert.deepEqual(json(res), { code: 'CORE-404', detail: 'work item wi_nowhere is unknown or unreadable at aihub' });
});
