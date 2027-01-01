import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { AutomationEvent, EventDelivery } from '@polyforge/contract';
import { absoluteTime, dateMinute, retryEventDelivery } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, toast, useAction } from '@polyforge/ui/kit/components';

export type ActiveListenerInfo = {
  agentId: string;
  topic: string;
};

function formatEventData(data: unknown): string {
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

function isListenerActive(
  delivery: EventDelivery,
  topic: string,
  activeListeners: ReadonlyMap<string, ActiveListenerInfo> | undefined,
  agentNames: ReadonlyMap<string, string> | undefined,
): boolean {
  if (!activeListeners) return true;
  const info = activeListeners.get(delivery.listenerId);
  if (!info || info.agentId !== delivery.agentId || info.topic !== topic) return false;
  return !agentNames || agentNames.has(delivery.agentId);
}

function DeliveryRow({
  eventId,
  delivery,
  agentName,
  listenerDeleted,
  retryingKey,
  retryError,
  onRetry,
  onOpenSession,
}: {
  eventId: string;
  delivery: EventDelivery;
  agentName: string;
  listenerDeleted: boolean;
  retryingKey?: string;
  retryError?: string;
  onRetry: (eventId: string, listenerId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const key = `${eventId}:${delivery.listenerId}`;
  const consumed = delivery.status === 'consumed';

  if (listenerDeleted && !consumed) {
    return <li className="automation-delivery-row">
      <div className="automation-delivery-head">
        <strong className="automation-delivery-agent">{agentName}</strong>
        <span className="pf-tag">监听已删除</span>
      </div>
    </li>;
  }

  const tone = consumed ? 'green' : delivery.lastError ? 'red' : 'amber';
  const canRetry = !consumed && !listenerDeleted && Boolean(delivery.notifiedFailed);

  return <li className="automation-delivery-row">
    <div className="automation-delivery-head">
      <strong className="automation-delivery-agent">{agentName}</strong>
      <span className="pf-tag" data-tone={tone}>{consumed ? '已消费' : '未消费'}</span>
      {consumed && delivery.consumedAt !== undefined && <small className="automation-delivery-meta">
        <time dateTime={new Date(delivery.consumedAt).toISOString()} title={absoluteTime(delivery.consumedAt)}>
          {dateMinute(delivery.consumedAt)}
        </time>
      </small>}
      {!consumed && delivery.nextRetryAt !== undefined && <small className="automation-delivery-meta">
        下次重试{' '}
        <time dateTime={new Date(delivery.nextRetryAt).toISOString()} title={absoluteTime(delivery.nextRetryAt)}>
          {dateMinute(delivery.nextRetryAt)}
        </time>
      </small>}
      <div className="automation-delivery-ops">
        {delivery.sessionId && onOpenSession && <Button
          kind="plain"
          size="small"
          onClick={() => onOpenSession(delivery.sessionId!)}
        >
          打开会话
        </Button>}
        {canRetry && <Button
          size="small"
          busy={retryingKey === key}
          disabled={Boolean(retryingKey)}
          onClick={() => onRetry(eventId, delivery.listenerId)}
        >
          再送一次
        </Button>}
      </div>
    </div>
    {!consumed && delivery.lastError && <p className="automation-delivery-error">
      失败原因：{delivery.lastError}
    </p>}
    {retryError && <ErrorDetail className="desktop-form-error">{retryError}</ErrorDetail>}
  </li>;
}

export function AutomationEvents({
  events,
  agentNames,
  activeListeners,
  onOpenSession,
  onRetrySuccess,
}: {
  events: readonly AutomationEvent[];
  agentNames?: ReadonlyMap<string, string>;
  activeListeners?: ReadonlyMap<string, ActiveListenerInfo>;
  onOpenSession?: (sessionId: string) => void;
  onRetrySuccess?: () => void;
}) {
  const retrying = useAction();
  const [retryErrors, setRetryErrors] = useState<Record<string, string>>({});

  function handleRetry(eventId: string, listenerId: string) {
    const key = `${eventId}:${listenerId}`;
    setRetryErrors(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    void retrying.run(async () => {
      try {
        await retryEventDelivery(eventId, listenerId);
        toast('已重新排队送出。');
        onRetrySuccess?.();
      } catch (caught) {
        setRetryErrors(prev => ({ ...prev, [key]: errorText(caught) }));
      }
    }, { key });
  }

  return <section className="automation-card automation-events" aria-label="事件">
    <header>
      <h2>事件</h2>
      {events.length > 0 && <span className="agents-count">{events.length}</span>}
    </header>
    {events.length === 0 ? <p className="automation-card-empty">暂无发出的事件。只执行不发事件的脚本也不会在这里产生记录。</p>
      : <ul className="automation-event-list">
        {events.map(item => <li key={item.eventId} className="automation-event-item">
          <div className="automation-event-head">
            <code className="automation-topic">{item.topic}</code>
            <strong>{item.title}</strong>
            {item.noListener && <span className="pf-tag">无监听</span>}
            <time dateTime={new Date(item.at).toISOString()} title={absoluteTime(item.at)}>
              {dateMinute(item.at)}
            </time>
          </div>
          <div className="automation-event-meta">
            <code>{item.id}</code>
          </div>
          {item.deliveries.length > 0 && <ul className="automation-delivery-list" aria-label="监听状态">
            {item.deliveries.map(delivery => {
              const key = `${item.eventId}:${delivery.listenerId}`;
              return <DeliveryRow
                key={delivery.listenerId}
                eventId={item.eventId}
                delivery={delivery}
                agentName={agentNames?.get(delivery.agentId) ?? delivery.agentId}
                listenerDeleted={!isListenerActive(delivery, item.topic, activeListeners, agentNames)}
                retryingKey={retrying.active}
                retryError={retryErrors[key]}
                onRetry={handleRetry}
                onOpenSession={onOpenSession}
              />;
            })}
          </ul>}
          {item.data !== undefined && <details className="automation-event-data">
            <summary className="pf-disclosure">事件内容</summary>
            <pre className="automation-output-box">{formatEventData(item.data)}</pre>
          </details>}
        </li>)}
      </ul>}
  </section>;
}
