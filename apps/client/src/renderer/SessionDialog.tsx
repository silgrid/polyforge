import { useEffect, useId, useState } from 'react';
import { CommandOutcomeUnknown, errorText, WriteRefused } from '../shared/contract.ts';
import type { Answer, Dialog } from '../shared/contract.ts';
import { SessionIcon } from './SessionIcon.tsx';

/** An input request the workstation sent on the stream `watch`; `attempted` when it was answered before. */
export type OpenDialog = { dialog: Dialog; watch: string; attempted?: true };

/**
 * One input request of session `session` (its title). The line over it names who asks — the session, and the sub-agent
 * when one of its sub-agents does — since panes and a phone show several sessions' requests alike.
 */
export function DialogCard({ request: { dialog, attempted }, session, onAnswer }: {
  request: OpenDialog; session: string; onAnswer: (value: Answer) => Promise<void>;
}) {
  const titleId = useId();
  const [text, setText] = useState(dialog.method === 'editor' ? dialog.prefill ?? '' : '');
  const [expired, setExpired] = useState(false);
  const [submission, setSubmission] = useState<'submitting' | 'submitted' | 'unknown' | null>(null);
  const [error, setError] = useState('');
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

  async function submit(value: Answer) {
    if (expired || attempted || submission) return;
    setSubmission('submitting');
    setError('');
    try {
      await onAnswer(value);
      setSubmission('submitted');
    } catch (failure) {
      setSubmission(failure instanceof CommandOutcomeUnknown ? 'unknown' : null);
      // Refused (a lost login the page could not renew; the host recorded nothing): the answer can go again, as a
      // work item answer says it (JobAnswer.tsx).
      const reason = errorText(failure).trim();
      setError(failure instanceof WriteRefused ? `已拒绝：${reason}${/[。！？.!?]$/.test(reason) ? '' : '。'}${
        dialog.method === 'input' || dialog.method === 'editor' ? '原文已保留。' : '请重新选择。'}` : errorText(failure));
    }
  }

  return <fieldset className="session-dialog" aria-labelledby={titleId} data-confirm={dialog.method === 'confirm' || undefined} disabled={expired || attempted || submission !== null}>
    <div className="session-dialog-body">
      <SessionIcon name={dialog.method === 'confirm' ? 'shield' : 'prompt'} />
      <div className="session-dialog-content">
        <p className="session-dialog-source">会话「{session}」{dialog.agent && <> · 子 Agent「{dialog.agent}」</>}</p>
        <p className="session-dialog-title" id={titleId}>{dialog.title}</p>
        {dialog.method === 'confirm' && <p>{dialog.message}</p>}
        {dialog.method === 'input' && <input aria-label={dialog.title} placeholder={dialog.placeholder} maxLength={100_000} value={text} onChange={event => setText(event.target.value)} />}
        {dialog.method === 'editor' && <textarea aria-label={dialog.title} maxLength={100_000} value={text} onChange={event => setText(event.target.value)} />}
        <div className="session-actions">
          {dialog.method === 'confirm' ? <>
            <button type="button" className="primary" aria-label="确认" onClick={() => void submit({ confirmed: true })}>允许本次</button>
            <button type="button" onClick={() => void submit({ confirmed: false })}>拒绝</button>
          </> : <>
            {dialog.method === 'select' ? dialog.options.map((option, index) => <button key={index} type="button" onClick={() => void submit({ value: option })}>{option}</button>)
              : <button type="button" className="primary" onClick={() => void submit({ value: text })}>提交答复</button>}
            <button type="button" onClick={() => void submit({ cancelled: true })}>取消答复</button>
          </>}
        </div>
        {expired && <p role="status">请求期限已过。</p>}
        {submission === 'submitted' && <p role="status">已提交答复，等待主机确认。</p>}
        {attempted && <p role="status">此请求已答复过，请查看会话状态。</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  </fieldset>;
}
