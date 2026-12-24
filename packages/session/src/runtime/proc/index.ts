// packages/session/src/runtime/proc — the runtime's process layer:
// the step environment (F8: stepenv.ts, env.ts), the process reads (procinfo_linux.ts, procinfo_darwin.ts), the env-marker cleanup
// sweep (cleanup.ts) and the orphan reap (reap.ts).

export * from './env.ts';
export * from './stepenv.ts';
export * from './procinfo_linux.ts';
export { noteStepProcesses } from './procinfo_darwin.ts';
export {
  cleanup, cleanupBoundMs, killGroup,
  type CleanupTarget, type CleanupReport, type CleanupResult,
} from './cleanup.ts';
export * from './reap.ts';
