// heartbeat.ts — the Cell's liveness face. Go: internal/polyforge/daemon/heartbeat.go.
// Every heartbeatEveryMs the Cell POSTs /api/v1/machines/heartbeat on its own signed client (the AIHub key stays in
// the station process); failures are log-only with a bounded backoff; the first beat goes at once.
//
// The live summary (ARCH-TELEMETRY §2.2): once a receipt carries telemetry_version ≥ 1 every beat
// carries `live` — this Cell's GET /status jobs projected (engine/live.ts), its slots and its drain; a receipt without
// it (an AIHub that takes no live summary) stops it at the next beat. Between beats the loop reads the summary's key
// every liveTiming.watchEveryMs; a change sends the next beat early,
// debounceMs after the change was seen and never sooner than debounceMs after the previous beat, so a Cell beats at
// most 600/5 + 10 = 130 times per 600 s (the AIHub's machine replay lane allows 512). A beat that fails backs off
// as before, and no early beat cuts a backoff short; an AIHub refusal that the machine is not registered is the one
// exception: it asks for one immediate beat (requestReRegister), not waiting for the backoff.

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

/** Go heartbeatBackoffCap: the failure backoff stops at 16× the base cadence. */
export const HeartbeatBackoffCap = 16;

/**
 * Go heartbeatLoop: one beat at once, then per cadence until signal aborts (≤ 0 cadence: returns at once); a change
 * of the live summary's key brings a beat forward (the file header).
 */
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

/** Asks the running heartbeat loop for one immediate beat (coalesced while one is in flight); nothing when it is stopped. */
export function requestReRegister(core: HubCore): void {
  core.rebeat?.();
}

/**
 * Waits for the next beat: delayMs from now, or earlier when the live summary's key changed (the file header),
 * or when the loop is asked to re-register. lastBeat null = no early beat (a failure backoff runs); rejects when
 * signal aborts.
 */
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

/** The live summary's key differs from the one the last beat carried (or none was carried yet). */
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

/** The Cell's drain as the live summary names it: "connection" (a connection change drains), "upgrade" (the Host is paused, as an upgrade pauses it), "". */
export function liveDrain(core: HubCore): string {
  if (pendingChange(core) !== '') return 'connection';
  if (core.ports.hostPauseRefusal() !== null) return 'upgrade';
  return '';
}

/** The live summary one beat carries (ARCH-TELEMETRY §2.2): this Cell's jobs, slots and drain, stamped now. */
export async function liveSummary(core: HubCore): Promise<api.MachineLive> {
  const jobs = await core.ports.liveJobs();
  const slots = await core.ports.liveSlots();
  const capabilities = core.ports.liveCapabilities();
  return { as_of: new Date().toISOString(), slots, drain: liveDrain(core), jobs, ...(capabilities.length > 0 ? { capabilities } : {}) };
}

/** Go sendHeartbeat: one beat; rejects with its error (the loop logs it). */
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
 * The receipt's telemetry_version (ARCH-TELEMETRY §2.2 negotiation): ≥ 1 = the next beats carry live; none = they do
 * not (an AIHub that predates it ignores the field, so nothing is sent it cannot read). sent is the key of the
 * summary this beat carried (null = none).
 */
export function noteTelemetry(core: HubCore, res: api.MachineHeartbeatResult, sent: string | null): void {
  core.hb.telemetry = res.telemetry_version ?? 0;
  core.hb.liveKey = core.hb.telemetry >= 1 ? sent : null;
}

/**
 * The Cell's liveness projection (Go sendHeartbeat's request; withFace false = verifyKeyUser's, which carries no
 * role, force or capability). withFace consumes the one-shot force.
 */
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

/** Go noteIdentityConflict: the Cell is isolated for a Hub-user mismatch (sticky). */
export function noteIdentityConflict(core: HubCore, why: string): void {
  core.hb.identity = why;
}

/** Go identityConflict ("" = none). */
export function identityConflict(core: HubCore): string {
  return core.hb.identity;
}

/** Go noteHeartbeat: one outcome (err null = success). */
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

/** Go heartbeatSnapshot: the last outcome and the hub-answered operator. */
export function heartbeatSnapshot(core: HubCore): { last: string; operator: string } {
  return { last: core.hb.last, operator: core.hb.operator };
}

/** Go nextHeartbeatDelay. */
export function nextHeartbeatDelay(baseMs: number, failStreak: number): number {
  return cappedBackoff(baseMs, failStreak, HeartbeatBackoffCap);
}

/** Go cappedBackoff: base doubled once per failure, never past capMult × base. */
export function cappedBackoff(baseMs: number, failStreak: number, capMult: number): number {
  const limit = baseMs * capMult;
  let d = baseMs;
  for (let i = 0; i < failStreak && d < limit; i++) d *= 2;
  return d > limit ? limit : d;
}

/** Go liveWIIDs: the WI ids held live (claiming, running, recovering, sealing), sorted; never null. */
export function liveWIIDs(jobs: readonly HubJob[]): string[] {
  const out: string[] = [];
  for (const j of jobs) {
    if (['claiming', 'running', 'recovering', 'sealing'].includes(j.state)) out.push(j.workItem);
  }
  return out.sort(compareNames);
}

/** Go noteHubFailure: a failed Hub round trip (the proxy's transport error). */
export function noteHubFailure(core: HubCore, err: unknown): void {
  core.hb.degraded = errorText(err);
}

/** Go noteHubOK. */
export function noteHubOK(core: HubCore): void {
  core.hb.degraded = '';
}

/** Go degradedReason ("" = healthy). */
export function degradedReason(core: HubCore): string {
  const why = missingCredential(core);
  if (why !== '') return why;
  if (core.hb.identity !== '') return core.hb.identity;
  return core.hb.degraded;
}

/** Go hubFailure: the error degrades the Cell (transport, 5xx, 401) — a typed refusal of one request does not. */
export function hubFailure(err: unknown): boolean {
  const pe = asPfError(err);
  if (pe === null) return true;
  return pe.httpStatus === 401 || pe.httpStatus >= 500;
}
