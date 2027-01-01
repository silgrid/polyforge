import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { AutomationRun } from '@polyforge/contract';
import { absoluteTime, dateMinute, formatDuration, usePolledRead } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import { readAutomationRunOutput } from './api.ts';
import { runStatusInfo } from './model.ts';

function RunRow({
  automationId,
  run,
}: {
  automationId: string;
  run: AutomationRun;
}) {
  const [open, setOpen] = useState(false);
  const [finishTick, setFinishTick] = useState(0);
  const prevStatus = useRef(run.status);

  useEffect(() => {
    if (prevStatus.current === run.status) return;
    prevStatus.current = run.status;
    if (open) setFinishTick(count => count + 1);
  }, [run.status, open]);

  const read = useCallback(
    (runId: string, signal: AbortSignal) => readAutomationRunOutput(automationId, runId, signal),
    [automationId],
  );
  const pollMs = open && run.status === 'running' ? 2_000 : undefined;
  const { value, error, reading, refresh } = usePolledRead(open ? run.id : undefined, read, pollMs, finishTick);

  const status = runStatusInfo(run.status);
  const text = value ? value.output : run.outputTail ?? '';
  const duration = run.durationMs !== undefined
    ? formatDuration(run.durationMs)
    : run.status === 'running' ? '进行中' : '';

  return <details
    className="automation-disclosure-row"
    open={open}
    onToggle={event => setOpen(event.currentTarget.open)}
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
      {reading && !value && <p className="automation-inline-note" role="status">正在读取输出…</p>}
      {error && <div className="automation-run-error">
        <ErrorDetail>{errorText(error)}</ErrorDetail>
        <Button size="small" onClick={refresh}>重试</Button>
      </div>}
      {value?.truncated && <p className="automation-inline-note">输出较长，仅保留末尾部分。</p>}
      {text ? <pre className="automation-output-box">{text}</pre>
        : !reading && !error && <p className="automation-inline-note">这次运行没有输出。</p>}
    </div>
  </details>;
}

export function AutomationRuns({
  automationId,
  runs,
}: {
  automationId: string;
  runs: readonly AutomationRun[];
}) {
  return <section className="automation-card automation-runs" aria-label="运行记录">
    <header>
      <h2>运行记录</h2>
      {runs.length > 0 && <span className="agents-count">{runs.length}</span>}
    </header>
    {runs.length === 0 ? <p className="automation-card-empty">暂无运行记录。</p> : <div className="automation-list-rows">
      {runs.map(run => <RunRow key={run.id} automationId={automationId} run={run} />)}
    </div>}
  </section>;
}
