// deps.test.ts — the watch face's wiring (polyforge#286 dev.29 E3): registerWatch attaches exactly the four Cell rows
// of conformance/tables/uds-routes.json that Go serves with d.watchSnapshotRoute, d.paramsViewRoute,
// d.artifactRoute and d.transcriptRoute; and the merged producers satisfy the ports E6 binds (checked by tsc).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import type { Observe } from '@polyforge/pf-engine/observe';
import { Router, STATION_ROUTES, type Cell } from '../../src/routes/index.ts';
import type { LeaseSnapCache } from '../../src/resources/index.ts';
import { WATCH_ROUTES, registerWatch, type LeaseSnaps, type WatchFace, type WatchObserve } from '../../src/watch/index.ts';
import { T, fakeCell, station, stepIdentity, taskIdentity, user } from './fixtures.ts';

// D3d's Observe is the Cell's WatchObserve, pf-core's AihubClient its WatchFace, E4's LeaseSnapCache its LeaseSnaps
// (E6 binds them as they are).
const observeIsWatchObserve = (o: Observe): WatchObserve => o;
const clientIsWatchFace = (c: AihubClient): WatchFace => c;
const cacheIsLeaseSnaps = (c: LeaseSnapCache): LeaseSnaps => c;
void observeIsWatchObserve, clientIsWatchFace, cacheIsLeaseSnaps;

const GO_HANDLERS: Record<string, string> = {
  '/jobs/{wi}/watch': 'd.watchSnapshotRoute',
  '/jobs/{wi}/params': 'd.paramsViewRoute',
  '/jobs/{wi}/artifact': 'd.artifactRoute',
  '/jobs/{wi}/transcript': 'd.transcriptRoute',
};

test('registerWatch attaches the four Cell GET rows Go serves with the watch handlers, and nothing else', T, () => {
  const cell: Cell = { profile: 'default' };
  const router = new Router({ cells: { resolve: () => cell } });
  const before = new Set(router.unregistered());
  registerWatch(router, { cell: () => fakeCell() });
  const attached = [...before].filter((r) => !router.unregistered().includes(r));
  assert.deepEqual(
    attached.map((r) => `${r.scope} ${r.method} ${r.path} ${r.handler}`).sort(),
    WATCH_ROUTES.map((r) => `cell ${r.method} ${r.path} ${GO_HANDLERS[r.path]}`).sort(),
  );
  for (const r of WATCH_ROUTES) assert.ok(STATION_ROUTES.some((s) => s.scope === 'cell' && s.method === r.method && s.path === r.path));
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
