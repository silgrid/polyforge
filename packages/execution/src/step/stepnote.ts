// stepnote.ts — `pf step note`: a step's run notes of its own work item.
//
//	note.add  {kind, title, body?, evidence?}   a note: what the step chose, doubted or noticed
//	note.list {}                                the work item's notes
//	note.mark {id, state, reason?}              the wrap's mark on one of them
//
// The work item is the one the caller's step token names, never one the call names; the time is the call line's
// stamp in the capsule's call ledger (the host's clock): the args are decoded strictly, so a key naming either is
// refused. The write reaches AIHub's signed note routes on the Cell's machine key, where AIHub checks that this
// machine holds the work item's session. A note is made at once, not recorded pending: it stays when the dispatch
// fails or parks.
//
// Reach: step agents only (stepcall.ts), and only their own work item.

import { createHash } from 'node:crypto';
import { diagnosticString as quoted, type GoRawJSON } from '@polyforge/kernel';
import { stepArgs, trimSpace } from '../request.ts';
import { ERROR_CODES, type api, compact, runnotes } from '@polyforge/contract/host';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { stepHubRefusal } from './hub-data.ts';
import { startsOf } from '../guard/index.ts';
import type { StepCall } from './stepcall.ts';

interface AddArgs {
  kind?: string;
  title?: string;
  body?: string;
  evidence?: string;
}

/** The note's dedup: the dispatch and the note's text, so the same note re-sent after a lost answer is stored once. */
export function noteDedup(wi: string, step: string, round: number, spawn: number, a: Required<AddArgs>): string {
  return createHash('sha256').update(JSON.stringify([wi, step, round, spawn, a.kind, a.title, a.body, a.evidence])).digest('hex');
}

/** The refusal of an AIHub without the note routes, or one that does not answer (stepHubRefusal with note's words). */
function hubRefusal(err: unknown): never {
  stepHubRefusal(
    'note: the AIHub predates run notes (it has no note routes); nothing was stored',
    'the same note is stored once',
    err,
  );
}

export async function noteVerb(sc: StepCall, verb: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  const hub = sc.cell.hub;
  switch (verb) {
    case 'note.add': {
      const a = stepArgs(raw, { kind: 'string', title: 'string', body: 'string', evidence: 'string' }) as AddArgs;
      const kind = runnotes.kindOf(a.kind ?? '');
      if (kind === null) {
        return answerError(
          ERROR_CODES.ErrDaemonBadInput,
          `note: --kind ${quoted(a.kind ?? '')} is none of ${runnotes.KINDS.join(', ')} (or ${Object.keys(runnotes.KIND_ALIASES).join('、')})`,
        );
      }
      const title = trimSpace(a.title ?? '');
      if (title === '' || /[\r\n]/.test(title)) return answerError(ERROR_CODES.ErrDaemonBadInput, 'note: --title is one non-empty line');
      const text: Required<AddArgs> = { kind, title, body: a.body ?? '', evidence: a.evidence ?? '' };
      // A step a letter woke outside its turn is in no round.
      const round = sc.j.attempt && startsOf(sc.cell.guard.ledger(sc.j.wi), sc.j.step);
      const req: api.RunNoteAdd = {
        ...text,
        step: sc.j.step,
        round,
        spawn: sc.j.attempt,
        noted_at: sc.call.at,
        dedup: noteDedup(sc.j.wi, sc.j.step, round, sc.j.attempt, text),
      };
      const n = await hub.addNote(sc.j.wi, req).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify(n)));
    }
    case 'note.list': {
      stepArgs(raw, {});
      const l = await hub.workItemNotes(sc.j.wi).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify({
        notes: l.notes ?? null, tickets: l.tickets ?? null, next_cursor: l.next_cursor || undefined,
      })));
    }
    case 'note.mark': {
      const a = stepArgs(raw, { id: 'string', state: 'string', reason: 'string' }) as { id?: string; state?: string; reason?: string };
      const state = runnotes.markOf(a.state ?? '');
      if (state === null) {
        return answerError(
          ERROR_CODES.ErrDaemonBadInput,
          `note mark: --as ${quoted(a.state ?? '')} is none of ${runnotes.MARKS.join(', ')} (or ${Object.keys(runnotes.MARK_ALIASES).join('、')})`,
        );
      }
      const id = trimSpace(a.id ?? '');
      if (id === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'note mark: the note id is required (`pf step note list` shows them)');
      const n = await hub.markNote(sc.j.wi, id, { state, reason: a.reason ?? '' }).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify(n)));
    }
  }
  return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb ${quoted(verb)} (note.add, note.list, note.mark)`);
}
