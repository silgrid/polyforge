import { useId, useSyncExternalStore } from 'react';
import type { JobAnswerResult, JobQuestion, Transport } from '../shared/contract.ts';
import { refusalReason, validOwnerText } from '../shared/jobs-wire.ts';
import { continueMarkdownLists } from './markdown-list-continuation.ts';
import { usePhone } from './mobile-shell.ts';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { call } from './transport.ts';
import { ErrorDetail } from './ui/index.ts';
import { clockTime, stepLabel } from './WorkStepPreview.tsx';
import './jobs-pane.css';

type Target = { wi: string; profile: string };
type Draft = {
  question: JobQuestion;
  text: string;
  attempt?: { result?: JobAnswerResult; settledAt?: number };
};

const jobKey = ({ wi, profile }: Target) => JSON.stringify([wi, profile]);
const questionKey = ({ id, question, step, askedAt }: JobQuestion) => JSON.stringify([id, question, step, askedAt]);
const emptyDrafts: ReadonlyMap<string, Draft> = new Map();
const noSubscription = () => () => undefined;
const publish = (listeners: Set<() => void>) => { for (const listener of listeners) listener(); };

function blocksAnswer(entry: Draft, question: JobQuestion, readStartedAt: number) {
  const attempt = entry.attempt;
  if (!attempt) return false;
  if (!attempt.result) return true;
  if (entry.question.id !== question.id) return false;
  return attempt.result.kind === 'ack' || attempt.result.kind === 'unknown' ||
    readStartedAt <= (attempt.settledAt ?? readStartedAt);
}

export function createJobAnswers(transport: Transport, key: string) {
  const jobs = new Map<string, Map<string, Draft>>();
  const listeners = new Set<() => void>();
  let active = false;
  function drafts(target: Target) { return jobs.get(jobKey(target)) ?? emptyDrafts; }
  function save(target: Target, draft: Draft) {
    jobs.set(jobKey(target), new Map(drafts(target)).set(questionKey(draft.question), draft));
    publish(listeners);
  }
  return {
    activate: () => { active = true; },
    deactivate: () => { active = false; },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    drafts,
    edit(target: Target, question: JobQuestion, text: string, readStartedAt: number) {
      const entries = drafts(target);
      if (active && ![...entries.values()].some(entry => blocksAnswer(entry, question, readStartedAt))) {
        save(target, { ...entries.get(questionKey(question)), question, text });
      }
    },
    async submit(target: Target, question: JobQuestion, readStartedAt: number) {
      const entries = drafts(target);
      const entry = entries.get(questionKey(question));
      if (!active || !entry || !validOwnerText(entry.text) ||
          [...entries.values()].some(item => blocksAnswer(item, question, readStartedAt))) return;
      save(target, { ...entry, attempt: {} });
      let result: JobAnswerResult;
      try {
        result = await call(transport, 'jobAnswer', { key, ...target, expected: question, text: entry.text });
      } catch (error) {
        result = { kind: 'unknown', message: error instanceof Error ? error.message : '' };
      }
      save(target, { ...entry, attempt: { result, settledAt: performance.now() } });
      if (active) return result;
    },
  };
}

type JobAnswers = ReturnType<typeof createJobAnswers>;
// JobsPane stays mounted with the shell's active connection, including when hidden.
// Both detail surfaces use its existing transport and a single per-connection draft history.
const shellAnswers = new WeakMap<Element, JobAnswers>();
const shellListeners = new Set<() => void>();
const shellOf = (element: Element | null) => element?.closest('.app-shell');

export function mountJobAnswers(element: Element | null, answers: JobAnswers) {
  answers.activate();
  const shell = shellOf(element);
  if (!shell) return () => { answers.deactivate(); };
  shellAnswers.set(shell, answers);
  publish(shellListeners);
  return () => {
    answers.deactivate();
    if (shellAnswers.get(shell) !== answers) return;
    shellAnswers.delete(shell);
    publish(shellListeners);
  };
}

function subscribeToShell(listener: () => void) {
  shellListeners.add(listener);
  return () => { shellListeners.delete(listener); };
}

export function useShellJobAnswers(element: Element | null) {
  return useSyncExternalStore(subscribeToShell, () => {
    const shell = shellOf(element);
    return shell ? shellAnswers.get(shell) : undefined;
  });
}

function useDrafts(answers: JobAnswers | undefined, target: Target | undefined) {
  return useSyncExternalStore(answers?.subscribe ?? noSubscription, () =>
    answers && target ? answers.drafts(target) : emptyDrafts);
}

