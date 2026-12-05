// @polyforge/pf-engine/driver/loop — Go: internal/polyforge/driver/{driver,supervision,start}.go (polyforge#286
// dev.29 D2c): the driver's construction and main loop, the dispatch supervision and failure path, and the start
// face the station's engine assembly binds (F19). Import from this entry only.

export { Handle, type StartConfig, start, ErrDriverStopped, stopWrites } from './start.ts';

export {
  newDriver,
  claimRepos,
  run,
  resumeCurrent,
  snapshot,
  spawnN,
  currentSpawnN,
  stepRound,
  readWorkItemDoc,
  repoDir,
} from './driver.ts';

export {
  ErrDriverStalled,
  EvWaitCall,
  ClassifiedByBuiltin,
  ClassifiedByAdded,
  ClassifiedByFallback,
  classifyExitFacts,
  fact,
  takeUnbooked,
} from './supervision.ts';
