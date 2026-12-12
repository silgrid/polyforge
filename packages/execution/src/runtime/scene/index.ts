export type { ResolvedLane, SceneHost } from './host.ts';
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
