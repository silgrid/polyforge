import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CommandOutcomeUnknown, errorText, WriteRefused } from '@polyforge/contract';
import type { Answer, Dialog } from '@polyforge/contract';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { coveredSingleViewport } from './SessionPopover.tsx';
import { SessionQuestions } from './SessionQuestions.tsx';

export type OpenDialog = { dialog: Dialog; watch: string; attempted?: true };

// By request: collapsing a pane or reconnecting unmounts the card and brings it back.
const drafts = new Map<string, string>();

export function DialogCard({ request, from, onAnswer }: {
  request: OpenDialog; from?: string; onAnswer: (value: Answer) => Promise<void>;
}) {
  const { dialog, attempted } = request;
  const titleId = useId();
  const root = useRef<HTMLFieldSetElement>(null);
  const latest = useRef(request);
  latest.current = request;
  const [text, setText] = useState(() => drafts.get(dialog.id) ?? (dialog.method === 'editor' ? dialog.prefill ?? '' : ''));
  const changeText = (value: string) => {
    drafts.set(dialog.id, value);
    setText(value);
  };
  const [expired, setExpired] = useState(false);
  const [submission, setSubmission] = useState<'submitting' | 'submitted' | 'unknown' | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (attempted) return;
    setSubmission(null);
    setError('');
  }, [request, attempted]);
  useEffect(() => {
    if (dialog.expiresAt === undefined) return;
    const expiresAt = dialog.expiresAt;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [dialog.expiresAt]);

  useLayoutEffect(() => {
    const box = root.current;
    const active = box && coveredSingleViewport(box);
    if (!box || !active) return;
    const rect = box.getBoundingClientRect();
    const seen = active.viewport.getBoundingClientRect();
    if (rect.left < seen.left + 12) active.viewport.scrollLeft = Math.max(0, active.viewport.scrollLeft + rect.left - seen.left - 12);
  }, [dialog.id]);

  async function submit(value: Answer) {
    if (expired || attempted || submission) return;
    setSubmission('submitting');
    setError('');
    try {
      await onAnswer(value);
      if (latest.current !== request) return;
      drafts.delete(dialog.id);
      setSubmission('submitted');
    } catch (failure) {
      if (latest.current !== request) return;
      setSubmission(failure instanceof CommandOutcomeUnknown ? 'unknown' : null);
      const reason = errorText(failure).trim();
      setError(failure instanceof WriteRefused ? `已拒绝：${reason}${/[。！？.!?]$/.test(reason) ? '' : '。'}${
        dialog.method === 'input' || dialog.method === 'editor' || dialog.method === 'questions' ? '原文已保留。' : '请重新选择。'}` : errorText(failure));
    }
  }

  const choice = (option: string, index: number) => <button key={index} type="button" className="session-dialog-option"
    onClick={() => void submit({ value: option })}><i aria-hidden="true">{index + 1}</i><span>{option}</span></button>;
  const choices = dialog.method === 'select' ? dialog.options.map(choice) : [];

  return <fieldset ref={root} className="session-dialog" aria-labelledby={titleId} data-method={dialog.method} disabled={expired || attempted || submission !== null}>
    <div className="session-dialog-body">
      <SessionIcon name={dialog.method === 'confirm' ? 'shield' : 'prompt'} />
      <div className="session-dialog-content">
        {(from || dialog.agent) && <p className="session-dialog-source">{from && `子代理「${from}」`}{from && dialog.agent && ' · '}{dialog.agent && `子代理「${dialog.agent}」`}</p>}
        {dialog.method === 'questions' ? <SessionQuestions id={dialog.id} titleId={titleId} questions={dialog.questions} onAnswer={submit} /> : <>
          <p className="session-dialog-title" id={titleId}>{dialog.title}</p>
          {dialog.method === 'confirm' && dialog.note && <p>{dialog.note}</p>}
          {dialog.method === 'confirm' && dialog.message && <p className="session-dialog-command" tabIndex={0}>{dialog.message}</p>}
          {choices.slice(0, -1)}
          {dialog.method === 'input' && <input aria-label={dialog.title} placeholder={dialog.placeholder} maxLength={100_000}
            value={text} onChange={event => changeText(event.target.value)} />}
          {dialog.method === 'editor' && <textarea aria-label={dialog.title} maxLength={100_000}
            value={text} onChange={event => changeText(event.target.value)} />}
          <div className="session-dialog-last">
            {choices.at(-1)}
            <div className="session-actions">
              {dialog.method === 'confirm' ? <>
                <button type="button" data-tap onClick={() => void submit({ confirmed: false })}>拒绝</button>
                <button type="button" className="primary" data-tap onClick={() => void submit({ confirmed: true })}>允许一次</button>
                {dialog.always && <button type="button" data-tap onClick={() => void submit({ confirmed: true, always: true })}>{dialog.always}</button>}
              </> : <>
                <button type="button" data-tap onClick={() => void submit({ cancelled: true })}>取消答复</button>
                {dialog.method !== 'select' && <button type="button" className="primary" data-tap onClick={() => void submit({ value: text })}>提交答复</button>}
              </>}
            </div>
          </div>
        </>}
        {expired && <p role="status">请求期限已过。</p>}
        {submission === 'submitted' && <p role="status">已提交答复，等待主机确认。</p>}
        {attempted && <p role="status">此请求已答复过，请查看会话状态。</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  </fieldset>;
}
