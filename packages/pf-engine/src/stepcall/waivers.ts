// Go: internal/polyforge/stepcall/waivers.go (polyforge#286 dev.29 D3a).
//
// The owner waivers of a work item's run, read from the ledger (workflow
// contract 4, design #483 §5.3). A waiver is an accepted `pf step handoff
// --status waive --per-owner <at>` of a waivable gate: the daemon checked,
// when it accepted the hand-off, that the cited owner message is on the ask
// record. The wrap writes every one into the work item's attrs.waivers — the
// owner's words verbatim, the agent's reading, the times — for every lane; a
// later lane reads them there. The daemon writes the record, never a step.

import { go, type GoType } from '@polyforge/pf-core/contract';
import { AskKindMessage, AskKindReply, type AskLine, type GoInt } from '@polyforge/pf-core/capsule';
import { goQuote } from '@polyforge/pf-core/gostd';
import { StatusWaive, VerbHandoff } from './handoff.ts';
import { OutcomeOK, KindResult, type Line } from './ledger.ts';

/** One owner waiver as attrs.waivers carries it. */
export interface Waiver {
  /** the waived gate, its round and the dispatch that handed the waiver off */
  gate: string;
  round?: GoInt;
  spawn_n?: GoInt;
  /** the cited owner message verbatim, who wrote it and its stamp on the ask record */
  owner_words: string;
  owner_by?: string;
  owner_message_at: string;
  /** the agent's one-line reading (`--reason`) */
  agent_reason?: string;
  /** when the daemon accepted the hand-off */
  waived_at: string;
}
export const Waiver: GoType<Waiver> = go.struct('stepcall.Waiver', () => [
  go.field('gate', go.string),
  go.field('round', go.int, 'omitempty'),
  go.field('spawn_n', go.int, 'omitempty'),
  go.field('owner_words', go.string),
  go.field('owner_by', go.string, 'omitempty'),
  go.field('owner_message_at', go.string),
  go.field('agent_reason', go.string, 'omitempty'),
  go.field('waived_at', go.string),
]);

/**
 * Every waiver of the run in hand-off order: each accepted `waive` hand-off
 * on the ledger with the owner message it cites from the ask record. A cited
 * message the record does not hold throws — the waiver exists, its words
 * cannot be carried, and the caller must not wrap without them.
 */
export function waivers(lines: readonly Line[], asks: readonly AskLine[]): Waiver[] {
  const byAt = new Map<string, AskLine>();
  for (const a of asks) {
    if (a.kind === AskKindReply || a.kind === AskKindMessage) byAt.set(a.at ?? '', a);
  }
  const out: Waiver[] = [];
  for (const l of lines) {
    if (l.kind !== KindResult || l.verb !== VerbHandoff || l.outcome !== OutcomeOK || !l.handoff || l.handoff.status !== StatusWaive) continue;
    const per = l.handoff.per_owner ?? '';
    const msg = byAt.get(per);
    if (!msg) {
      throw new Error(`the waiver of ${l.step ?? ''} (dispatch ${String(l.spawn ?? 0)}) cites owner message ${goQuote(per)}, which the ask record does not hold`);
    }
    out.push({
      gate: l.step ?? '',
      round: l.round ?? 0,
      spawn_n: l.spawn ?? 0,
      owner_words: msg.text ?? '',
      owner_by: msg.by ?? '',
      owner_message_at: msg.at ?? '',
      agent_reason: l.handoff.reason ?? '',
      waived_at: l.at ?? '',
    });
  }
  return out;
}
