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
 * its first line, its state where it needs saying, and what can still be done about it: 编辑 (back into the composer)
 * and 撤销 (not sent). One on its way shows them unavailable; a steer the turn took shows neither — the turn reads it.
 */
export const SendQueueList = forwardRef<HTMLElement, Props>(function SendQueueList(
  { entries, context, elsewhere, canRefresh, onCancel, onRecall, onRetry, onCheck }, ref) {
  if (!entries.length && !elsewhere) return null;
  return <section ref={ref} className="session-send-queue" aria-label="待发送" tabIndex={-1}>
    <strong>待发送 {entries.length + elsewhere} 条</strong>
    {entries.length > 0 && <ol aria-label="待发送的消息">{entries.map((entry, index) => {
      const line = queueLine(entries, index, context);
      const going = entry.state === 'sending';
      const why = going ? '已开始发送，不能撤销' : undefined;
      return <li key={entry.requestId} data-state={entry.state} data-kind={entry.kind}>
        <span className="session-send-kind">{kindLabel(entry.kind)}</span>
        <span className="session-send-text" title={entry.text}>{entry.text.split('\n')[0] || (entry.images.length ? '[图片]' : '')}</span>
        {line.text && <span className="session-send-state" role={line.alert ? 'alert' : 'status'}>{line.text}</span>}
        {entry.state !== 'delivered' && <span className="session-send-actions">
          {entry.state === 'unknown' && <button type="button" className="session-link" disabled={!canRefresh} onClick={onCheck}>刷新核对</button>}
          {entry.state === 'failed' && <button type="button" className="session-link" onClick={() => onRetry(entry)}>重试</button>}
          <button type="button" className="session-link" disabled={going} title={why ?? '放回输入框，改完可以重新发送'}
            onClick={() => onRecall(entry)}>编辑</button>
          <button type="button" className="session-link" disabled={going} title={why ?? '从待发送里拿掉，不再发送'}
            onClick={() => onCancel(entry)}>撤销</button>
        </span>}
      </li>;
    })}</ol>}
    {elsewhere > 0 && <p>另有 {elsewhere} 条来自其他页面</p>}
  </section>;
});
