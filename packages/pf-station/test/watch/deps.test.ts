// deps.test.ts — the watch face's wiring (polyforge#286 dev.29 E3): registerWatch attaches exactly the four Cell rows
// Go served with d.watchSnapshotRoute, d.paramsViewRoute, d.artifactRoute and d.transcriptRoute; and the merged
// producers satisfy the ports E6 binds (checked by tsc).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/hub';
import type { Observe } from '../../../session/src/observe/index.ts';
import { Router } from '@polyforge/identity';
import { type Hub } from '@polyforge/contract/host';
import type { LeaseSnapCache } from '../../../execution/src/resources/index.ts';
import { WATCH_ROUTES, registerWatch, type LeaseSnaps, type WatchFace, type WatchObserve } from '../../src/watch/index.ts';
import { T, fakeCell, station, stepIdentity, taskIdentity, user } from './fixtures.ts';

// D3d's Observe is the Cell's WatchObserve, pf-core's AihubClient its WatchFace, E4's LeaseSnapCache its LeaseSnaps
// (E6 binds them as they are).
const observeIsWatchObserve = (o: Observe): WatchObserve => o;
const clientIsWatchFace = (c: AihubClient): WatchFace => c;
const cacheIsLeaseSnaps = (c: LeaseSnapCache): LeaseSnaps => c;
void observeIsWatchObserve, clientIsWatchFace, cacheIsLeaseSnaps;

test('registerWatch attaches the four Cell GET rows of the watch handlers, and nothing else', T, () => {
  const cell: Hub = { profile: 'default' };
  const router = new Router({ hubs: { resolve: () => cell } });
  registerWatch(router, { cell: () => fakeCell() });
  const want = ['cell GET /jobs/{wi}/watch', 'cell GET /jobs/{wi}/params', 'cell GET /jobs/{wi}/artifact', 'cell GET /jobs/{wi}/transcript'];
  assert.deepEqual(router.routes().map((r) => `${r.scope} ${r.method} ${r.path}`), want);
  assert.deepEqual(WATCH_ROUTES.map((r) => `${r.scope} ${r.method} ${r.path}`), want);
  assert.throws(() => registerWatch(router, { cell: () => fakeCell() }), /already has a handler/);
});

test('reach: params answers every caller; transcript and artifact refuse a step token before any read, a task token reads', T, async () => {
  const st = station(fakeCell());
  // an unknown work item: every caller who passes the reach gate meets the same CORE-404
  for (const who of [user, taskIdentity('task_1'), stepIdentity('wi_z')]) {
    const res = await st.get('/jobs/wi_z/params', who);
    assert.equal(res.status, 404, who.kind);
  }
  for (const row of ['transcript', 'artifact']) {
    const refused = await st.get(`/jobs/wi_z/${row}`, stepIdentity('wi_z', 'build', 4));
    assert.equal(refused.status, 403);
    assert.equal(
      JSON.parse(Buffer.from(refused.body!).toString()).detail,
      `GET /jobs/wi_z/${row} refused: the caller (step build, spawn 4) belongs to the step process tree of work item wi_z — a step agent must never drive the daemon; only a human session may`,
    );
    assert.equal((await st.get(`/jobs/wi_z/${row}`, taskIdentity('task_1'))).status, 404);
  }
});
