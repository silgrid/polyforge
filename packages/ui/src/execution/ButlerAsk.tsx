import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { ReactNode } from 'react';
import type { ButlerPending } from './butler-client.ts';

/**
 * The work-item display vocabulary (ui/workitem's labels: stepLabel, WorkStatus, candidateLabel), injected by the
 * desktop's composition layer. ui-execution cannot depend on ui-workitem, so the panels that show a work item's steps
 * and status receive the words and the badge as props (arch.tsv).
 */
export type WorkLabels = {
  stepLabel: (name: string) => string;
  workStatus: (props: { value: string }) => ReactNode;
  candidateLabel: (value: string, catalogs?: SettingsHarnessCatalogs) => string;
};

/** The clock of the panels' time stamps, 14:03. */
export const clockTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

/** Where a question is answered: the Cell, project and ask id of the butler's card. */
export type AskJump = { cell: string; project: string; askId: string };

/**
 * One question the butler put to the owner (「待你确认」): its options — the recommended one first — a free reply, or
 * 已读; answered questions stay on screen greyed with the owner's words. Only the 运行态 panel's butler area answers it.
 */
export function ButlerAsk({ item, answered, onAnswer, onSpeak, stepLabel }: {
  item: ButlerPending; answered?: string; onAnswer: (option: { id: string; label: string }) => Promise<void>;
  onSpeak?: () => void; stepLabel?: (name: string) => string;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const [text, draft] = useState('');
  const submit = async (option: { id: string; label: string }) => {
    setState({ busy: true });
    try { await onAnswer(option); setState({}); } catch (error) { setState({ error: errorText(error) }); }
  };
  const label = stepLabel ?? ((name: string) => name);
  const tag = ['待你确认', clockTime.format(new Date(item.at)), item.slug, item.step && `${label(item.step)} 步`].filter(Boolean).join(' · ');
  const reply = answered;
  return <article className="butler-ask" data-done={reply !== undefined || undefined} data-ask-id={answered === undefined ? item.id : undefined}
    tabIndex={answered === undefined ? -1 : undefined} aria-label={`待你确认：${item.title}`}>
    <small className="butler-tag">{answered !== undefined ? `已回答 · ${clockTime.format(new Date(item.at))}` : tag}</small>
    <h4>{item.title}</h4>
    {reply !== undefined ? <p>→ 你：{reply}</p> : <>
      {item.body && <p className="butler-ask-body">{item.body}</p>}
      <div className="butler-ask-options">
        {item.options.map(option => <button type="button" key={option.id} className="shell-button" data-recommended={option.recommended || undefined}
          disabled={state.busy} onClick={() => void submit(option)}>{option.recommended ? `按建议：${option.label}` : option.label}</button>)}
        {!item.options.length && <>
          <textarea aria-label="答复" value={text} onChange={e => draft(e.target.value)} />
          <button type="button" className="shell-button" disabled={!text.trim() || state.busy}
            onClick={() => void submit({ id: text.trim(), label: text.trim() })}>答复</button>
          <button type="button" className="shell-button" disabled={state.busy}
            onClick={() => void submit({ id: '', label: '已读' })}>已读</button>
        </>}
        {onSpeak && <button type="button" className="shell-button" onClick={onSpeak}>我来说</button>}
      </div>
      {state.error && <p className="run-error" role="alert">{state.error}</p>}
    </>}
  </article>;
}

/** A question shown outside the butler area: its title and the jump to the card where it is answered. */
export function ButlerAskJump({ asks, onJump }: { asks: readonly ButlerPending[]; onJump?: (target: AskJump) => void }) {
  return <div className="run-ask-jumps">
    {asks.map(item => <p key={item.id} className="run-ask-jump">
      <span className="run-ask-jump-title">{item.title}</span>
      <button type="button" className="shell-button" disabled={!onJump}
        onClick={() => onJump?.({ cell: item.cell, project: item.project, askId: item.id })}>待你确认 · 去管家处回答</button>
    </p>)}
  </div>;
}
