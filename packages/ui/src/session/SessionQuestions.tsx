import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Answer, AskedQuestion } from '@polyforge/contract';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import './session-questions.css';

type Reply = { picked: string[]; own: boolean; text: string };
type Draft = { at: number; replies: Reply[] };

// By request: a reconnect takes the card away and brings it back.
const drafts = new Map<string, Draft>();

const answerOf = ({ picked, own, text }: Reply) => [...picked, ...(own && text.trim() ? [text.trim()] : [])].join(', ');

export function SessionQuestions({ id, titleId, questions, onAnswer }: {
  id: string; titleId: string; questions: AskedQuestion[]; onAnswer: (answer: Answer) => void;
}) {
  const [{ at, replies }, setDraft] = useState<Draft>(() => drafts.get(id) ?? { at: 0, replies: questions.map(() => ({ picked: [], own: false, text: '' })) });
  const tabs = useRef<HTMLDivElement>(null);
  const typing = useRef(false);
  const alone = questions.length === 1;
  const save = (draft: Draft) => { drafts.set(id, draft); setDraft(draft); };
  const open = (next: number, rows = replies) => {
    typing.current = false;
    save({ at: next, replies: rows });
    tabs.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
  const left = (rows: Reply[]) => rows.findIndex((row, index) => index !== at && !answerOf(row));
  const change = (reply: Partial<Reply>, advance = false) => {
    const rows = replies.map((row, index) => index === at ? { ...row, ...reply } : row);
    const next = advance ? left(rows) : -1;
    if (next < 0) save({ at, replies: rows });
    else open(next, rows);
  };
  const pick = (question: AskedQuestion, label: string) => {
    if (question.multiSelect) {
      const { picked } = replies[at]!;
      const chosen = picked.includes(label) ? picked.filter(item => item !== label) : [...picked, label];
      change({ picked: question.options.map(option => option.label).filter(item => chosen.includes(item)) });
    } else if (alone) onAnswer({ answers: [label] });
    else change({ picked: [label], own: false }, true);
  };
  const next = left(replies);
  const answered = Boolean(answerOf(replies[at]!));
  useEffect(() => { tabs.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [at, answered]);
  const go = () => next < 0 ? onAnswer({ answers: replies.map(answerOf) }) : open(next);
  const arrow = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (step) open((at + step + questions.length) % questions.length);
  };

  const asked = questions[at]!, { own, text } = replies[at]!;
  const choice = ({ multiSelect }: AskedQuestion, on: boolean) => multiSelect ? { role: 'checkbox', 'aria-checked': on } : { 'aria-pressed': on };
  const mark = ({ multiSelect }: AskedQuestion, number: number, on: boolean) => <i aria-hidden="true">{multiSelect ? on && <SessionIcon name="check" /> : number}</i>;

  return <div className="session-questions">
    {!alone && <div ref={tabs} className="session-question-tabs" role="tablist" aria-label="问题" onKeyDown={arrow}>
      {questions.map(({ header }, index) => <button key={index} type="button" role="tab" data-tap aria-selected={index === at} tabIndex={index === at ? 0 : -1}
        onClick={() => open(index)}>{answerOf(replies[index]!) && <><SessionIcon name="check" /><span className="session-sr-only">已答 </span></>}{header ?? `问题 ${index + 1}`}</button>)}
    </div>}
    <div className="session-question-panels">{questions.map((question, index) => <div key={index} role={alone ? undefined : 'tabpanel'} data-shown={index === at || undefined}>
      <p className="session-dialog-title" id={index === at ? titleId : undefined}>{alone && question.header ? `${question.header}: ` : ''}{question.question}
        {question.multiSelect && <small>可多选</small>}</p>
      {question.options.map(({ label, description }, number) => {
        const on = replies[index]!.picked.includes(label);
        return <button key={number} type="button" className="session-dialog-option" {...choice(question, on)} onClick={() => pick(question, label)}>
          {mark(question, number + 1, on)}<span>{label}{description && <small>{description}</small>}</span></button>;
      })}
    </div>)}</div>
    <div className="session-dialog-last">
      <div key={at} className="session-question-own">
        <button type="button" className="session-dialog-option" aria-label="其他…" {...choice(asked, own)} onClick={() => {
          typing.current = true;
          change({ own: asked.multiSelect ? !own : true, ...(!asked.multiSelect && { picked: [] }) });
        }}>{mark(asked, asked.options.length + 1, own)}{!own && <span>其他…</span>}</button>
        {own && <input autoFocus={typing.current} aria-label="你的回答" placeholder="输入你的回答" maxLength={100_000} value={text} onChange={event => change({ text: event.target.value })} />}
      </div>
      <div className="session-actions">
        <button type="button" data-tap onClick={() => onAnswer({ cancelled: true })}>取消答复</button>
        {(!alone || asked.multiSelect || own) && <button type="button" className="primary" data-tap disabled={!answered}
          onClick={go}>{answered && next >= 0 ? '下一题' : '提交答复'}</button>}
      </div>
    </div>
  </div>;
}
