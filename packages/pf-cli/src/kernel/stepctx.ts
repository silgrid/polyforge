// stepctx.ts — `pf` inside a workflow step or a task agent (polyforge#286
// dev.29 C0; Go: internal/polyforge/cli/stepctx.go and cli.go:304-378).
// Step mode = PF_WI_ID and PF_DAEMON_ID both set; task mode = PF_TASK_ID
// and PF_DAEMON_ID (a process carrying both families is a step). A step
// runs `pf step` and the non-data, non-management verbs only (doctor and
// profile refused too); a task runs recall, memory, watch, version and
// `pf task analysis-write` only; neither may name a Cell (--profile). The
// station enforces the same on its side by the step/task token; these
// refusals are the accident guard before any wire call.

import type { Command } from './command.ts';

type Env = Readonly<Record<string, string | undefined>>;

export const stepMarkerEnv = 'PF_WI_ID';
export const stepDaemonIDEnv = 'PF_DAEMON_ID';

/** Go stepWorkItem: PF_WI_ID when both markers are set, else "". */
export function stepWorkItem(env: Env): string {
  throw new Error('unimplemented: stepWorkItem');
}
/** Go taskProcessID: PF_TASK_ID when PF_DAEMON_ID is set too, else "". */
export function taskProcessID(env: Env): string {
  throw new Error('unimplemented: taskProcessID');
}
/** Go stepModeNote. */
export function stepModeNote(env: Env): string {
  throw new Error('unimplemented: stepModeNote');
}
/** Go stepRefusal: DAEMON-403 for a data/management verb, doctor or profile inside a step; null = allowed. */
export function stepRefusal(cmd: Command, env: Env): Error | null {
  throw new Error('unimplemented: stepRefusal');
}
/** Go taskRefusal: DAEMON-403 for every verb but the task's reads and `task analysis-write`; null = allowed. */
export function taskRefusal(cmd: Command, args: readonly string[], env: Env): Error | null {
  throw new Error('unimplemented: taskRefusal');
}
/** cli.go:373-378: --profile refused inside a step or task (DAEMON-403). */
export function profileFlagRefusal(profile: string): Error {
  throw new Error('unimplemented: profileFlagRefusal');
}
/** The station token the process carries: PF_STEP_TOKEN, else PF_TASK_TOKEN ("" = none, the user face). */
export function stationToken(env: Env): string {
  throw new Error('unimplemented: stationToken');
}
