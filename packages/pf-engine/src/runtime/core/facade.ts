// facade.ts — the station's face of one Runtime (polyforge#286 dev.29 D1d): K0's seams.RuntimeFacade (the 26
// exported `*Runtime` methods the station calls) bound to r. Not a Go file: Go's daemon calls the methods on
// *Runtime directly. The methods recover.go/restart.go own (restart, resumePaused, saveTaskWIP) go to r.lc; the
// read face and the overlay doors to D1a; stageAdopt to D1f.

import type { runtime as seams } from '../../seams/index.ts';
import type { Runtime } from './runtime.ts';

/** The RuntimeFacade of r (E6 hands it to the routes). */
export function runtimeFacade(r: Runtime): seams.RuntimeFacade {
  throw new Error('unimplemented: runtimeFacade');
}
