// monitor.ts — Go: internal/polyforge/observe/monitor.go (polyforge#286 dev.29 D3d): the per-WI SUPERVISOR.
// ONE monitor supervises ONE work item; its only execution shape is a select loop whose cases never block. Every
// long operation (a push, a session verify) runs as a separate task and reports back through the loop.

import type { commitPush, Opts } from '../gitops/index.ts';
import type { observe } from '../seams/index.ts';

/**
 * Go: PushFunc — the injectable capsule commit+push operation (production binds gitops.commitPush). The signal
 * bounds the call (PushBound); the result's err set = the attempt failed.
 */
export type PushFunc = typeof commitPush;

/** Go: Handle — the driver face a monitor watches (K0 seam observe.Handle). */
export type Handle = observe.Handle;

/**
 * Go: Config.LocateLive — resolves the live harness transcript of a derivation (capsuleDir + spawn moment + the
 * dispatch's step harness and harness-native session id → absolute .jsonl path; "" = not found). spawnAt absent =
 * Go's zero time.
 */
export type LocateLive = (capsuleDir: string, spawnAt: Date | undefined, harness: string, session: string) => Promise<string>;

/** Go: WIInfo — the per-WI static facts a monitor needs; supplied by the runtime alongside RTStarted. */
export interface WIInfo {
  workItem: string;
  capsuleDir: string;
  git: Opts;
}
