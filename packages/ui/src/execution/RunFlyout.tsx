import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText, taskElapsed, workRow } from '@polyforge/contract';
import type { CardRow, TaskRow, WorkRow } from '@polyforge/contract';
import { hostJson, dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { ReactNode } from 'react';
import { cardRef, cardTitle } from './RunCards.tsx';
import type { ButlerPending } from './butler-client.ts';
import { RunView, type RenderStep } from './RunView.tsx';
import type { WorkLabels } from './ButlerAsk.tsx';

function TaskDetail({ row, catalogs, onOpenTask, labels }: {
  row: CardRow; catalogs?: SettingsHarnessCatalogs; onOpenTask?: (task: TaskRow) => void; labels: WorkLabels;
}) {
  const taskId = row.taskId ?? row.key;
  const [read, setRead] = useState<{ value?: WorkRow; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const path = `/api/polyforge/tasks/${encodeURIComponent(taskId)}?${new URLSearchParams({ profile: row.profile })}`;
    void (async () => {
      try {
        const data = await hostJson(path, { signal: controller.signal });
        if (data.error !== undefined) throw new Error('无法读取任务详情。');
        const value = workRow(data.task, true);
        if (!controller.signal.aborted) setRead({ value });
      } catch (error) {
        if (!controller.signal.aborted) setRead({ error: errorText(error) });
      }
    })();
    return () => controller.abort();
  }, [taskId, row.profile]);
  const detail = read?.value;
  const model = detail?.model ?? row.model;
  const elapsed = detail ? taskElapsed(detail) : undefined;
  const report = detail?.content || detail?.summary;
  return <>
    <dl className="run-kv">
      <dt>任务</dt><dd>{taskId}</dd>
      <dt>项目</dt><dd>{row.project}</dd>
      <dt>AIHub</dt><dd>{row.profile}</dd>
      {model && <><dt>模型</dt><dd title={model}>{labels.candidateLabel(model, catalogs)}</dd></>}
      {detail?.startedAt && <><dt>开始时间</dt><dd>{dateMinute(detail.startedAt)}</dd></>}
      {elapsed !== undefined && <><dt>已运行</dt><dd>{formatDuration(elapsed)}</dd></>}
    </dl>
    <section className="run-section" aria-label="报告摘要"><h4>报告摘要</h4>
      {!read ? <p className="run-muted" role="status">正在读取任务详情…</p>
        : read.error ? <p className="run-error" role="alert">无法读取任务详情：{read.error}</p>
        : report ? <pre className="run-log" tabIndex={0}>{report}</pre> : <p className="run-muted">暂无报告输出</p>}</section>
    {onOpenTask && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenTask({
      id: taskId, profile: row.profile, project: row.project, status: detail?.status ?? row.status, goal: detail?.goal ?? row.goal ?? '',
      ...(model ? { model } : {}), ...(detail?.summary ? { summary: detail.summary } : {}),
      ...(detail?.startedAt ? { startedAt: detail.startedAt } : {}), ...(detail?.endedAt ? { endedAt: detail.endedAt } : {}),
      ...(detail?.wallMs ? { wallMs: detail.wallMs } : {}),
    })}>在任务页查看</button></div>}
  </>;
}

/**
 * The detail of a queued ticket or a background task, beside the 运行态 panel on its left (a desktop) or over the whole
 * screen (a phone). Not modal: the panel stays usable; Esc or 关闭 closes it.
 */
export function RunFlyout({ row, anchor, phone, catalogs, onClose, onOpenWorkItem, onOpenTask, labels, asks, onAnswered, renderStep }: {
  row: CardRow; anchor: React.RefObject<HTMLElement | null>; phone: boolean; catalogs?: SettingsHarnessCatalogs; onClose: () => void;
  onOpenWorkItem?: (wi: string) => void; onOpenTask?: (task: TaskRow) => void;
  /** The work-item display vocabulary, injected by the shell; see WorkLabels. */
  labels: WorkLabels;
  /** The owner's unanswered questions of this ticket, and what is read again after an answer: see RunView. */
  asks?: readonly ButlerPending[];
  onAnswered: () => unknown;
  renderStep: RenderStep;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { key, wi } = row;
  const [place, setPlace] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      if (phone) { setPlace({ top: rect.top }); return; }
      // Readable even where the panel leaves too little space beside it, as a step's flyout is.
      const right = Math.min(window.innerWidth - rect.left + 12, Math.max(12, window.innerWidth - 332));
      setPlace({ right, width: Math.min(580, window.innerWidth - right - 12) });
    };
    place();
    const resize = new ResizeObserver(place);
    if (anchor.current) resize.observe(anchor.current);
    window.addEventListener('resize', place);
    return () => { resize.disconnect(); window.removeEventListener('resize', place); };
  }, [anchor, phone]);
  // Focus moves in when a card opens, not when a refresh brings the same card again.
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, [key]);
  const ref = cardRef(row), title = cardTitle(row) || ref;
  const openTicket = wi && onOpenWorkItem ? <button type="button" className="shell-button run-flyout-open" onClick={() => onOpenWorkItem(wi)}>打开工单</button> : undefined;
  return <div ref={box} className="run-flyout" role="dialog" aria-label={`运行详情 ${ref}`} tabIndex={-1}
    data-phone={phone || undefined} style={place}
    onKeyDown={event => {
      // An input method's Esc ends its composition only.
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (!(event.target instanceof Element && event.target.closest('dialog'))) { event.stopPropagation(); onClose(); }
    }}>
    <header className="run-flyout-head">
      <div className="run-flyout-heading">
        <p className="run-flyout-meta">
          <b className="run-flyout-ref">{ref}</b>
          {labels.workStatus({ value: row.status })}
        </p>
        <h3 title={title}>{title}</h3>
      </div>
      {!phone && openTicket}
      <button type="button" className="shell-button run-flyout-close" onClick={onClose} aria-label="关闭运行详情">✕</button>
    </header>
    {row.reason && <p className="run-muted run-flyout-reason">{row.reason}</p>}
    {!wi ? <TaskDetail row={row} catalogs={catalogs} onOpenTask={onOpenTask} labels={labels} />
      // Still in line, with the reason above and nothing asked: there is no run to show.
      : row.status === 'queued' && !row.waiting && !asks?.length ? undefined
      : <RunView key={key} hub={row.profile} project={row.project} wi={wi} title={title} labels={labels} renderStep={renderStep} asks={asks} onAnswered={onAnswered}
        takingOver={row.waiting} />}
    {phone && openTicket && <div className="run-actions run-flyout-actions">{openTicket}</div>}
  </div>;
}
