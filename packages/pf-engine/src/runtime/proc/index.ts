// @polyforge/pf-engine/runtime/proc — the runtime's process layer (polyforge#286 dev.29 D1b):
// the step environment (F8: stepenv.ts, env.ts); the /proc reads, the L1–L5 cleanup and the orphan
// reap follow in procinfo_linux.ts, cleanup.ts and reap.ts.

export * from './env.ts';
export * from './stepenv.ts';
