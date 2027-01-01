import type { AutomationEvent } from '@polyforge/contract';
import { absoluteTime, dateMinute } from '@polyforge/ui/kit/browser';

function formatEventData(data: unknown): string {
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

export function AutomationEvents({ events }: { events: readonly AutomationEvent[] }) {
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
          {item.data !== undefined && <details className="automation-event-data">
            <summary className="pf-disclosure">事件内容</summary>
            <pre className="automation-output-box">{formatEventData(item.data)}</pre>
          </details>}
        </li>)}
      </ul>}
  </section>;
}
