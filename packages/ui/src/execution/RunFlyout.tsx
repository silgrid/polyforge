import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText } from '@polyforge/contract';
import type { JobRow, TaskRow } from '@polyforge/contract';
import type { WorkRow } from '@polyforge/contract';
import { taskElapsed, workRow } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { ReactNode } from 'react';
import { PrepDecision } from './PrepReady.tsx';
import type { PrepLanes } from './PrepReady.tsx';
import { runClient } from './run-client.ts';
import { LiveRun } from './LivePanels.tsx';
import { readRunSummary, type RunSummary, type ButlerPending } from './butler-client.ts';
import type { AskJump, WorkLabels } from './ButlerAsk.tsx';

/** `analysis`: a work item whose analysis waits for the owner (needs_owner), read through one workspace that maps it. */
export type RunCard = { kind: 'job'; row: JobRow } | { kind: 'task'; row: TaskRow } | { kind: 'analysis'; row: WorkRow; workspace: string };
export const cardKey = (card: RunCard) => card.kind === 'job' ? `job:${card.row.profile}:${card.row.wi}` : `${card.kind}:${card.row.profile}:${card.row.id}`;
export const cardRef = (card: RunCard) => card.kind === 'job' ? card.row.slug : card.kind === 'analysis' ? card.row.slug ?? card.row.id : card.row.id;

function JobDetail({ row, phone, catalogs, onOpenWorkItem, renderStep, labels, asks, onAskJump, stepSettings }: {
  row: JobRow; phone: boolean; catalogs?: SettingsHarnessCatalogs; onOpenWorkItem?: (wi: string) => void;
  renderStep: (session: string) => ReactNode;
  labels: WorkLabels; asks?: readonly ButlerPending[]; onAskJump?: (target: AskJump) => void;
  /** The per-step dispatch table (ui/workspace's StepSettings), injected: ui-execution cannot depend on ui-workspace. */
  stepSettings?: (row: JobRow, phone: boolean) => ReactNode;
}) {
  const [summary, setSummary] = useState<RunSummary>();
  useEffect(() => {
    const controller = new AbortController();
    void readRunSummary(row.wi, row.profile, controller.signal).then(value => {
      if (!controller.signal.aborted) setSummary(value);
    }, () => { /* The ledger and step settings load independently of the watch summary. */ });
    return () => controller.abort();
  }, [row.wi, row.profile, row.currentStep]);
  const project = row.project ?? row.slug.replace(/#\d+$/, '');
  const runs = useMemo(() => runClient(project), [project]);
  return <>
    {summary && <p className="run-muted">{[summary.executor && `执行人 ${summary.executor}`,
      summary.local === undefined ? undefined : summary.local ? '本机' : '其他机器'].filter(Boolean).join(' · ')}</p>}
    <dl className="run-kv">
      <dt>当前步骤</dt><dd>{row.currentStep ? labels.stepLabel(row.currentStep) : '—'}</dd>
      {row.model && <><dt>模型</dt><dd title={row.model}>{labels.candidateLabel(row.model, catalogs)}</dd></>}
    </dl>
    <LiveRun {...runs} hub={row.profile} wi={row.wi} renderStep={renderStep} asks={asks} onAskJump={onAskJump} stepLabel={labels.stepLabel} />
    {stepSettings?.(row, phone)}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenWorkItem(row.wi)}>打开工单</button></div>}
  </>;
}

function TaskDetail({ row, catalogs, onOpenTask, labels }: {
  row: TaskRow; catalogs?: SettingsHarnessCatalogs; onOpenTask?: (task: TaskRow) => void; labels: WorkLabels;
}) {
  const elapsed = taskElapsed(row);
  return <>
    <dl className="run-kv">
      <dt>任务</dt><dd>{row.id}</dd>
      <dt>项目</dt><dd>{row.project}</dd>
      <dt>AIHub</dt><dd>{row.profile}</dd>
      {row.model && <><dt>模型</dt><dd title={row.model}>{labels.candidateLabel(row.model, catalogs)}</dd></>}
      {row.startedAt && <><dt>开始时间</dt><dd>{dateMinute(row.startedAt)}</dd></>}
      {elapsed !== undefined && <><dt>已运行</dt><dd>{formatDuration(elapsed)}</dd></>}
    </dl>
    <section className="run-section" aria-label="报告摘要"><h4>报告摘要</h4>
      {row.summary ? <pre className="run-log" tabIndex={0}>{row.summary}</pre> : <p className="run-muted">暂无报告输出</p>}</section>
    {onOpenTask && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenTask(row)}>在任务页查看</button></div>}
  </>;
}

