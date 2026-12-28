import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

const trim = (v: string | undefined): string => trimSpace(v ?? '');

export const stepMarkerEnv = 'PF_WI_ID';
export const stepDaemonIDEnv = 'PF_DAEMON_ID';

export const ActorEnv = 'PF_ACTOR';
export const ActorButler = 'butler';

export function stepWorkItem(env: Env): string {
  const wi = trim(env[stepMarkerEnv]);
  if (wi === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return wi;
}

export function taskProcessID(env: Env): string {
  const id = trim(env.PF_TASK_ID);
  if (id === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return id;
}

export function isButler(env: Env): boolean {
  return env[ActorEnv] === ActorButler;
}

export function stationToken(env: Env): string {
  if (stepWorkItem(env)) return trim(env.PF_STEP_TOKEN);
  if (taskProcessID(env)) return trim(env.PF_TASK_TOKEN);
  return isButler(env) ? trim(env.PF_BUTLER_TOKEN) : '';
}
