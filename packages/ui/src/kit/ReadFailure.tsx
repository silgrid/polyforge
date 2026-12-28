import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ListFailure } from '@polyforge/contract';
import { copyText } from './clipboard.ts';
import { Button, ErrorDetail } from './ui/index.ts';
import './read-failure.css';

/**
 * 「复制详情」 copies what the owner sends when asking why: the host's one line and the detail (each failed pf call, its exit
 * and the end of its output, credentials masked). `alert`: the reason is announced as it appears (a failed install, not
 * a list's read).
 */
export function FailureReason({ failure, className, alert }: { failure?: ListFailure; className?: string; alert?: boolean }) {
  const [copied, setCopied] = useState<{ text: string; done: boolean }>();
  if (!failure) return null;
  const { reason, detail } = failure;
  const text = detail ? `${reason}\n${detail}` : reason;
  const result = copied?.text === text ? copied : undefined;
  return <div className={className ? `read-failure ${className}` : 'read-failure'}>
    <p className="read-failure-reason" role={alert ? 'alert' : undefined}>{reason}</p>
    {detail && <Button size="small" onClick={() => copyText(text).then(() => setCopied({ text, done: true }),
      () => setCopied({ text, done: false }))}>复制详情</Button>}
    <span className="read-failure-copied" aria-live="polite">{!result ? '' : result.done ? '已复制' : '无法复制，请手动选择文字。'}</span>
  </div>;
}

/**
 * In place of a list's rows; without `kind` there is nothing to list. `className` lays it out in its page and colours a
 * failure.
 */
export type ListNoteProps = {
  className: string; kind?: 'loading' | 'error'; detail?: string; failure?: ListFailure; retry?: () => void; children: ReactNode;
};
export function ListNote({ className, kind, detail, failure, retry, children }: ListNoteProps) {
  return <div className={className} data-kind={kind}>
    {kind === 'error' ? <ErrorDetail detail={detail}>{children}</ErrorDetail> : <p role={kind === 'loading' ? 'status' : undefined}>{children}</p>}
    <FailureReason failure={failure} />
    {retry && <Button onClick={retry}>重试</Button>}
  </div>;
}
