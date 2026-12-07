// stepmark.ts — the current step on the hub: every step a driver starts on this Cell is written to the work item's
// reserved current_step attrs key ({step, since, machine}), the daemon holding the session being its one writer (the
// hub checks the signing machine holds the session). Best effort: a failed write is a log line, never a step's
// failure — the capsule stays the authority; the mark only lets other hosts and the stall check see where it is.
//
// Reach: none of its own — it rides the driver's event log; the write is the station's signed machine call, which no
// step agent holds.

import { GoRawJSON, go, marshal, wistatus } from '@polyforge/pf-core/contract';
import type { driver } from '@polyforge/pf-engine/seams';

/** The hub face the mark writes through (the Cell's signed AihubClient). */
export interface StepMarkHub {
  writeAttrs(id: string, req: { key: string; value: GoRawJSON }): Promise<unknown>;
}

/**
 * stepMarkLog: the driver's event log `log` with each step_started event also marked on the hub for machine; a
 * failed mark goes to logLine.
 */
export function stepMarkLog(log: driver.EventLogger, hub: StepMarkHub, machine: () => string, logLine: (line: string) => void,
  now: () => Date = () => new Date()): driver.EventLogger {
  return {
    async append(wi: string, kind: string, body?: unknown): Promise<void> {
      await log.append(wi, kind, body);
      if (kind !== 'step_started' || wi === '') return;
      const step = typeof (body as { step?: unknown } | null)?.step === 'string' ? (body as { step: string }).step : '';
      if (step === '') return;
      const value = { step, since: now().toISOString().replace(/\.\d{3}Z$/, 'Z'), machine: machine() };
      void hub.writeAttrs(wi, { key: wistatus.CurrentStepKey, value: new GoRawJSON(marshal(go.any, value)) }).catch((err: unknown) => {
        logLine(`daemon: ${wi}: the current step ${step} was not marked at the hub (best effort): ${err instanceof Error ? err.message : String(err)}`);
      });
    },
  };
}
