// lifecycle.ts — the binding of this module to runtime/core's Lifecycle seam (polyforge#286 dev.29 D1e). Not a Go
// file: in Go, recover.go/restart.go are `*Runtime` methods of the same package runtime.go calls directly; the TS
// split makes them a Lifecycle that newRuntime binds once per Runtime (runtime/core lifecycle.ts, F18).

import type { Lifecycle, LifecycleFactory, Runtime } from '../core/index.ts';

/**
 * The recovery lane's LifecycleFactory (E6: `newRuntime(cfg, hub, spawner, toOB, fromOB, { lifecycle:
 * recoverLifecycle, tokens })`): recover.go's and restart.go's behaviour, and the transcript sync, bound to r.
 */
export const recoverLifecycle: LifecycleFactory = (r: Runtime): Lifecycle => {
  throw new Error('unimplemented: recoverLifecycle');
};
