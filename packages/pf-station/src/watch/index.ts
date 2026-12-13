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

import { socket } from '@polyforge/contract';
import { bindSocket } from '@polyforge/contract/host';
import type { Hub, Route, SocketRegistrar } from '@polyforge/contract/host';
import type { WatchDeps } from './deps.ts';
import { paramsViewRoute } from './paramsview.ts';
import { RemoteSnapCache, artifactRoute, remoteSnapCap, remoteSnapTTL } from './progresslookup.ts';
import { transcriptRoute } from './transcript.ts';
import { watchSnapshotRoute } from './watchsnap.ts';

export {
  watchFunctions,
  type WatchDeps,
  type WatchHubContext,
  type WatchCtx,
  type WatchFns,
  type WatchObserve,
  type WatchFace,
  type LeaseSnaps,
} from './deps.ts';
export { type ExecFace, capsuleWorkflow, execFaces } from './watchsnap.ts';
export { queryLoop } from './query.ts';

/** registerWatch's dependencies plus the face's one relayed-snapshot cache per Cell. */
interface WatchRouteDeps extends WatchDeps {
  snapsOf(c: Hub): RemoteSnapCache;
}

/** The watch face's four Cell rows (Go daemon.go routes() registrations). */
export const WATCH_ROUTES: readonly Route<WatchRouteDeps>[] = Object.freeze([
  bindSocket<WatchRouteDeps>(socket.getJobsWatch, 'cell', (deps) => watchSnapshotRoute(deps, deps.snapsOf)),
  bindSocket<WatchRouteDeps>(socket.getJobsParams, 'cell', paramsViewRoute),
  bindSocket<WatchRouteDeps>(socket.getJobsArtifact, 'cell', artifactRoute),
  bindSocket<WatchRouteDeps>(socket.getJobsTranscript, 'cell', transcriptRoute),
]);

/** Attaches the four watch rows (WATCH_ROUTES). */
export function registerWatch(router: SocketRegistrar, deps: WatchDeps): void {
  // Go d.remoteSnaps: one relayed-snapshot cache per Cell (per Daemon)
  const caches = new WeakMap<Hub, RemoteSnapCache>();
  const now = deps.now ?? (() => new Date());
  const snapsOf = (c: Hub): RemoteSnapCache => {
    let s = caches.get(c);
    if (s === undefined) caches.set(c, (s = new RemoteSnapCache(remoteSnapTTL, remoteSnapCap, now)));
    return s;
  };
  const withCache: WatchRouteDeps = { ...deps, snapsOf };
  for (const r of WATCH_ROUTES) router.registerRoute(r.method, r.path, r.scope, r.handler(withCache));
}
