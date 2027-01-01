import { ERROR_CODES, trimSpace } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';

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
  const wi = stepWorkItem(env);
  if (wi) {
    const token = trim(env.PF_STEP_TOKEN);
    if (!token) {
      const daemon = trim(env[stepDaemonIDEnv]);
      const why = `refused: ${stepMarkerEnv}=${wi} and ${stepDaemonIDEnv}=${daemon} are set without PF_STEP_TOKEN`
        + ' — script steps and processes without a step token cannot call the station';
      throw new PfError(ERROR_CODES.ErrDaemonForbidden, why);
    }
    return token;
  }
  if (taskProcessID(env)) return trim(env.PF_TASK_TOKEN);
  return isButler(env) ? trim(env.PF_BUTLER_TOKEN) : '';
}
