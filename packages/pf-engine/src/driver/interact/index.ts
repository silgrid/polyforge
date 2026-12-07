// @polyforge/pf-engine/driver/interact — Go: internal/polyforge/driver/{handoff,ask,autoanswer,relay,ownermsg,wake,
// landing,resources}.go (polyforge#286 dev.29 D2d): the driver's in-step interaction — the hand-off's settle and the
// hand-off document, the owner's asks and answers (and the standing automatic reply), the owner-message relay, the
// wake of a parked work item, the landing-lock interval and the step's declared resources. One TS file per Go file;
// other lanes import from this entry only (D2d/interface.md lists every name).
//
// driver/loop (D2c) calls these and they call the loop's leaves back (currentSpawnN, stepRound, readWorkItemDoc,
// repoDir, fact, takeUnbooked, snapshot): the two modules import each other, so both use the other's exports only
// inside function bodies, never at module evaluation.

export * from './handoff.ts';
export * from './ask.ts';
export * from './autoanswer.ts';
export * from './relay.ts';
export * from './ownermsg.ts';
export * from './wake.ts';
export * from './landing.ts';
export * from './resources.ts';
export * from './wrapping.ts';
