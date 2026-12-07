// @polyforge/pf-engine/runtime/scene — the capsule scene on disk (polyforge#286 dev.29 D1f; Go:
// internal/polyforge/runtime scene.go, materialize.go, repos.go, epicchildren.go, adopt.go): the fresh clone and
// the quarantine of a previous scene, the materialized layout (workflows/, capsule.json, work-item.json, the
// completion marker), the task-repo clones and their carrier/WIP restore, the epic's children snapshot, and the
// v0.2 capsule-chain adoption. Go's `*Runtime`/`*job` methods are functions over RuntimeCore/JobCore
// (@polyforge/pf-engine/runtime/state); what runtime.go and the D1a claim writes provide comes in as a SceneHost.
// The frozen surface (F17, lanes/D29/D1f/interface.md) plus the test seams; the files' other exports are this
// module's own.

export type { ResolvedLane, SceneHost } from './host.ts';
export {
  PinUnreadable, PublicLanes, capsulePins, cellPins, hostPins, installsTTLMs, looserKeys, type PublicLanesHub, type PublicLanesOptions,
} from './publiclanes.ts';
export {
  dirExists, ensureWorkItemFile, materialize, prepareCapsule, quarantineCapsule, quarantinedGitDirs, sceneSeams,
  sealReadOnly, writeCapsuleGitignore,
} from './scene.ts';
export { RelMaterializeMarker, materializationComplete, stageCheckedLane, stageLane } from './materialize.ts';
export { reposSeams } from './repos.ts';
export { epicChildrenProvider } from './epicchildren.ts';
export {
  AdoptChainNotEmpty, AdoptInfo, AdoptLaneMismatch, AdoptLaneUnfit, AdoptNotInPreparation, adoptRefusal, adoptSeams,
  adoptStaged, sweepAdoptResidue, stageAdopt,
} from './adopt.ts';
