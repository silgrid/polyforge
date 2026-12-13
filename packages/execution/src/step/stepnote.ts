// stepnote.ts — `pf step note`: a step's run notes of its own work item.
//
//	note.add  {kind, title, body?, evidence?}   a note: what the step chose, doubted or noticed
//	note.list {}                                the work item's notes
//	note.mark {id, state, reason?}              the wrap's mark on one of them
//
// The work item is the one the caller's step token names, never one the call names; the time is the call line's
// stamp in the capsule's call ledger (the host's clock): an args key naming either is refused, so a step cannot
// write another work item's notes nor date its own. The write reaches AIHub's signed note routes on the Cell's
// machine key, where AIHub checks that this machine holds the work item's session. A note is made at once, not
// recorded pending: it stays when the dispatch fails or parks.
//
// Reach: step agents only (stepcall.ts), and only their own work item.

import { createHash } from 'node:crypto';
import { diagnosticString as quoted } from '@polyforge/kernel';
import { stepInput, trimSpace } from '../request.ts';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, type api, compact, runnotes } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { stepRound, type StepCall } from './stepcall.ts';
import type { StepHub } from './types.ts';

interface AddArgs {
  kind?: string;
  title?: string;
  body?: string;
  evidence?: string;
}

/** The keys a note call may not carry: the work item and the time are the host's. */
const hostOwned = ['wi', 'work_item', 'work_item_id', 'noted_at', 'at', 'time'];

function refuseHostOwned(raw: GoRawJSON | undefined): void {
  let v: unknown;
  try {
    v = JSON.parse(raw?.text || '{}');
  } catch {
    return; // stepInput names the defect
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return;
  for (const k of hostOwned) {
    if (Object.hasOwn(v, k)) {
      throw new PfError(
        ERROR_CODES.ErrDaemonBadInput,
        `note: ${quoted(k)} is not yours to give — a note is of your own work item, stamped with the host's time`,
      );
    }
  }
}

function hubOf(sc: StepCall): StepHub {
  if (sc.cell.hub === null) throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, 'note: this Cell has no AIHub configured');
  return sc.cell.hub;
}

/**
 * An AIHub without the note routes answers the router's 404, and an unreachable one no answer: both are said as
 * such (the second worth a retry), not as a bare not-found or an internal error.
 */
function hubRefusal(err: unknown): never {
  if (err instanceof AihubError && err.code === 'HTTP-404') {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, 'note: the AIHub predates run notes (it has no note routes); nothing was stored', undefined, { cause: err });
  }
  if (err instanceof AihubTransportError) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `note: the AIHub did not answer (${err.message}); run the same command again later — the same note is stored once`, undefined, { cause: err });
  }
  throw err;
}

/** The note's dedup: the dispatch and the note's text, so the same note re-sent after a lost answer is stored once. */
export function noteDedup(wi: string, step: string, round: number, spawn: number, a: Required<AddArgs>): string {
  return createHash('sha256').update(JSON.stringify([wi, step, round, spawn, a.kind, a.title, a.body, a.evidence])).digest('hex');
}

function noteRow(n: api.RunNote): api.RunNote {
  return {
    id: n.id ?? '', work_item_id: n.work_item_id ?? '', slug: n.slug ?? '', kind: n.kind ?? '', title: n.title ?? '',
    body: n.body ?? '', evidence: n.evidence ?? '', step: n.step ?? '', round: n.round ?? 0, spawn: n.spawn ?? 0,
    machine_id: n.machine_id ?? '', noted_at: n.noted_at ?? '', created_at: n.created_at ?? '', state: n.state ?? '',
    mark_reason: n.mark_reason || undefined, marked_at: n.marked_at || undefined,
  };
}

export async function noteVerb(sc: StepCall, verb: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  refuseHostOwned(raw);
  const hub = hubOf(sc);
  switch (verb) {
    case 'note.add': {
      const a = stepInput(raw, ['kind', 'title', 'body', 'evidence']);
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
      const round = stepRound(sc.ex, sc.j.step);
      const req: api.RunNoteAdd = {
        ...text,
        step: sc.j.step,
        round,
        spawn: sc.j.attempt,
        noted_at: sc.call.at,
        dedup: noteDedup(sc.j.wi, sc.j.step, round, sc.j.attempt, text),
      };
      const n = await hub.addNote(sc.j.wi, req).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify(noteRow(n))));
    }
    case 'note.list': {
      stepInput(raw, []);
      const l = await hub.workItemNotes(sc.j.wi).catch(hubRefusal);
      const tickets = l.tickets?.map(t => ({
        id: t.id ?? '', slug: t.slug ?? '', goal: t.goal ?? '', status: t.status ?? '',
        milestone: t.milestone || undefined, reporter: t.reporter ?? '',
      })) ?? null;
      return answerJSON(200, compact(JSON.stringify({
        notes: l.notes?.map(noteRow) ?? null, tickets, next_cursor: l.next_cursor || undefined,
      })));
    }
    case 'note.mark': {
      const a = stepInput(raw, ['id', 'state', 'reason']);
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
      return answerJSON(200, compact(JSON.stringify(noteRow(n))));
    }
  }
  return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb ${quoted(verb)} (note.add, note.list, note.mark)`);
}
