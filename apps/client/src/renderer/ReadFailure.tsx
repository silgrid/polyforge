import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ListFailure } from '../../../../packages/contract/src/index.ts';
import { copyText } from './clipboard.ts';
import { Button, ErrorDetail } from './ui/index.ts';
import './read-failure.css';

/**
 * Why the host could not read a list, under the page's own sentence (「无法读取工单。」…): the host's one line — which
 * AIHub·项目 and pf's cause — and 「复制详情」, which copies that line and the detail (each failed pf call, its exit and
 * the end of its output, credentials masked): what the owner sends when asking why. Nothing without a failure. `alert`:
 * the reason is announced as it appears (a failed install, not a list's read).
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
 * A list's note in place of its rows (the work page, the 工单 pane, the memory page): a read under way (`loading`, a polite
 * status), a failed one (`error`, an alert; `detail` folded under 「详情」), or nothing to list (no role). The host's
 * reason (FailureReason) and 重试 follow when given. `className` lays it out in its page and colours a failure.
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
