// park.ts — the closed set of reasons a work item parks for, as the AIHub note of the park opens with them
// (`parked:<kind>: <reason>`, e.g. `parked:rework-exhausted: <reason>`), so the parks can be counted by kind without
// reading their prose. The single source is conformance/tables/park-kinds.json, and run-summary.schema.json's
// reason prefixes name these note forms; tests hold both to these constants. The kind of a parked capsule is read
// from its blocked reason and, for a step's own blocked hand-off, from the kind that hand-off named on the ledger.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { decode } from '../../../contract/index.ts';
import { lastHandoff } from './ended.ts';
import { StatusBlocked } from './handoff.ts';
import { read as readLedger } from './ledger.ts';

/** opens the blocked reason of a step's own `blocked` hand-off */
export const StepBlockedPrefix = 'step blocked: ';
/** opens the blocked reason of a park on a spent rework budget */
export const ReworkExhaustedPrefix = 'rework exhausted: ';

/** a decision only a person can take (a question with no safe default) */
export const ParkQuestion = 'question';
/** the lane's rework budget is spent */
export const ParkReworkExhausted = 'rework-exhausted';
/** a planned human checkpoint: a person merges, or looks at a deliverable */
export const ParkHumanGate = 'human-gate';
/** loosening a gate, or passing a red nobody can place, needs a person's approval */
export const ParkApproval = 'approval';
/** the machine, a tool or an outside service, still failing after the retries */
export const ParkEnv = 'env';
/** the engine's own park: supervision, a failed write, a contract mismatch, a claim that never started */
export const ParkEngine = 'engine';

export const ParkKinds: readonly string[] = Object.freeze([ParkQuestion, ParkReworkExhausted, ParkHumanGate, ParkApproval, ParkEnv, ParkEngine]);

/** The kinds a step names with `pf step handoff --status blocked --park <kind>`. */
export const StepParkKinds: readonly string[] = Object.freeze([ParkQuestion, ParkHumanGate, ParkApproval, ParkEnv]);

/** A blocked hand-off that names no kind parks for the machine, the meaning `blocked` always had. */
export const DefaultStepPark = ParkEnv;

export const ParkNotePrefix = 'parked:';

/** Whether kind is one a step may name. */
export function isStepParkKind(kind: string): boolean {
  return StepParkKinds.includes(kind);
}

/** The park's AIHub note: the kind first, then the reason; a note already carrying a kind keeps it. */
export function parkNote(kind: string, note: string): string {
  if (note.startsWith(ParkNotePrefix)) return note;
  return `${ParkNotePrefix}${kind}: ${note}`;
}

/** The park kind of the capsule's blocked workflow; '' when execution.json is unreadable or not blocked. */
export async function parkKindOf(capsuleDir: string): Promise<string> {
  let ex: capsule.Execution | null | undefined;
  try {
    ex = decode(capsule.Execution, await readFile(join(capsuleDir, capsule.ExecutionJSON), 'utf8'));
  } catch {
    return '';
  }
  if (!ex || ex.workflow_status !== capsule.WorkflowStatusBlocked) return '';
  const reason = ex.blocked_reason ?? '';
  if (reason.startsWith(ReworkExhaustedPrefix)) return ParkReworkExhausted;
  if (!reason.startsWith(StepBlockedPrefix)) return ParkEngine;
  try {
    const h = lastHandoff(await readLedger(capsuleDir), ex.current_step ?? '');
    if (h?.handoff?.status === StatusBlocked && (h.handoff.park ?? '') !== '') return h.handoff.park!;
  } catch {
    // an unreadable ledger still parks: the step's blocked hand-off is the machine's by default
  }
  return DefaultStepPark;
}
