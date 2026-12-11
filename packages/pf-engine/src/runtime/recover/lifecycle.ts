// lifecycle.ts — the binding of this module to runtime/core's Lifecycle seam (polyforge#286 dev.29 D1e). Not a Go
// file: in Go, recover.go/restart.go are `*Runtime` methods of the same package runtime.go calls directly; the TS
// split makes them a Lifecycle that newRuntime binds once per Runtime (runtime/core lifecycle.ts, F18).

import type { Lifecycle, LifecycleFactory, Runtime } from '../core/index.ts';
import {
  killAgentTree, parkClose, recoverCore, saveTaskWIP, saveTaskWIPOf, startEngine, syncLiveTranscriptOf,
} from './recover.ts';
import {
  fence, parkRefused, reconcile, repeatPause, restart, resumePaused, revalidatePaused, reverifyHeld,
} from './restart.ts';

/**
 * The recovery lane's LifecycleFactory (E6: `newRuntime(cfg, hub, spawner, toOB, fromOB, { lifecycle:
 * recoverLifecycle, tokens })`): recover.go's and restart.go's behaviour, and the transcript sync, bound to r.
 */
export const recoverLifecycle: LifecycleFactory = (r: Runtime): Lifecycle => ({
  recoverCore: (signal, j, cause, detail) => recoverCore(r, signal, j, cause, detail),
  startEngine: (signal, j, interruptedCause) => startEngine(r, signal, j, interruptedCause),
  killAgentTree: (j) => killAgentTree(r, j),
  parkClose: (j, kind, reason, finish) => parkClose(r, j, kind, reason, finish),
  saveTaskWIP: (j, keep, chainOK) => saveTaskWIP(r, j, keep, chainOK),
  saveTaskWIPOf: (signal, wi) => saveTaskWIPOf(r, signal, wi),
  restart: (signal, resumeRecovery) => restart(r, signal, resumeRecovery),
  reconcile: (wi) => reconcile(r, wi),
  revalidatePaused: () => revalidatePaused(r),
  reverifyHeld: (signal) => reverifyHeld(r, signal),
  fence: (j) => fence(r, j),
  parkRefused: (j, kind, state, cause) => parkRefused(r, j, kind, state, cause),
  resumePaused: (signal, wi) => resumePaused(r, signal, wi),
  repeatPause: (j) => repeatPause(r, j),
  syncLiveTranscript: (capsuleDir) => syncLiveTranscriptOf(r, capsuleDir),
});
