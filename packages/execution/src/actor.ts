// actor.ts — who a pf process acts as, from its environment (moved from the pf CLI's stepctx, polyforge#572 T2D; Go:
// internal/polyforge/cli/stepctx.go and cli.go:304-378): the step/task/butler markers, the step's and task's work
// item, and the station token a dispatched process presents. The CLI's refusal guards built on these stay in the app.

import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

const trim = (v: string | undefined): string => trimSpace(v ?? '');

export const stepMarkerEnv = 'PF_WI_ID';
export const stepDaemonIDEnv = 'PF_DAEMON_ID';

/** The variable the butler's session runs pf under; its value names the actor. */
export const ActorEnv = 'PF_ACTOR';
export const ActorButler = 'butler';

/** Go stepWorkItem: PF_WI_ID when both markers are set, else "". */
export function stepWorkItem(env: Env): string {
  const wi = trim(env[stepMarkerEnv]);
  if (wi === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return wi;
}

/** Go taskProcessID: PF_TASK_ID when PF_DAEMON_ID is set too, else "". */
export function taskProcessID(env: Env): string {
  const id = trim(env.PF_TASK_ID);
  if (id === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return id;
}

/** Whether this pf runs as the butler. */
export function isButler(env: Env): boolean {
  return env[ActorEnv] === ActorButler;
}

/** A dispatched process never chooses a different actor's identity. */
export function stationToken(env: Env): string {
  if (stepWorkItem(env)) return trim(env.PF_STEP_TOKEN);
  if (taskProcessID(env)) return trim(env.PF_TASK_TOKEN);
  return isButler(env) ? trim(env.PF_BUTLER_TOKEN) : '';
}
