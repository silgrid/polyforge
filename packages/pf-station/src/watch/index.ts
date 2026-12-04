// @polyforge/pf-station/watch — the station's read face of a work item (polyforge#286 dev.29 E3): the watch
// snapshot, the transcript, the params view, the artifact read and the cross-machine query face (the caller's
// relay and the holder's long-poll). Go: internal/polyforge/daemon/{watchsnap,transcript,paramsview,progresslookup,
// query}.go.
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - GET /jobs/{wi}/watch: any caller; a step token is refused DAEMON-403 when the snapshot would be relayed from
//     another machine (a step never routes a remote query), and reads its local snapshot otherwise;
//   - GET /jobs/{wi}/transcript, GET /jobs/{wi}/artifact: a step token is refused DAEMON-403 (Go stepOriginRefusal);
//     a task token and the user face read;
//   - GET /jobs/{wi}/params: any caller (a read, as Go);
//   - queryLoop: no local entry — it dials out on the Cell's signed machine face.
// No route here hands out an AIHub credential: the relay and the hub reads run on the Cell's own client.

import type { Cell, Router } from '../routes/index.ts';
import type { WatchDeps } from './deps.ts';
import { paramsViewRoute } from './paramsview.ts';
import { RemoteSnapCache, artifactRoute, remoteSnapCap, remoteSnapTTL } from './progresslookup.ts';
import { transcriptRoute } from './transcript.ts';
import { watchSnapshotRoute } from './watchsnap.ts';

export {
  watchFunctions,
  type WatchDeps,
  type WatchCell,
  type WatchCtx,
  type WatchFns,
  type WatchObserve,
  type WatchFace,
  type LeaseSnaps,
} from './deps.ts';
export { type ExecFace, execFaces } from './watchsnap.ts';
export { queryLoop } from './query.ts';

/** The watch face's four Cell rows (uds-routes.json; Go daemon.go routes() registrations). */
export const WATCH_ROUTES = Object.freeze([
  { method: 'GET', path: '/jobs/{wi}/watch' },
  { method: 'GET', path: '/jobs/{wi}/params' },
  { method: 'GET', path: '/jobs/{wi}/artifact' },
  { method: 'GET', path: '/jobs/{wi}/transcript' },
] as const);

/** Attaches the four watch rows (WATCH_ROUTES) at the Cell layer. */
export function registerWatch(router: Pick<Router, 'registerRoute'>, deps: WatchDeps): void {
  // Go d.remoteSnaps: one relayed-snapshot cache per Cell (per Daemon)
  const caches = new WeakMap<Cell, RemoteSnapCache>();
  const now = deps.now ?? (() => new Date());
  const snapsOf = (c: Cell): RemoteSnapCache => {
    let s = caches.get(c);
    if (s === undefined) caches.set(c, (s = new RemoteSnapCache(remoteSnapTTL, remoteSnapCap, now)));
    return s;
  };
  router.registerRoute('GET', '/jobs/{wi}/watch', 'cell', watchSnapshotRoute(deps, snapsOf));
  router.registerRoute('GET', '/jobs/{wi}/params', 'cell', paramsViewRoute(deps));
  router.registerRoute('GET', '/jobs/{wi}/artifact', 'cell', artifactRoute(deps));
  router.registerRoute('GET', '/jobs/{wi}/transcript', 'cell', transcriptRoute(deps));
}