function AnswerReceipt({ entry }: { entry: Draft }) {
  if (!entry.attempt) return null;
  const { result } = entry.attempt;
  if (!result) return <p className="jobs-receipt" role="status">提交中…</p>;
  if (result.kind === 'ack') {
    const { ack } = result;
    const askMismatch = ack.askAt !== undefined && ack.askAt !== (entry.question.askedAt ?? entry.question.id);
    const stepMismatch = ack.step !== undefined && entry.question.step !== undefined && ack.step !== entry.question.step;
    return <div className="jobs-receipt" role="status">
      <p>{ack.kind === 'reply' ? '已记录答复' : '已记录为普通消息'}
        {ack.disposition === 'wake' && ' · 已唤醒工单'}
        {ack.delivered ? ' · 已投递' : ' · 尚未确认投递'}
        {!ack.delivered && ack.disposition === 'queued' && '（已排队）'}
        {!ack.delivered && ack.disposition === 'resume' && '（待会话恢复后投递）'}
      </p>
      {ack.kind === 'message' && <p>已记为普通消息，请刷新核对待答问题。</p>}
      {ack.kind === 'reply' && (askMismatch || stepMismatch) && <p>回执指向另一问题或步骤，请刷新核对。</p>}
      {(ack.step || ack.at) && <small title={ack.at}>
        {[ack.step && stepLabel(ack.step), ack.at && clockTime.format(new Date(ack.at))].filter(Boolean).join(' · ')}</small>}
      <small>步骤进度以工单详情为准。</small>
    </div>;
  }
  // A refusal's short Chinese reason goes into the sentence; 「详情」 keeps the full text unless the sentence shows all of it.
  const reason = result.kind === 'refused' ? refusalReason(result.message) : undefined;
  if (reason) {
    return <ErrorDetail className="jobs-receipt jobs-receipt-warning" detail={reason === result.message.trim() ? undefined : result.message}>
      {`已拒绝：${reason}${/[。！？.!?]$/.test(reason) ? '' : '。'}原文已保留。`}
    </ErrorDetail>;
  }
  return <ErrorDetail className="jobs-receipt jobs-receipt-warning" detail={result.message}>
    {result.kind === 'unknown' ? '结果未知，原文已保留，请刷新核对，勿重复提交。'
      : `${result.kind === 'changed' ? '待答问题已变化' : '已拒绝'}，原文已保留，请刷新核对。`}
  </ErrorDetail>;
}

export function JobAnswerHistory({ answers, target, question }: { answers?: JobAnswers; target?: Target; question?: JobQuestion }) {
  const drafts = useDrafts(answers, target);
  const current = question && questionKey(question);
  const earlier = [...drafts].filter(([key, entry]) => key !== current && (entry.attempt || entry.text));
  if (!earlier.length) return null;
  return <details className="jobs-earlier" open={!question ? true : undefined}>
    <summary>先前问题的草稿与提交记录</summary>
    {earlier.map(([key, entry]) => <div className="jobs-earlier-entry" key={key}>
      <small>{[entry.question.step && stepLabel(entry.question.step), entry.question.askedAt ?? entry.question.id].filter(Boolean).join(' · ')}</small>
      <div className="jobs-original"><SafeSessionMarkdown text={entry.question.question} /></div>
      {entry.text && <p className="jobs-original jobs-saved-text">{entry.text}</p>}
      <AnswerReceipt entry={entry} />
    </div>)}
  </details>;
}

export function JobAnswerForm({ answers, target, question, readStartedAt, enabled, onResult, canSubmit }: {
  answers: JobAnswers;
  target: Target;
  question: JobQuestion;
  readStartedAt: number;
  enabled: boolean;
  onResult: (result: JobAnswerResult) => void;
  canSubmit?: () => boolean;
}) {
  const id = useId();
  const phone = usePhone();
  const drafts = useDrafts(answers, target);
  const key = questionKey(question);
  const draft = drafts.get(key);
  const locked = !enabled || [...drafts.values()].some(entry => blocksAnswer(entry, question, readStartedAt));
  return <form key={key} className="jobs-question" aria-labelledby={id} onSubmit={event => {
    event.preventDefault();
    if (locked || canSubmit?.() === false) return;
    void answers.submit(target, question, readStartedAt).then(result => { if (result) onResult(result); });
  }}>
    <div className="jobs-question-box">
      <div className="jobs-question-copy">
        <h4 id={id}>待答问题{question.step && <small>{stepLabel(question.step)}</small>}</h4>
        <div className="jobs-original"><SafeSessionMarkdown text={question.question} /></div>
      </div>
      <small id={`${id}-hint`} className="jobs-answer-hint">{phone ? '回车换行，点右侧按钮提交。' : 'Enter 提交，Shift+Enter 换行。'}</small>
      <div className="jobs-reply-input">
        <textarea ref={continueMarkdownLists} aria-label="答复原文" aria-describedby={`${id}-hint`} rows={2} maxLength={16_000}
          placeholder="给当前步骤发消息…" value={draft?.text ?? ''} readOnly={locked}
          onChange={event => answers.edit(target, question, event.target.value, readStartedAt)}
          onKeyDown={event => {
            // Enter sends; Shift+Enter breaks the line, and an IME composition keeps its own Enter. On a phone Enter only
            // breaks the line (owner 2026-12-05).
            if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!locked && validOwnerText(draft?.text)) event.currentTarget.form?.requestSubmit();
          }} />
        <button type="submit" className="jobs-send" aria-label="提交答复" title="提交答复"
          disabled={locked || !validOwnerText(draft?.text)}>
          <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5" /></svg>
        </button>
      </div>
      {draft && <AnswerReceipt entry={draft} />}
    </div>
  </form>;
}
