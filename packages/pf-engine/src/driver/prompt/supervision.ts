// supervision.ts — Go: internal/polyforge/driver/supervision.go, the parts lane D2b took over (polyforge#286 dev.29
// D2b): ExitedError (:298-335) — the error the spawn adapter's run rejects with when the step process exited
// without a hand-off, which the driver loop (D2c) classifies — and the finalLook face (:868) the adapter's run
// implements. Everything else in supervision.go is D2a's (the failure decision) or D2c's (the loop's supervision).

import type { driver } from '../../seams/index.ts';
import { StderrIncompleteNote, StdoutIncompleteNote } from '../../../../session/src/spawn/index.ts';

/** The fields of an ExitedError (its constructor's argument; absent = Go's zero value). */
export interface ExitedErrorInit {
  step?: string;
  spawnN?: number;
  exitCode?: number;
  signal?: string;
  /** stderr tail / last reported error */
  lastError?: string;
  /** the last signal was "turn ended with an error" */
  turnError?: boolean;
  /** the last signal was a normally ended turn (no error) */
  turnOK?: boolean;
  /** the stderr tail was read before its copy caught up with the exit (recorded in the text, never classified) */
  stderrIncomplete?: boolean;
  /** the exit was read before the stdout reader caught up with it (recorded in the text, never classified) */
  stdoutIncomplete?: boolean;
}

/**
 * ExitedError is a run's rejection when the step process exited without a hand-off: the raw material of the
 * driver's own exited_without_result classification. `message` is Go's Error() text, fixed at construction (the
 * fields are read-only).
 */
export class ExitedError extends Error {
  readonly step: string;
  readonly spawnN: number;
  readonly exitCode: number;
  readonly signal: string;
  readonly lastError: string;
  readonly turnError: boolean;
  readonly turnOK: boolean;
  readonly stderrIncomplete: boolean;
  readonly stdoutIncomplete: boolean;

  constructor(init: ExitedErrorInit) {
    super(exitedText(init));
    this.name = 'ExitedError';
    this.step = init.step ?? '';
    this.spawnN = init.spawnN ?? 0;
    this.exitCode = init.exitCode ?? 0;
    this.signal = init.signal ?? '';
    this.lastError = init.lastError ?? '';
    this.turnError = init.turnError ?? false;
    this.turnOK = init.turnOK ?? false;
    this.stderrIncomplete = init.stderrIncomplete ?? false;
    this.stdoutIncomplete = init.stdoutIncomplete ?? false;
  }
}

/** Go: (*ExitedError).Error. */
function exitedText(e: ExitedErrorInit): string {
  let msg = `driver: step ${e.step ?? ''} spawn ${e.spawnN ?? 0} exited without a result (code ${e.exitCode ?? 0}`;
  if (e.signal) msg += ', ' + e.signal;
  msg += ')';
  if (e.lastError) msg += ': ' + e.lastError;
  if (e.stderrIncomplete) msg += ' [' + StderrIncompleteNote + ']';
  if (e.stdoutIncomplete) msg += ' [' + StdoutIncompleteNote + ']';
  return msg;
}

/**
 * FinalLookRun is the face of a StepRun the verdict path takes one last look through (Go supervision.go:868, the
 * unexported finalLook interface): a hand-off already recorded at verdict time is a delivery, not a death. null =
 * none recorded.
 */
export interface FinalLookRun {
  finalLook(): Promise<driver.StepResult | null>;
}
