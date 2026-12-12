// wrapping.ts — the lane's wrap step runs while the work item wraps up: before its dispatch the hub is told so (the
// session end `wrapping`, which keeps the session and repeats as the same verdict), so a redispatch, a restart or
// another machine's re-claim marks it again. A hub that will not take it parks the work item with the reason rather
// than run the wrap with the work item still showing running.

import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { currentSpawnN } from '../loop/index.ts';
import { TransBlocked, emit, transition, type DriverCore } from '../state/index.ts';
import { abortableSleep } from '@polyforge/pf-core/wait';

/** Attempts of a transient failure before the wrap parks (a typed refusal parks at once). */
const WrappingAttempts = 3;
const WrappingRetryMs = 2_000;

/**
 * enterWrapping: for the lane's wrap step, the hub told the work item wraps up; answers true when the work item
 * was parked instead (the caller re-plans, and plan stops), false when the step may dispatch. A driver without the
 * seam (tests, an embedded driver) and any other step answer false at once.
 */
export async function enterWrapping(d: DriverCore, signal: AbortSignal, stepID: string): Promise<boolean> {
  const mark = d.cfg.enterWrapping ?? null;
  if (mark === null || !d.workflow.isWrap(stepID)) return false;
  let last: unknown = null;
  for (let i = 0; i < WrappingAttempts; i++) {
    try {
      await mark();
      return false;
    } catch (err) {
      if (signal.aborted) throw err;
      last = err;
      const code = asPfError(err)?.code ?? '';
      if (/^[A-Z]+-4\d\d$/.test(code)) break;
      if (i === WrappingAttempts - 1) break;
      if (d.cfg.sleep) await d.cfg.sleep(signal, WrappingRetryMs);
      else {
        await abortableSleep(WrappingRetryMs, signal).catch(() => {
          throw err;
        });
      }
    }
  }
  const reason = `step ${stepID} could not mark the work item wrapping up: ${errorText(last)}; fix the cause, then resume the work item (\`pf answer ${d.wi.id}\`)`;
  await transition(d, { kind: TransBlocked, stepID, reason, spawnN: currentSpawnN(d) });
  await emit(d, 'blocked', { step: stepID, reason, report: false });
  return true;
}
