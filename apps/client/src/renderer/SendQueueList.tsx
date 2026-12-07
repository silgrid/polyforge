import { forwardRef } from 'react';
import { kindLabel, queueLine } from './pending-send.ts';
import type { QueueContext } from './pending-send.ts';
import type { QueuedMessage } from './send-queue.ts';

type Props = {
  entries: readonly QueuedMessage[];
  context: QueueContext;
  /** Steers and follow-ups the runtime holds that another page sent. */
  elsewhere: number;
  canRefresh: boolean;
  onCancel: (entry: QueuedMessage) => void;
  onRecall: (entry: QueuedMessage) => void;
  onRetry: (entry: QueuedMessage) => void;
  onCheck: () => void;
};

/**
 * The session's send queue above the composer, as pi-web's queued rows: one row a message, in the order sent — its kind,
 * its first line, its state, and what can still be done about it. One the host holds already can no longer be taken back.
 */
export const SendQueueList = forwardRef<HTMLElement, Props>(function SendQueueList(
  { entries, context, elsewhere, canRefresh, onCancel, onRecall, onRetry, onCheck }, ref) {
  if (!entries.length && !elsewhere) return null;
  return <section ref={ref} className="session-send-queue" aria-label="待发送" tabIndex={-1}>
    <strong>待发送 {entries.length + elsewhere} 条</strong>
    {entries.length > 0 && <ol aria-label="待发送的消息">{entries.map((entry, index) => {
      const line = queueLine(entries, index, context);
      const open = entry.state !== 'sending' && entry.state !== 'delivered';
      return <li key={entry.requestId} data-state={entry.state} data-kind={entry.kind}>
        <span className="session-send-kind">{kindLabel(entry.kind)}</span>
        <span className="session-send-text" title={entry.text}>{entry.text.split('\n')[0] || (entry.images.length ? '[图片]' : '')}</span>
        <span className="session-send-state" role={line.alert ? 'alert' : 'status'}>{line.text}</span>
        {open && <span className="session-send-actions">
          {entry.state === 'unknown' && <button type="button" className="session-link" disabled={!canRefresh} onClick={onCheck}>刷新核对</button>}
          {entry.state === 'failed' && <button type="button" className="session-link" onClick={() => onRetry(entry)}>重试</button>}
          <button type="button" className="session-link" onClick={() => onRecall(entry)}>撤回</button>
          <button type="button" className="session-link" onClick={() => onCancel(entry)}>取消</button>
        </span>}
      </li>;
    })}</ol>}
    {elsewhere > 0 && <p>另有 {elsewhere} 条来自其他页面</p>}
  </section>;
});
