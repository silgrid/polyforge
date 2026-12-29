import { setTimeout as sleep } from 'node:timers/promises';
declare const __PF_VERSION__: string | undefined;
import { waitDuration } from '../aihub/target.ts';
import { compareNames } from './registry.ts';
import type { api } from '@polyforge/contract/host';
import { asPfError, errorText } from '@polyforge/kernel';
import type { HubCore, HubJob } from './core.ts';
import { missingCredential, pendingChange } from './drain.ts';
import { recordIdentity } from './identity.ts';
import { applyHeartbeat, faceHeartbeat } from './machineface.ts';

export const HeartbeatBackoffCap = 16;

export async function heartbeatLoop(core: HubCore, signal: AbortSignal): Promise<void> {
  if (core.heartbeatEveryMs <= 0) return;
  let delay = 0; // At once: registration must not wait one cadence.
  let failStreak = 0;
  let lastBeat = Number.NEGATIVE_INFINITY;
  let rebeat = false;
  let beating = false;
  let wake: (() => void) | undefined;
  core.rebeat = () => {
    if (signal.aborted || beating || rebeat) return;
    rebeat = true;
    wake?.();
  };
  try {
    for (;;) {
      try {
        await waitBeat(core, delay, failStreak === 0 ? lastBeat : null, signal, () => rebeat, stop => { wake = stop; });
      } catch {
        return;
      }
      if (signal.aborted) return;
      rebeat = false;
      beating = true;
      lastBeat = Date.now();
      try {
        await sendHeartbeat(core);
        if (failStreak > 0) core.ports.log(`daemon: heartbeat recovered after ${failStreak} failures`);
        failStreak = 0;
        delay = core.heartbeatEveryMs;
      } catch (err) {
        if (signal.aborted) return;
        noteHeartbeat(core, '', err);
        failStreak++;
        delay = nextHeartbeatDelay(core.heartbeatEveryMs, failStreak);
        core.ports.log(`daemon: heartbeat failed (${failStreak} consecutive): ${errorText(err)}; retry in ${waitDuration(delay)}`);
      } finally {
        beating = false;
      }
    }
  } finally {
    core.rebeat = undefined;
  }
}

export function requestReRegister(core: HubCore): void {
  core.rebeat?.();
}

async function waitBeat(core: HubCore, delayMs: number, lastBeat: number | null, signal: AbortSignal,
  rebeat: () => boolean, setWake: (wake: (() => void) | undefined) => void): Promise<void> {
  const due = Date.now() + delayMs;
  let seen: number | null = null;
  for (;;) {
    if (rebeat()) return;
    let wake = due;
    if (lastBeat !== null) {
      const t = core.liveTiming;
      if (seen === null && (await liveChanged(core))) seen = Date.now();
      if (rebeat()) return;
      wake = seen === null ? Math.min(due, Date.now() + t.watchEveryMs) : Math.min(due, Math.max(seen + t.debounceMs, lastBeat + t.debounceMs));
    }
    const left = wake - Date.now();
    if (left <= 0 && (wake === due || seen !== null)) return;
    const pause = new AbortController();
    setWake(() => pause.abort());
    try {
      await sleep(Math.max(left, 0), undefined, { signal: AbortSignal.any([signal, pause.signal]) });
    } catch {
      if (signal.aborted) throw new Error('heartbeat stopped');
    } finally {
      setWake(undefined);
    }
    if (signal.aborted) throw new Error('heartbeat stopped');
    if (rebeat()) return;
    if (Date.now() >= due) return;
  }
}

async function liveChanged(core: HubCore): Promise<boolean> {
  if (core.hb.liveKey === null) return true;
  try {
    return liveKey(await core.ports.liveJobs(), core.ports.questions(), [...core.ports.agents(), ...core.ports.letters()]) !== core.hb.liveKey;
  } catch {
    return false;
  }
}

export function liveKey(jobs: readonly api.MachineLiveJob[], questions: readonly api.MachineQuestion[] | null = null,
  states: readonly Pick<api.AgentState, 'id' | 'state'>[] = []): string {
  return [...jobs.map((j) => [j.wi, j.state, j.step ?? '', j.harness ?? '', j.public ? 'public' : ''].join('\t')),
    ...(questions ?? []).map((q) => q.id), ...states.map(({ id, state }) => `${id}\t${state}`)]
    .sort(compareNames)
    .join('\n');
}

