import type { AutomationTrial } from '@polyforge/contract';
import { absoluteTime, dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import { runStatusInfo } from './model.ts';

function formatData(data: unknown): string {
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

export function AutomationTrialCard({
  trial,
  starting,
  stopping,
  canRun,
  error,
  onStart,
  onStop,
}: {
  trial?: AutomationTrial;
  starting: boolean;
  stopping: boolean;
  canRun: boolean;
  error?: string;
  onStart: () => void;
  onStop: () => void;
}) {
  const running = trial?.status === 'running';
  const status = trial ? runStatusInfo(trial.status) : undefined;
  const duration = trial?.durationMs !== undefined
    ? formatDuration(trial.durationMs)
    : running ? '进行中' : '';

  return <section className="automation-card automation-trial-card" aria-label="试跑结果">
    <header>
      <h2>试跑</h2>
      {status && <span className="pf-tag" data-tone={status.tone}>{status.label}</span>}
      {trial && <time dateTime={new Date(trial.startedAt).toISOString()} title={absoluteTime(trial.startedAt)}>
        {dateMinute(trial.startedAt)}
      </time>}
      {duration && <small className="automation-script-lines">{duration}</small>}
      <div className="automation-trial-actions">
        {running ? <Button size="small" kind="danger-outline" busy={stopping} onClick={onStop}>停止试跑</Button>
          : <Button size="small" busy={starting} disabled={!canRun || starting} onClick={onStart}>试跑</Button>}
      </div>
    </header>
    <div className="automation-trial-body">
      <p className="automation-inline-note">
        脚本会真的执行（使用临时 data/ 目录，最多 5 分钟，持续运行最多 1 分钟）；试跑发出的事件不会送给智能体，也不计入正式去重。
      </p>
      {error && <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>}
      {trial && <>
        {trial.reason && <p className="automation-trial-reason">{trial.reason}</p>}
        <div className="automation-trial-section">
          <h3>本次发出的事件 {trial.events.length > 0 && <span className="agents-count">{trial.events.length}</span>}</h3>
          {trial.events.length === 0 ? <p className="automation-inline-note">
            {running ? '正在运行，等待事件输出…' : '这次试跑没有发出事件。'}
          </p> : <ul className="automation-trial-events" aria-label="试跑事件列表">
            {trial.events.map((ev, index) => <li key={`${ev.topic}:${ev.id}:${index}`} className="automation-trial-event">
              <div className="automation-event-head">
                <code className="automation-topic">{ev.topic}</code>
                <strong>{ev.title}</strong>
                {ev.seen ? <span className="pf-tag">已送过</span>
                  : <span className="pf-tag" data-tone="blue">未送过</span>}
              </div>
              <div className="automation-event-meta"><code>{ev.id}</code></div>
              {ev.data !== undefined && <details className="automation-event-data">
                <summary className="pf-disclosure">事件内容</summary>
                <pre className="automation-output-box">{formatData(ev.data)}</pre>
              </details>}
            </li>)}
          </ul>}
        </div>
        <div className="automation-trial-section">
          <h3>脚本输出</h3>
          {trial.outputTail ? <pre className="automation-output-box">{trial.outputTail}</pre>
            : <p className="automation-inline-note">{running ? '正在等待输出…' : '这次试跑没有输出。'}</p>}
        </div>
      </>}
    </div>
  </section>;
}
