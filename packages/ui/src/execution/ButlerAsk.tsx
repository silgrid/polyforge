import { useEffect, useRef, useState } from 'react';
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
const clockTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

/**
 * One question the butler put to the owner (「待你确认」): its options — the recommended one first — a free reply, or
 * 已读; the first line of its text is its title. An answered one is one line, the owner's words. `alone`: the ticket has no conversation to
 * answer in, so a question with options takes written words here too. `inline`: it stands in the conversation, whose
 * composer takes the written words; 已读 is left out while the ticket is `stopped`, which reading alone does not end.
 */
export function ButlerAsk({ item, answered, onAnswer, onSpeak, alone = false, inline, stepLabel }: {
  item: ButlerPending; answered?: string; onAnswer: (option: { id: string; label: string }) => Promise<void>;
  onSpeak?: () => void; alone?: boolean; inline?: { stopped: boolean }; stepLabel?: (name: string) => string;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const [text, draft] = useState('');
  const submit = async (option: { id: string; label: string }) => {
    setState({ busy: true });
    try { await onAnswer(option); setState({}); } catch (error) {
      setState({ error: errorText(error) });
      const settled = () => setState({});
      void (error as { until?: Promise<unknown> }).until?.then(settled, settled);
    }
  };
  const label = stepLabel ?? ((name: string) => name);
  const tag = ['待你确认', clockTime.format(new Date(item.at)), item.slug, item.step && `${label(item.step)} 步`].filter(Boolean).join(' · ');
  const reply = answered, [title, ...rest] = item.title.split('\n');
  const body = [...rest, ...(item.body ? [item.body] : [])].join('\n').trim();
  const options = item.options.toSorted((a, b) => Number(b.recommended ?? false) - Number(a.recommended ?? false));
  const box = useRef<HTMLElement>(null);
  // Its button is gone once it is answered; the focus stays with the question.
  useEffect(() => { if (inline && reply !== undefined && document.activeElement === document.body) box.current?.focus({ preventScroll: true }); },
    [reply]); // eslint-disable-line react-hooks/exhaustive-deps
  return <article ref={box} className="butler-ask" data-inline={inline ? '' : undefined} data-done={reply !== undefined || undefined} data-ask-id={answered === undefined ? item.id : undefined}
    tabIndex={inline || answered === undefined ? -1 : undefined} aria-label={`${reply === undefined ? '待你确认' : '已回答'}：${title}`}>
    {reply !== undefined ? <p title={reply}>已回答：{reply}</p> : <>
      {!inline && <small className="butler-tag">{tag}</small>}
      <h4>{title}</h4>
      {body && <p className="butler-ask-body">{body}</p>}
      <div className="butler-ask-options">
        {options.map(option => <button type="button" key={option.id} className="shell-button" data-recommended={option.recommended || undefined}
          disabled={state.busy} onClick={() => void submit(option)}>{option.recommended ? `按建议：${option.label}` : option.label}</button>)}
        {(alone || (!inline && !item.options.length)) && <>
          <textarea aria-label="答复" value={text} onChange={e => draft(e.target.value)} />
          <button type="button" className="shell-button" disabled={!text.trim() || state.busy}
            onClick={() => void submit({ id: text.trim(), label: text.trim() })}>答复</button>
        </>}
        {!item.options.length && !inline?.stopped && <button type="button" className="shell-button" disabled={state.busy}
          onClick={() => void submit({ id: '', label: '已读' })}>已读</button>}
        {onSpeak && (!inline || item.options.length > 0) && <button type="button" className="shell-button" onClick={onSpeak}>我来说</button>}
      </div>
      {state.error && <p className="run-error" role="alert">{state.error}</p>}
    </>}
  </article>;
}