export function liveDrain(core: HubCore): string {
  if (pendingChange(core) !== '') return 'connection';
  if (core.ports.hostPauseRefusal() !== null) return 'upgrade';
  return '';
}

export async function liveSummary(core: HubCore): Promise<api.MachineLive> {
  const jobs = await core.ports.liveJobs();
  const slots = await core.ports.liveSlots();
  const capabilities = core.ports.liveCapabilities(), agents = core.ports.agents(), letters = core.ports.letters();
  return { as_of: new Date().toISOString(), slots, drain: liveDrain(core), jobs, ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(agents.length && { agents }), ...(letters.length && { letters }) };
}

export async function sendHeartbeat(core: HubCore): Promise<void> {
  const req = heartbeatRequest(core, true);
  let sent: string | null = null;
  try {
    req.live = await liveSummary(core);
    sent = liveKey(req.live.jobs ?? [], req.questions, [...req.live.agents ?? [], ...req.live.letters ?? []]);
  } catch (err) {
    core.ports.log(`daemon: heartbeat live summary unreadable (the beat goes without it): ${errorText(err)}`);
  }
  const res = await core.ports.hub.heartbeat(req);
  if (res.registered) core.ports.log(`daemon: heartbeat registered machine ${res.machine_id} (operator ${res.operator_id})`);
  const why = await recordIdentity(core, res.operator_id);
  if (why !== '') {
    noteIdentityConflict(core, why);
    throw new Error(why);
  }
  noteHeartbeat(core, res.operator_id, null);
  applyHeartbeat(core, res);
  core.hb.liveKey = sent;
}

export function heartbeatRequest(core: HubCore, withFace: boolean): api.MachineHeartbeat {
  const req: api.MachineHeartbeat = {
    machine_id: core.machineID,
    runtime_version: typeof __PF_VERSION__ === 'string' && __PF_VERSION__ ? __PF_VERSION__ : 'dev',
    mode: core.ports.heartbeatMode(),
    live_wi_ids: liveWIIDs(core.ports.jobs()),
    questions: core.ports.questions(),
    public_key: core.machineKey?.publicKeyB64 ?? '',
    launcher: core.launcher,
  };
  if (withFace) {
    const { role, capability } = faceHeartbeat(core);
    req.role = role;
    req.capability = capability;
  }
  return req;
}

export function noteIdentityConflict(core: HubCore, why: string): void {
  core.hb.identity = why;
}

export function identityConflict(core: HubCore): string {
  return core.hb.identity;
}

export function noteHeartbeat(core: HubCore, operator: string, err: unknown): void {
  if (err !== null && err !== undefined) {
    core.hb.last = 'error: ' + errorText(err);
    if (hubFailure(err)) core.hb.degraded = errorText(err);
  } else {
    core.hb.last = 'ok';
    core.hb.degraded = '';
    if (operator !== '') core.hb.operator = operator;
  }
  core.ports.publish?.(`hub/${core.profile}`, 'hub.heartbeat', heartbeatSnapshot(core));
}

export function heartbeatSnapshot(core: HubCore): { last: string; operator: string } {
  return { last: core.hb.last, operator: core.hb.operator };
}

export function nextHeartbeatDelay(baseMs: number, failStreak: number): number {
  return cappedBackoff(baseMs, failStreak, HeartbeatBackoffCap);
}

export function cappedBackoff(baseMs: number, failStreak: number, capMult: number): number {
  const limit = baseMs * capMult;
  let d = baseMs;
  for (let i = 0; i < failStreak && d < limit; i++) d *= 2;
  return d > limit ? limit : d;
}

export function liveWIIDs(jobs: readonly HubJob[]): string[] {
  const out: string[] = [];
  for (const j of jobs) {
    if (['claiming', 'running', 'recovering', 'sealing'].includes(j.state)) out.push(j.workItem);
  }
  return out.sort(compareNames);
}

export function noteHubFailure(core: HubCore, err: unknown): void {
  core.hb.degraded = errorText(err);
}

export function noteHubOK(core: HubCore): void {
  core.hb.degraded = '';
}

export function degradedReason(core: HubCore): string {
  const why = missingCredential(core);
  if (why !== '') return why;
  if (core.hb.identity !== '') return core.hb.identity;
  return core.hb.degraded;
}

export function hubFailure(err: unknown): boolean {
  const pe = asPfError(err);
  if (pe === null) return true;
  return pe.httpStatus === 401 || pe.httpStatus >= 500;
}
