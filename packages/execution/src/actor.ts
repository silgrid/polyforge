// Who a pf process acts as, from its environment. The CLI's refusal guards built on these stay in the app.

import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

const trim = (v: string | undefined): string => trimSpace(v ?? '');

export const stepMarkerEnv = 'PF_WI_ID';
export const stepDaemonIDEnv = 'PF_DAEMON_ID';

/** Set in the butler's session; its value names the actor. */
export const ActorEnv = 'PF_ACTOR';
export const ActorButler = 'butler';

/** "" unless both markers are set. */
export function stepWorkItem(env: Env): string {
  const wi = trim(env[stepMarkerEnv]);
  if (wi === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return wi;
}

/** "" unless PF_DAEMON_ID is set too. */
export function taskProcessID(env: Env): string {
  const id = trim(env.PF_TASK_ID);
  if (id === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return id;
}

export function isButler(env: Env): boolean {
  return env[ActorEnv] === ActorButler;
}

/** A dispatched process never chooses a different actor's identity. */
export function stationToken(env: Env): string {
  if (stepWorkItem(env)) return trim(env.PF_STEP_TOKEN);
  if (taskProcessID(env)) return trim(env.PF_TASK_TOKEN);
  return isButler(env) ? trim(env.PF_BUTLER_TOKEN) : '';
}
