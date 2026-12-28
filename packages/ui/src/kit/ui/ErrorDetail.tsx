import { useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { copyText } from '../clipboard.ts';
import { errorCodeIn, FeedbackContext } from '../feedback/context.ts';
import '../desktop-surfaces.css';

export type ErrorDetailProps = {
  /** One sentence: what happened and what to do. */
  children: ReactNode;
  /** The workstation's or pf's own wording; omitted or equal to the sentence shows no fold. */
  detail?: string;
  /** `alert` for a failure (default), `status` for a polite note, `note` for a reason beside a sentence that already announced it. */
  role?: 'alert' | 'status' | 'note';
  className?: string;
};

/** Empty without. */
export const failureDetail = (failure: unknown) =>
  failure instanceof Error && 'detail' in failure && typeof failure.detail === 'string' ? failure.detail : '';

/**
 * 「复制」 copies the sentence and the reason: what the owner sends when asking why. 「反馈这个问题」 shows where the page mounts
 * the feedback dialog.
 */
export function ErrorDetail({ children, detail, role = 'alert', className }: ErrorDetailProps) {
  const extra = detail?.trim();
  const [copied, setCopied] = useState<{ text: string; done: boolean }>();
  const text = typeof children === 'string' ? `${children}\n${extra ?? ''}` : extra ?? '';
  const result = copied?.text === text ? copied : undefined;
  const feedback = useContext(FeedbackContext);
  return <div className={className ? `desktop-error ${className}` : 'desktop-error'} role={role}>
    <p>{children}</p>
    {extra && extra !== children && <details className="desktop-error-detail">
      <summary>详情</summary><pre>{extra}</pre>
      <span className="desktop-error-copy">
        <button type="button" onClick={() => void copyText(text).then(() => setCopied({ text, done: true }), () => setCopied({ text, done: false }))}>
          复制</button>
        {feedback && <button type="button" onClick={() => feedback({ errorText: text, errorCode: errorCodeIn(text) })}>反馈这个问题</button>}
        <span aria-live="polite">{!result ? '' : result.done ? '已复制' : '无法复制，请手动选择文字。'}</span>
      </span>
    </details>}
  </div>;
}
