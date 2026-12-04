// heartbeat.ts — the Cell's liveness face (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/heartbeat.go.
// Every heartbeatEveryMs the Cell POSTs /api/v1/machines/heartbeat on its own signed client (the AIHub key stays in
// the station process); failures are log-only with a bounded backoff; the first beat goes at once.

import { setTimeout as sleep } from 'node:timers/promises';
import { version } from '@polyforge/pf-cli/kernel';
import { gotext } from '@polyforge/pf-core/config';
import type { api } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { StateClaiming, StateRecovering, StateRunning, StateSealing } from '@polyforge/pf-engine/runtime/state';
import type { CellCore, CellJob } from './core.ts';
import { missingCredential } from './drain.ts';
import { recordIdentity } from './identity.ts';
import { applyHeartbeat, faceHeartbeat } from './machineface.ts';

/** Go heartbeatBackoffCap: the failure backoff stops at 16× the base cadence. */
export const HeartbeatBackoffCap = 16;

/** Go heartbeatLoop: one beat at once, then per cadence until signal aborts (≤ 0 cadence: returns at once). */
export async function heartbeatLoop(core: CellCore, signal: AbortSignal): Promise<void> {
  const base = core.heartbeatEveryMs;
  if (base <= 0) return;
  let delay = 0; // the first heartbeat goes at once: registration must not wait one cadence
  let failStreak = 0;
  for (;;) {
    try {
      await sleep(delay, undefined, { signal });
    } catch {
      return;
    }
    if (signal.aborted) return;
    try {
      await sendHeartbeat(core);
      if (failStreak > 0) core.ports.log(`daemon: heartbeat recovered after ${failStreak} failures`);
      failStreak = 0;
      delay = base;
    } catch (err) {
      noteHeartbeat(core, '', err);
      failStreak++;
      delay = nextHeartbeatDelay(base, failStreak);
      core.ports.log(`daemon: heartbeat failed (${failStreak} consecutive): ${errText(err)}; retry in ${durationString(delay)}`);
    }
  }
}

/** Go sendHeartbeat: one beat; rejects with its error (the loop logs it). */
export async function sendHeartbeat(core: CellCore): Promise<void> {
  const res = await core.ports.hub.heartbeat(heartbeatRequest(core, true));
  if (res.registered) core.ports.log(`daemon: heartbeat registered machine ${res.machine_id} (operator ${res.operator_id})`);
  const why = await recordIdentity(core, res.operator_id);
  if (why !== '') {
    noteIdentityConflict(core, why);
    throw new Error(why);
  }
  noteHeartbeat(core, res.operator_id, null);
  applyHeartbeat(core, res);
}

/**
 * The Cell's liveness projection (Go sendHeartbeat's request; withFace false = verifyKeyUser's, which carries no
 * role, force or capability). withFace consumes the one-shot force.
 */
export function heartbeatRequest(core: CellCore, withFace: boolean): api.MachineHeartbeat {
  const req: api.MachineHeartbeat = {
    machine_id: core.machineID,
    runtime_version: version,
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
export function noteIdentityConflict(core: CellCore, why: string): void {
  core.hb.identity = why;
}

/** Go identityConflict ("" = none). */
export function identityConflict(core: CellCore): string {
  return core.hb.identity;
}

/** Go noteHeartbeat: one outcome (err null = success). */
export function noteHeartbeat(core: CellCore, operator: string, err: unknown): void {
  if (err !== null && err !== undefined) {
    core.hb.last = 'error: ' + errText(err);
    if (hubFailure(err)) core.hb.degraded = errText(err);
    return;
  }
  core.hb.last = 'ok';
  core.hb.degraded = '';
  if (operator !== '') core.hb.operator = operator;
}

/** Go heartbeatSnapshot: the last outcome and the hub-answered operator. */
export function heartbeatSnapshot(core: CellCore): { last: string; operator: string } {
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
export function liveWIIDs(jobs: readonly CellJob[]): string[] {
  const out: string[] = [];
  for (const j of jobs) {
    if (j.state === StateClaiming || j.state === StateRunning || j.state === StateRecovering || j.state === StateSealing) out.push(j.workItem);
  }
  return out.sort(gotext.compareGo);
}

/** Go noteHubFailure: a failed Hub round trip (the proxy's transport error). */
export function noteHubFailure(core: CellCore, err: unknown): void {
  core.hb.degraded = errText(err);
}

/** Go noteHubOK. */
export function noteHubOK(core: CellCore): void {
  core.hb.degraded = '';
}

/** Go degradedReason ("" = healthy). */
export function degradedReason(core: CellCore): string {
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

/** Go err.Error(). */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Go time.Duration.String() of a whole number of milliseconds. */
export function durationString(ms: number): string {
  if (ms === 0) return '0s';
  const neg = ms < 0;
  let u = Math.abs(ms);
  if (u < 1000) return (neg ? '-' : '') + `${u}ms`;
  const h = Math.floor(u / 3_600_000);
  u -= h * 3_600_000;
  const m = Math.floor(u / 60_000);
  u -= m * 60_000;
  const s = Math.floor(u / 1000);
  const frac = u - s * 1000;
  let sec = String(s);
  if (frac !== 0) sec += '.' + String(frac).padStart(3, '0').replace(/0+$/, '');
  let out = sec + 's';
  if (h > 0 || m > 0) out = `${m}m` + out;
  if (h > 0) out = `${h}h` + out;
  return (neg ? '-' : '') + out;
}
