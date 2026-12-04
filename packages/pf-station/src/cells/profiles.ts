// profiles.ts — GET /profiles: the Host's Cell registry and its effective workspace index (polyforge#286 dev.29 E5).
// Go: internal/polyforge/daemon/profiles.go (profileInfo, cellMaxConcurrentJobs) and cells.go profilesRoute. The Cell
// layer's own GET /profiles is not ported (TS-SPLIT §9.1 R-2: every Cell is Hosted, the Host answers it).

import type { cli } from '@polyforge/pf-core/contract';
import type { CellCore } from './core.ts';
import type { CellRegistry } from './registry.ts';

/** Go profileInfo: a serving Cell's registry row. */
export function profileInfo(core: CellCore, profile: string, file: string): cli.ProfileInfo {
  void core, profile, file;
  throw new Error('unimplemented: profileInfo');
}

/** Go profilesRoute's answer: every Cell, valid or not, and the index of the serving ones. */
export function profilesResponse(reg: CellRegistry): cli.ProfilesResponse {
  void reg;
  throw new Error('unimplemented: profilesResponse');
}
