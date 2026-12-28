import { useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { copyText } from '../clipboard.ts';
import { errorCodeIn, FeedbackContext } from '../feedback/context.ts';
import '../desktop-surfaces.css';

export type ErrorDetailProps = {
  children: ReactNode;
  detail?: string;
  role?: 'alert' | 'status' | 'note';
  className?: string;
};

export function ErrorDetail({ children, detail, role = 'alert', className }: ErrorDetailProps) {
  const extra = detail?.trim();
  const [copied, setCopied] = useState<{ text: string; done: boolean }>();
  const text = typeof children === 'string' ? `${children}\n${extra ?? ''}` : extra ?? '';
  const result = copied?.text === text ? copied : undefined;
  const feedback = useContext(FeedbackContext);
  return <div className={className ? `desktop-error ${className}` : 'desktop-error'} role={role}>
    <p>{children}</p>
    {extra && extra !== children && <details className="desktop-error-detail">
      <summary className="pf-disclosure">详情</summary><pre>{extra}</pre>
      <span className="desktop-error-copy">
        <button type="button" onClick={() => void copyText(text).then(() => setCopied({ text, done: true }), () => setCopied({ text, done: false }))}>
          复制</button>
        {feedback && <button type="button" onClick={() => feedback({ errorText: text, errorCode: errorCodeIn(text) })}>反馈这个问题</button>}
        <span aria-live="polite">{!result ? '' : result.done ? '已复制' : '无法复制，请手动选择文字。'}</span>
      </span>
    </details>}
  </div>;
}
