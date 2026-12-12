// stepmark.ts — the current step on the hub: every step a driver starts on this Cell is written to the work item's
// reserved current_step attrs key ({step, since, machine, last?}), the daemon holding the session being its one writer
// (the hub checks the signing machine holds the session). last is how the step before it ended, seen on the same
// event log; the hub copies each mark into its attrs_written event, so the events replay the step history. Best
// effort: a failed write is a log line, never a step's failure — the capsule stays the authority; the mark only lets
// other hosts, the stall check and the history see where it is.
//
// Reach: none of its own — it rides the driver's event log; the write is the station's signed machine call, which no
// step agent holds.

import { GoRawJSON } from '../../../kernel/src/index.ts';
import { go, marshal, wistatus } from '../../../contract/index.ts';
import type { driver } from '@polyforge/pf-engine/seams';

/** The hub face the mark writes through (the Cell's signed AihubClient). */
export interface StepMarkHub {
  writeAttrs(id: string, req: { key: string; value: GoRawJSON }): Promise<unknown>;
}

/** How long a step waits for its mark before it goes on without it (the write itself is not cancelled). */
export const StepMarkWaitMs = 5_000;

/**
 * stepMarkLog: the driver's event log `log` with each step_started event also marked on the hub for machine, with the
 * last step ending this log saw for the work item since its previous mark; a failed mark goes to logLine. The append
 * waits for the mark (at most waitMs): a mark left running beside the step's own hub calls would hold one more
 * connection to the hub than the run needs.
 */
export function stepMarkLog(log: driver.EventLogger, hub: StepMarkHub, machine: () => string, logLine: (line: string) => void,
  now: () => Date = () => new Date(), waitMs: number = StepMarkWaitMs): driver.EventLogger {
  // A restarted driver starts with none: its first mark carries no last.
  const lasts = new Map<string, NonNullable<wistatus.CurrentStepMark['last']>>();
  const stamp = (): string => now().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return {
    async append(wi: string, kind: string, body?: unknown): Promise<void> {
      await log.append(wi, kind, body);
      if (wi === '') return;
      if (kind !== 'step_started') {
        const ended = stepEnding(kind, body);
        if (ended !== null) lasts.set(wi, { step: ended.step, outcome: ended.outcome, ended_at: stamp() });
        return;
      }
      const step = textOf(body, 'step');
      if (step === '') return;
      const value: wistatus.CurrentStepMark = { step, since: stamp(), machine: machine() };
      const last = lasts.get(wi);
      if (last !== undefined) {
        value.last = last;
        lasts.delete(wi);
      }
      const mark = hub.writeAttrs(wi, { key: wistatus.CurrentStepKey, value: new GoRawJSON(marshal(go.any, value)) }).then(() => {}, (err: unknown) => {
        logLine(`daemon: ${wi}: the current step ${step} was not marked at the hub (best effort): ${err instanceof Error ? err.message : String(err)}`);
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([mark, new Promise<void>((r) => { timer = setTimeout(r, waitMs); })]);
      clearTimeout(timer);
    },
  };
}

function textOf(body: unknown, key: string): string {
  const v = (body as Record<string, unknown> | null | undefined)?.[key];
  return typeof v === 'string' ? v : '';
}

/**
 * stepEnding: the step an event ends and how, or null for an event that ends none (a gate's FAIL verdict itself
 * ends nothing: the rewind or terminal event after it says how).
 */
export function stepEnding(kind: string, body: unknown): { step: string; outcome: wistatus.StepOutcome } | null {
  let step = '';
  let outcome: wistatus.StepOutcome;
  switch (kind) {
    case 'step_done':
      step = textOf(body, 'step');
      outcome = textOf(body, 'status') === 'fixup' ? 'fixup' : 'done';
      break;
    case 'owner_waived':
      step = textOf(body, 'gate');
      outcome = 'done';
      break;
    case 'step_failed':
      step = textOf(body, 'step');
      outcome = 'fail';
      break;
    case 'terminal':
      step = textOf(body, 'gate');
      outcome = 'fail';
      break;
    case 'rewind':
      step = textOf(body, 'gate');
      outcome = 'rewind';
      break;
    case 'owner_rewind':
      step = textOf(body, 'from');
      outcome = 'rewind';
      break;
    default:
      return null;
  }
  return step === '' ? null : { step, outcome };
}
