// waive.ts — Go: internal/polyforge/driver/waive.go (polyforge#286 dev.29 D2a). A gate's FAIL the owner waived (the
// gate hands off `waive --per-owner <at>` on a `waivable: true` gate; intent.ts routes it here). No rewind, no
// charge: the gate is accepted on the waiver and the workflow continues with the next step — except the
// workflow's last agent step (the delivery), which cannot be skipped and runs again in place.

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import type { DriverCore } from './core.ts';
import { stamp } from './driver.ts';
import { closeGateRoundLocked, nextAttemptSeq, type AppliedInfo } from './transition.ts';

/** marks the accepted attempt of a gate the owner's waiver accepted */
export const waivedAcceptDetail = "the owner waived the FAIL verdict's findings";

/**
 * Go: applyWaiveLocked — the owner's waiver of the gate's FAIL verdict (out is the verdict): the gate done on the
 * waiver, or re-run in place when it is the workflow's last agent step.
 */
export function applyWaiveLocked(
  d: DriverCore,
  gate: string,
  st: capsule.Step,
  out: Record<string, unknown>,
  replyAt: string,
  by: string,
  info: AppliedInfo,
): void {
  if (d.workflow.lastAgentStep(gate)) {
    closeGateRoundLocked(d, gate, out, "the owner waived the FAIL verdict's findings; " + gate + ' re-runs');
  } else {
    acceptWaivedGateLocked(d, st);
  }
  info.extra.push({ kind: 'owner_waived', body: { spawn_n: d.spawnN, step: gate, gate, reply_at: replyAt, by } });
}

/** Go: acceptWaivedGateLocked — the gate done, its accepted attempt marked as the waiver's. */
export function acceptWaivedGateLocked(d: DriverCore, st: capsule.Step): void {
  st.status = capsule.StepDone;
  st.attempts = [
    ...(st.attempts ?? []),
    {
      cause: 'accepted',
      attempt_seq: nextAttemptSeq(st),
      started_at: st.step_started_at ?? '',
      archived_at: stamp(d),
      detail: waivedAcceptDetail,
    },
  ];
}

/**
 * Go: stampAfter — a after b for two RFC3339Nano stamps (the lexicographic order is not the time order once
 * trailing zeros are trimmed); an unparsable stamp falls back to the string order.
 */
export function stampAfter(a: string, b: string): boolean {
  const ta = gostd.parseRFC3339Nano(a);
  const tb = gostd.parseRFC3339Nano(b);
  if (ta === null || tb === null) return compareBytes(a, b) > 0;
  return ta > tb;
}

/** Go's string comparison (UTF-8 byte order = code point order). */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