/** The body's 「分析」 section: the analysis's conclusion, up to the next second-level heading. */
export function analysisSection(content: string | undefined): string | undefined {
  const lines = (content ?? '').split('\n');
  const start = lines.findIndex(line => /^##\s*分析\s*$/.test(line.trim()));
  if (start < 0) return;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim() || undefined;
}

/** A work item whose analysis waits for the owner: the conclusion and the existing preparation decision (放行 or 回答). */
function AnalysisDetail({ row, workspace, onDecided, onOpenWorkItem, lanes }: {
  row: WorkRow; workspace: string; onDecided: () => void; onOpenWorkItem?: (wi: string) => void; lanes?: PrepLanes;
}) {
  const [read, setRead] = useState<{ value?: WorkRow; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const path = `/api/polyforge/work-items/${encodeURIComponent(row.id)}?${new URLSearchParams({ profile: row.profile, workspace })}`;
    void hostJson(path, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setRead({ value: workRow(data.item, false) }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [row.id, row.profile, workspace]);
  const item = read?.value;
  const conclusion = analysisSection(item?.content);
  return <>
    <p className="run-muted">{[row.project, '分析已完成，等你确认'].join(' · ')}</p>
    {!read ? <p className="run-muted" role="status">正在读取分析…</p>
      : !item ? <p className="run-error" role="alert">无法读取分析：{read.error}</p>
      : <>
        <PrepDecision project={item.project} wi={item.id} profile={item.profile} workspace={workspace} aiStarted={item.approval === true} onDecided={onDecided}
          suggested={item.bundle ? undefined : item.suggestedLane ?? ''} asks={item.prepAsks} lanes={lanes}
          brief={item.brief} title={item.goal || item.slug || item.id} />
        <details className="run-section run-analysis-fold">
          <summary>分析结论</summary>
          {conclusion ? <div className="run-analysis"><SafeSessionMarkdown text={conclusion} /></div> : <p className="run-muted">正文里没有「分析」一节。</p>}
        </details>
      </>}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenWorkItem(row.id)}>打开工单</button></div>}
  </>;
}

/**
 * The detail of one running card, beside the 运行态 panel on its left (a desktop) or over the whole screen (a phone).
 * Not modal: the panel stays usable; Esc or 关闭 closes it.
 */
export function RunFlyout({ card, anchor, phone, catalogs, onClose, onDecided, onOpenWorkItem, onOpenTask, labels, asks, onAskJump, stepSettings, renderStep, lanes }: {
  card: RunCard; anchor: React.RefObject<HTMLElement | null>; phone: boolean; catalogs?: SettingsHarnessCatalogs; onClose: () => void;
  /** An analysis card was decided: the cards are read again. */
  onDecided: () => void;
  onOpenWorkItem?: (wi: string) => void; onOpenTask?: (task: TaskRow) => void;
  /** The work-item display vocabulary, injected by the shell; see WorkLabels. */
  labels: WorkLabels;
  /** The owner's unanswered questions of this run, and how they jump to their cards: see LiveRun. */
  asks?: readonly ButlerPending[];
  onAskJump?: (target: AskJump) => void;
  /** The per-step dispatch table (ui/workspace's StepSettings), injected: see JobDetail. */
  stepSettings?: (row: JobRow, phone: boolean) => ReactNode;
  /** The lanes a person may bind to an analysed work item filed without one: see PrepDecision. */
  lanes?: PrepLanes;
  /** Renders a Step session by id in the app's record-mode SessionPanel: see RunDetail. */
  renderStep: (session: string) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const job = card.kind === 'job';
  const [place, setPlace] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      if (phone) {
        setPlace({ top: rect.top });
        return;
      }
      const beside = Math.max(0, window.innerWidth - rect.left + 12);
      if (!job) {
        setPlace({ right: beside });
        return;
      }
      // Keep the detail readable if the panel leaves too little space beside it.
      const right = Math.min(beside, Math.max(12, window.innerWidth - 320 - 12));
      setPlace({ right, width: Math.min(812, window.innerWidth - right - 12), minWidth: 0 });
    };
    place();
    const resize = new ResizeObserver(place);
    if (anchor.current) resize.observe(anchor.current);
    window.addEventListener('resize', place);
    return () => { resize.disconnect(); window.removeEventListener('resize', place); };
  }, [anchor, phone, job]);
  // Focus moves in when a card opens, not when a refresh brings the same card again.
  const key = cardKey(card);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, [key]);
  const title = card.kind === 'task' ? card.row.goal.split('\n')[0] || card.row.id : `${cardRef(card)}${card.row.goal ? ` ${card.row.goal}` : ''}`;
  return <div ref={box} className="run-flyout" role="dialog" aria-label={`${card.kind === 'analysis' ? '分析详情' : '运行详情'} ${cardRef(card)}`} tabIndex={-1}
    data-phone={phone || undefined} style={place}
    onKeyDown={event => { if (event.key === 'Escape' && !(event.target instanceof Element && event.target.closest('dialog'))) { event.stopPropagation(); onClose(); } }}>
    <header className="run-flyout-head">
      <h3 title={title}>{title}</h3>
      {labels.workStatus({ value: card.row.status })}
      <button type="button" className="shell-button run-flyout-close" onClick={onClose} aria-label="关闭运行详情">✕ 关闭</button>
    </header>
    {card.kind === 'job' ? <JobDetail key={key} row={card.row} phone={phone} catalogs={catalogs} onOpenWorkItem={onOpenWorkItem} renderStep={renderStep}
      labels={labels} asks={asks} onAskJump={onAskJump} stepSettings={stepSettings} />
      : card.kind === 'analysis' ? <AnalysisDetail key={cardKey(card)} row={card.row} workspace={card.workspace} lanes={lanes} onOpenWorkItem={onOpenWorkItem}
        onDecided={() => { onDecided(); onClose(); }} />
      : <TaskDetail row={card.row} catalogs={catalogs} onOpenTask={onOpenTask} labels={labels} />}
  </div>;
}
