// @polyforge/pf-engine/runtime/proc — the runtime's process layer (polyforge#286 dev.29 D1b):
// the step environment (F8: stepenv.ts, env.ts), the /proc reads (procinfo_linux.ts), the L1–L5 cleanup
// (cleanup.ts) and the orphan reap (reap.ts). cleanup.ts's walk seam and layer helpers stay module-internal.

export * from './env.ts';
export * from './stepenv.ts';
export * from './procinfo_linux.ts';
export {
  cleanup, cleanupPollMs, ErrCleanupIncomplete, killGroup, rootIdentityHolds, groupProvableOurs, processStartStamp,
  liveProcIDs, scanEnvMarker, envHasMarkers,
  type CleanupTarget, type CleanupReport, type CleanupResult, type ProcIdent,
} from './cleanup.ts';
export * from './reap.ts';
