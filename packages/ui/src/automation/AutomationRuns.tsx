import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { AutomationRun, AutomationRunOutputReply } from '@polyforge/contract';
import { absoluteTime, dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import { readAutomationRunOutput } from './api.ts';
import { runStatusInfo } from './model.ts';

type OutputEntry = {
  loading: boolean;
  reply?: AutomationRunOutputReply;
  error?: string;
};

export function AutomationRuns({
  automationId,
  runs,
}: {
  automationId: string;
  runs: readonly AutomationRun[];
}) {
  const [outputs, setOutputs] = useState<Record<string, OutputEntry>>({});

  async function loadOutput(runId: string) {
    setOutputs(current => ({
      ...current,
      [runId]: { ...current[runId], loading: true, error: undefined },
    }));
    try {
      const reply = await readAutomationRunOutput(automationId, runId);
      setOutputs(current => ({
        ...current,
        [runId]: { loading: false, reply },
      }));
    } catch (caught) {
      setOutputs(current => ({
        ...current,
        [runId]: { ...current[runId], loading: false, error: errorText(caught) },
      }));
    }
  }

  function handleToggle(runId: string, open: boolean) {
    if (!open) return;
    const entry = outputs[runId];
    if (entry?.loading || entry?.reply) return;
    void loadOutput(runId);
  }

  return <section className="automation-card automation-runs" aria-label="运行记录">
    <header>
      <h2>运行记录</h2>
      {runs.length > 0 && <span className="agents-count">{runs.length}</span>}
    </header>
    {runs.length === 0 ? <p className="automation-card-empty">暂无运行记录。</p> : <div className="automation-list-rows">
      {runs.map(run => {
        const status = runStatusInfo(run.status);
        const entry = outputs[run.id];
        const text = entry?.reply ? entry.reply.output : run.outputTail ?? '';
        const duration = run.durationMs !== undefined
          ? formatDuration(run.durationMs)
          : run.status === 'running' ? '进行中' : '';
        return <details
          key={run.id}
          className="automation-disclosure-row"
          onToggle={event => handleToggle(run.id, event.currentTarget.open)}
        >
          <summary className="pf-disclosure">
            <span className="pf-tag" data-tone={status.tone}>{status.label}</span>
            <time dateTime={new Date(run.startedAt).toISOString()} title={absoluteTime(run.startedAt)}>
              {dateMinute(run.startedAt)}
            </time>
            {duration && <small>{duration}</small>}
            {run.reason && <span className="automation-row-reason">{run.reason}</span>}
          </summary>
          <div className="automation-run-body">
            {entry?.loading && <p className="automation-inline-note" role="status">正在读取输出…</p>}
            {entry?.error && <div className="automation-run-error">
              <ErrorDetail>{entry.error}</ErrorDetail>
              <Button size="small" onClick={() => void loadOutput(run.id)}>重试</Button>
            </div>}
            {entry?.reply?.truncated && <p className="automation-inline-note">输出较长，仅保留末尾部分。</p>}
            {text ? <pre className="automation-output-box">{text}</pre>
              : !entry?.loading && !entry?.error && <p className="automation-inline-note">这次运行没有输出。</p>}
          </div>
        </details>;
      })}
    </div>}
  </section>;
}
