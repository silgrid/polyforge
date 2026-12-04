// driver.ts — the driver's readings the step face takes by default (polyforge#286 dev.29 E1): the lane graph and the
// rewind budget from D2a (@polyforge/pf-engine/driver/state), the owner messages and attempts of a step's round from
// D2d (@polyforge/pf-engine/driver/interact). Go: package driver's exports the daemon calls, and the daemon's own
// capsuleLaneGraph (lanegraph.ts).

import { failRewindBudgetSpent } from '@polyforge/pf-engine/driver/state';
import { ownerMessagesOfRound, roundAttempts } from '@polyforge/pf-engine/driver/interact';
import { capsuleLaneGraph } from './lanegraph.ts';
import type { DriverReadings } from './types.ts';

/** The production readings (a registerStep caller overrides any of them: tests). */
export function defaultDriverReadings(): DriverReadings {
  return { laneGraph: capsuleLaneGraph, failRewindBudgetSpent, ownerMessagesOfRound, roundAttempts };
}
