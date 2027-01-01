import { useCallback, useState } from 'react';
import { errorText, type ScriptRecordView } from '@polyforge/contract';
import { formatDuration, usePolledRead } from '@polyforge/ui/kit/browser';
import { readScriptProgress, readScriptRecordLog, type RunTarget } from './run-client.ts';

function recordDuration(ms: number): string {
  return ms > 0 && ms < 1000 ? '不到 1 秒' : formatDuration(ms);
}

function ScriptRecordRow({ target, step, record }: {
  target: RunTarget;
  step: string;
  record: ScriptRecordView;
}) {
  const [open, setOpen] = useState(false);
  const read = useCallback(
    (_key: string, signal: AbortSignal) => readScriptRecordLog(target, step, record.id, signal),
    [target.hub, target.project, target.wi, step, record.id],
  );
  const key = open ? `${target.hub}\0${target.project}\0${target.wi}\0${step}\0${record.id}` : undefined;
  const { value, error, reading, refresh } = usePolledRead(key, read);
  const title = record.label ?? `记录 ${record.id}`;
  const command = record.argv.join(' ');

  return <details className="step-script-record" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="pf-disclosure step-script-record-head">
      <div className="step-script-record-main">
        <div className="step-script-record-top">
          <span className="step-script-label">
            <b>{title}</b>
            {record.unit && <span className="step-script-unit">{record.unit}</span>}
          </span>
          <span className="pf-tag" data-tone={record.passed ? 'green' : 'red'}>{record.passed ? '通过' : '失败'}</span>
          <span className="step-script-time">{recordDuration(record.durationMs)}</span>
        </div>
        <code className="step-script-cmd">{command}</code>
      </div>
    </summary>
    <div className="step-script-record-body">
      {reading && !value && <p className="step-flyout-who" role="status">正在读取日志…</p>}
      {error && <div className="step-script-error" role="alert">
        <span>无法读取日志：{errorText(error)}</span>
        <button type="button" className="shell-button" onClick={refresh}>重试</button>
      </div>}
      {value && <>
        <p className="step-flyout-who">
          {!record.passed && record.exit !== 0 ? `退出码 ${record.exit} · ` : ''}日志 {value.log}
          {value.truncated ? '（只显示最后几行）' : ''}
        </p>
        {value.output ? <pre>{value.output}</pre> : <p className="step-flyout-who">这条命令没有输出。</p>}
      </>}
    </div>
  </details>;
}

export function ScriptProgressView({ target, step, round, running }: {
  target: RunTarget;
  step: string;
  round: number;
  running: boolean;
}) {
  const read = useCallback(
    (_key: string, signal: AbortSignal) => readScriptProgress(target, step, signal),
    [target.hub, target.project, target.wi, step],
  );
  const key = `${target.hub}\0${target.project}\0${target.wi}\0${step}\0${round}`;
  const { value, error, reading, refresh } = usePolledRead(key, read, running ? 2_000 : undefined, running ? 0 : 1);
  const records = value?.records ?? [];

  if (!running) {
    if (!records.length) return null;
    return <section className="step-script-section" aria-label="命令记录">
      <p className="step-flyout-who">命令记录（{records.length}）</p>
      <div className="step-script-records">
        {records.map(record => <ScriptRecordRow key={record.id} target={target} step={step} record={record} />)}
      </div>
    </section>;
  }

  return <div className="step-script-live">
    {error && !value && <div className="step-script-error" role="alert">
      <span>无法读取脚本进度：{errorText(error)}</span>
      <button type="button" className="shell-button" onClick={refresh}>重试</button>
    </div>}
    {records.length > 0 && <section className="step-script-section" aria-label="已有的记录">
      <p className="step-flyout-who">已有的记录（{records.length}）</p>
      <div className="step-script-records">
        {records.map(record => <ScriptRecordRow key={record.id} target={target} step={step} record={record} />)}
      </div>
    </section>}
    {value?.output ? <section className="step-script-section" aria-label="日志末尾">
      <p className="step-flyout-who">
        日志 {value.log ?? ''} 的最后几行{value.truncated ? '（只显示末尾一段）' : ''}
      </p>
      <pre>{value.output}</pre>
    </section> : !error && !records.length && <p className="step-flyout-who" role="status">
      {reading && !value ? '正在读取脚本进度…' : '正在执行，还没有输出。'}
    </p>}
  </div>;
}
