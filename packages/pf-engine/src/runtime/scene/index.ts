// @polyforge/pf-engine/runtime/scene — the capsule scene on disk (polyforge#286 dev.29 D1f; Go:
// internal/polyforge/runtime scene.go, materialize.go, repos.go, epicchildren.go, adopt.go): the fresh clone and
// the quarantine of a previous scene, the materialized layout (workflows/, capsule.json, work-item.json, the
// completion marker), the task-repo clones and their carrier/WIP restore, the epic's children snapshot, and the
// v0.2 capsule-chain adoption. Go's `*Runtime`/`*job` methods are functions over RuntimeCore/JobCore
// (@polyforge/pf-engine/runtime/state); what runtime.go and the D1a claim writes provide comes in as a SceneHost.

export * from './host.ts';
export * from './scene.ts';
export * from './materialize.ts';
export * from './epicchildren.ts';
export * from './adopt.ts';
