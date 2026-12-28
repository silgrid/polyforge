// The first beat goes at once; failures are only logged, with a bounded backoff. Once a receipt carries
// telemetry_version ≥ 1 every beat carries the live summary, and a change of its key brings the next beat forward,
// never sooner than debounceMs after the previous one: at most 600/5 + 10 = 130 beats per 600 s, where AIHub's machine
// replay lane allows 512. No early beat cuts a failure backoff short, except when AIHub no longer knows the machine
// (requestReRegister).

import { setTimeout as sleep } from 'node:timers/promises';
declare const __PF_VERSION__: string | undefined;
import { waitDuration } from '../aihub/target.ts';
import { compareNames } from './registry.ts';
import type { api } from '../../../contract/index.ts';
import { asPfError, errorText } from '@polyforge/kernel';
import type { HubCore, HubJob } from './core.ts';
import { missingCredential, pendingChange } from './drain.ts';
import { recordIdentity } from './identity.ts';
import { applyHeartbeat, faceHeartbeat } from './machineface.ts';

/** In multiples of the base cadence. */
export const HeartbeatBackoffCap = 16;

/** Runs until signal aborts; a cadence ≤ 0 returns at once. */
export async function heartbeatLoop(core: HubCore, signal: AbortSignal): Promise<void> {
  if (core.heartbeatEveryMs <= 0) return;
  let delay = 0; // the first heartbeat goes at once: registration must not wait one cadence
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

/** Coalesced while a beat is in flight; does nothing when the loop is stopped. */
export function requestReRegister(core: HubCore): void {
  core.rebeat?.();
}

/** lastBeat null = no early beat (a failure backoff runs). Rejects when signal aborts. */
async function waitBeat(core: HubCore, delayMs: number, lastBeat: number | null, signal: AbortSignal,
  rebeat: () => boolean, setWake: (wake: (() => void) | undefined) => void): Promise<void> {
  const due = Date.now() + delayMs;
  let seen: number | null = null; // when the change was first seen
  for (;;) {
    if (rebeat()) return;
    let wake = due;
    if (lastBeat !== null && core.hb.telemetry >= 1) {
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
    return liveKey(await core.ports.liveJobs()) !== core.hb.liveKey;
  } catch {
    return false; // an unreadable summary moves no beat; the beat itself says why
  }
}

/** A step can already be running when dispatch reports its harness. Fleet needs both updates. */
export function liveKey(jobs: readonly api.MachineLiveJob[]): string {
  return jobs
    .map((j) => [j.wi, j.state, j.step ?? '', j.harness ?? ''].join('\t'))
    .sort(compareNames)
    .join('\n');
}

/** "upgrade": the Host is paused, as an upgrade pauses it. "" = no drain. */
export function liveDrain(core: HubCore): string {
  if (pendingChange(core) !== '') return 'connection';
  if (core.ports.hostPauseRefusal() !== null) return 'upgrade';
  return '';
}

export async function liveSummary(core: HubCore): Promise<api.MachineLive> {
  const jobs = await core.ports.liveJobs();
  const slots = await core.ports.liveSlots();
  const capabilities = core.ports.liveCapabilities();
  return { as_of: new Date().toISOString(), slots, drain: liveDrain(core), jobs, ...(capabilities.length > 0 ? { capabilities } : {}) };
}

/** Rejects with its error; the loop logs it. */
export async function sendHeartbeat(core: HubCore): Promise<void> {
  const req = heartbeatRequest(core, true);
  let sent: string | null = null;
  if (core.hb.telemetry >= 1) {
    try {
      req.live = await liveSummary(core);
      sent = liveKey(req.live.jobs ?? []);
    } catch (err) {
      // the liveness beat never waits on its summary: it goes without one, and the next beat tries again
      core.ports.log(`daemon: heartbeat live summary unreadable (the beat goes without it): ${errorText(err)}`);
    }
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
  noteTelemetry(core, res, sent);
}

/**
 * No telemetry_version: this AIHub cannot read the live summary, so the next beats send none. sent is the key of the
 * summary this beat carried (null = none).
 */
export function noteTelemetry(core: HubCore, res: api.MachineHeartbeatResult, sent: string | null): void {
  core.hb.telemetry = res.telemetry_version ?? 0;
  core.hb.liveKey = core.hb.telemetry >= 1 ? sent : null;
}

/** withFace consumes the one-shot force; false = verifyKeyUser's request, without role, force or capability. */
export function heartbeatRequest(core: HubCore, withFace: boolean): api.MachineHeartbeat {
  const req: api.MachineHeartbeat = {
    machine_id: core.machineID,
    runtime_version: typeof __PF_VERSION__ === 'string' && __PF_VERSION__ ? __PF_VERSION__ : 'dev',
    mode: core.ports.heartbeatMode(),
    live_wi_ids: liveWIIDs(core.ports.jobs()),
    public_key: core.machineKey?.publicKeyB64 ?? '',
    launcher: core.launcher,
  };
  if (withFace) {
    const { role, capability, force } = faceHeartbeat(core);
    req.role = role;
    req.force = force;
    req.capability = capability;
  }
  return req;
}

/** Sticky. */
export function noteIdentityConflict(core: HubCore, why: string): void {
  core.hb.identity = why;
}

export function identityConflict(core: HubCore): string {
  return core.hb.identity;
}

/** err null = success */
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

/** Doubles once per failure, never past capMult × base. */
export function cappedBackoff(baseMs: number, failStreak: number, capMult: number): number {
  const limit = baseMs * capMult;
  let d = baseMs;
  for (let i = 0; i < failStreak && d < limit; i++) d *= 2;
  return d > limit ? limit : d;
}

/** Sorted; never null. */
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

/** "" = healthy */
export function degradedReason(core: HubCore): string {
  const why = missingCredential(core);
  if (why !== '') return why;
  if (core.hb.identity !== '') return core.hb.identity;
  return core.hb.degraded;
}

/** A typed refusal of one request does not degrade the Cell. */
export function hubFailure(err: unknown): boolean {
  const pe = asPfError(err);
  if (pe === null) return true;
  return pe.httpStatus === 401 || pe.httpStatus >= 500;
}
