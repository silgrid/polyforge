import { useCallback, type ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { TicketWordsContext } from '@polyforge/ui/session/pane';
import { Asks, type WorkLabels } from './ButlerAsk.tsx';
import { runAsks, type ButlerRow } from './butler-client.ts';
import { useRun } from './LivePanels.tsx';
import { readRun } from './run-client.ts';
import { useTicketWords, type ButlerSessionSlots } from './RunView.tsx';
import { useAnswers } from './useAnswers.ts';

export function RunTalk({ session, slug, butlers, labels, onAnswered, children }: {
  session: Session; slug?: string; butlers?: readonly ButlerRow[]; labels: WorkLabels; onAnswered: () => void; children: (slots: ButlerSessionSlots) => ReactNode;
}) {
  const { hub, project, wi } = session.run!;
  const { snapshot } = useRun(hub, wi, useCallback((at, id, signal) => readRun(project, at, id, signal), [project]), session.id);
  const asking = useAnswers({ hub, project, wi, slug, asks: runAsks(butlers, hub, project, [wi, slug]), snapshot, session: session.id, onAnswered });
  return <TicketWordsContext value={useTicketWords(snapshot, session.title, labels)}>
    {children({ ...asking.slots, beforeComposer: <Asks asking={asking} session={session.id} /> })}</TicketWordsContext>;
}
