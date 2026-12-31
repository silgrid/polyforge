import { useSyncExternalStore } from 'react';
import { isRunID, randomUuid } from '@polyforge/contract';
import { project as replay, type LedgerEntry, type Run } from '@polyforge/execution/model';
import { connectionSnapshot } from '@polyforge/ui/kit/browser';
import { sendQueue } from '@polyforge/ui/session/model';
import { readButlers, runAsks, type ButlerPending } from './butler-client.ts';
import { readRun } from './run-client.ts';
import type { RunSnapshot } from './RunView.tsx';

type Place = { hub: string; project: string; wi: string; slug?: string };
export type Asking = ReturnType<typeof useAnswers>;

function askedIn({ ledger }: RunSnapshot, { hub, project, wi }: Place): ButlerPending[] {
  let run: Run | undefined, asked: LedgerEntry | undefined;
  for (const entry of ledger) {
    run = replay(wi, run, entry);
    if (run.status !== 'needs_owner') asked = undefined;
    else if (entry.change.kind === 'decision' && !entry.change.held) asked = entry;
  }
  if (asked?.change.kind !== 'decision') return [];
  const { question, options = [], target, why } = asked.change;
  const [title, ...rest] = (question ?? `返工已经到上限，还想退回 ${target}：${why}`).trim().split('\n'), body = rest.join('\n').trim();
  return [{ id: String(asked.seq), at: asked.at, title: title!, options, cell: hub, project, slug: wi, ...(body && { body }) }];
}

const newest = (asks: readonly ButlerPending[]) => asks.reduce<ButlerPending | undefined>((last, item) => last && last.at > item.at ? last : item, undefined);

async function askedNow(place: Place): Promise<readonly ButlerPending[]> {
  const { hub, project, wi, slug } = place;
  if (!isRunID(wi)) return runAsks((await readButlers()).rows, hub, project, [wi, slug]);
  const snapshot = await readRun(project, hub, wi);
  return snapshot ? askedIn(snapshot, place) : [];
}

export function useAnswers({ asks = [], snapshot, session, onAnswered, ...place }: Place & {
  asks?: readonly ButlerPending[]; snapshot?: RunSnapshot; session?: string; onAnswered?: () => void;
}) {
  const { wi } = place, outbox = sendQueue();
  const sending = useSyncExternalStore(outbox.subscribe, () => session !== undefined && outbox.list(session).length > 0);
  const open = !isRunID(wi) ? asks : snapshot ? askedIn(snapshot, place) : [], question = newest(open);
  async function pick(to: string, text: string) {
    if (newest(await askedNow(place))?.id !== question?.id) {
      onAnswered?.();
      throw new Error('问题已经换了，这句没有发出。');
    }
    outbox.add({ session: to, requestId: randomUuid(), text, images: [], kind: 'prompt', state: 'held', ...(connectionSnapshot().down && { queued: true }) });
  }
  const stopped = snapshot?.run.awaiting === 'owner';
  const slots = { asked: stopped || question !== undefined, placeholder: question ? '或者直接写你的回答…' : stopped ? '说一句就接着跑…' : undefined };
  return { wi, open, question, stopped, held: snapshot?.run.held, slots, sending, pick, onAnswered };
}
