import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, isRunID, runnerName } from '@polyforge/contract';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/models';
import { markRead, type ButlerPending } from './butler-client.ts';
import type { Asking } from './useAnswers.ts';

export type WorkLabels = {
  stepLabel: (name: string) => string;
  workStatus: (props: { value: string; wi?: string }) => ReactNode;
  candidateLabel: (value: string, catalogs?: SettingsHarnessCatalogs) => string;
};

export function ButlerAsk({ item, busy, note, onPick, onRead }: {
  item: ButlerPending; busy?: boolean; note?: string; onPick?: (text: string) => Promise<void>; onRead?: () => Promise<unknown>;
}) {
  const title = useId();
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const act = async (run: () => Promise<unknown>) => {
    setState({ busy: true });
    try { await run(); setState({}); } catch (error) { setState({ error: errorText(error) }); }
  };
  const options = item.options.toSorted((a, b) => Number(b.recommended ?? false) - Number(a.recommended ?? false));
  return <article className="butler-ask" data-ask-id={item.id} aria-label={`待你确认：${item.title}`}>
    <h4 id={title}>{item.title}</h4>
    {item.body && <p className="butler-ask-body">{item.body}</p>}
    <div className="butler-ask-options" role="group" aria-labelledby={title}>
      {onPick && options.map(option => <button type="button" key={option.id} className="shell-button" data-tap data-recommended={option.recommended || undefined}
        disabled={busy || state.busy} onClick={() => void act(() => onPick(option.label))}>{option.recommended ? `按建议：${option.label}` : option.label}</button>)}
      {onRead && !options.length && <button type="button" className="shell-button" data-tap disabled={state.busy} onClick={() => void act(onRead)}>已读</button>}
    </div>
    {note && <p className="run-muted">{note}</p>}
    {state.error && <p className="run-error" role="alert">{state.error}</p>}
  </article>;
}

export function Asks({ asking, session }: { asking: Asking; session?: string }) {
  const { wi, open, question, stopped, held, sending, pick, onAnswered } = asking;
  if (!open.length && (!stopped || held)) return null;
  return <div className="run-asks" data-slide="asks" role="region" aria-label="等你答复">
    {open.map(item => <ButlerAsk key={item.id} item={item} busy={sending}
      note={!session ? `要到跑它的那台主机上，对${runnerName(wi)}说。` : item === question ? undefined : '先答下面最新的一条。'}
      onPick={session && item === question ? text => pick(session, text) : undefined}
      onRead={isRunID(wi) || stopped ? undefined : () => markRead(item.id).finally(onAnswered)} />)}
    {!open.length && <p className="run-conv-stopped">停着等你。{session && `告诉${runnerName(wi)}怎么做，它就接着跑。`}</p>}
  </div>;
}
