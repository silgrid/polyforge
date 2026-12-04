// heartbeat.ts — the Cell's liveness face (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/heartbeat.go.
// Every heartbeatEveryMs the Cell POSTs /api/v1/machines/heartbeat on its own signed client (the AIHub key stays in
// the station process); failures are log-only with a bounded backoff; the first beat goes at once.

import type { api } from '@polyforge/pf-core/contract';
import type { CellCore, CellJob } from './core.ts';

/** Go heartbeatBackoffCap: the failure backoff stops at 16× the base cadence. */
export const HeartbeatBackoffCap = 16;

/** Go heartbeatLoop: one beat at once, then per cadence until signal aborts (≤ 0 cadence: returns at once). */
export async function heartbeatLoop(core: CellCore, signal: AbortSignal): Promise<void> {
  void core, signal;
  throw new Error('unimplemented: heartbeatLoop');
}

/** Go sendHeartbeat: one beat; rejects with its error (the loop logs it). */
export async function sendHeartbeat(core: CellCore): Promise<void> {
  void core;
  throw new Error('unimplemented: sendHeartbeat');
}

/** Go heartbeatRequest's fields (sendHeartbeat / verifyKeyUser): the Cell's liveness projection. */
export function heartbeatRequest(core: CellCore, withFace: boolean): api.MachineHeartbeat {
  void core, withFace;
  throw new Error('unimplemented: heartbeatRequest');
}

/** Go noteIdentityConflict: the Cell is isolated for a Hub-user mismatch (sticky). */
export function noteIdentityConflict(core: CellCore, why: string): void {
  void core, why;
  throw new Error('unimplemented: noteIdentityConflict');
}

/** Go identityConflict ("" = none). */
export function identityConflict(core: CellCore): string {
  void core;
  throw new Error('unimplemented: identityConflict');
}

/** Go noteHeartbeat: one outcome (err null = success). */
export function noteHeartbeat(core: CellCore, operator: string, err: unknown): void {
  void core, operator, err;
  throw new Error('unimplemented: noteHeartbeat');
}

/** Go heartbeatSnapshot: the last outcome and the hub-answered operator. */
export function heartbeatSnapshot(core: CellCore): { last: string; operator: string } {
  void core;
  throw new Error('unimplemented: heartbeatSnapshot');
}

/** Go nextHeartbeatDelay. */
export function nextHeartbeatDelay(baseMs: number, failStreak: number): number {
  void baseMs, failStreak;
  throw new Error('unimplemented: nextHeartbeatDelay');
}

/** Go cappedBackoff: base doubled once per failure, never past capMult × base. */
export function cappedBackoff(baseMs: number, failStreak: number, capMult: number): number {
  void baseMs, failStreak, capMult;
  throw new Error('unimplemented: cappedBackoff');
}

/** Go liveWIIDs: the WI ids held live (claiming, running, recovering, sealing), sorted; never null. */
export function liveWIIDs(jobs: readonly CellJob[]): string[] {
  void jobs;
  throw new Error('unimplemented: liveWIIDs');
}

/** Go noteHubFailure: a failed Hub round trip (the proxy's transport error). */
export function noteHubFailure(core: CellCore, err: unknown): void {
  void core, err;
  throw new Error('unimplemented: noteHubFailure');
}

/** Go noteHubOK. */
export function noteHubOK(core: CellCore): void {
  void core;
  throw new Error('unimplemented: noteHubOK');
}

/** Go degradedReason ("" = healthy). */
export function degradedReason(core: CellCore): string {
  void core;
  throw new Error('unimplemented: degradedReason');
}

/** Go hubFailure: the error degrades the Cell (transport, 5xx, 401) — a typed refusal of one request does not. */
export function hubFailure(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: hubFailure');
}
