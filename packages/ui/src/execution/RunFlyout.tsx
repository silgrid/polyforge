import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText, taskElapsed, workRow } from '@polyforge/contract';
import type { CardRow, TaskRow, WorkRow } from '@polyforge/contract';
import { HostError, hostJson, dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { SafeSessionMarkdown, toast } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { ReactNode } from 'react';
import { PrepDecision, submitAgain } from './PrepReady.tsx';
import { RetryButton } from './RetryButton.tsx';
import { runClient } from './run-client.ts';
import { LiveRun } from './LivePanels.tsx';
import { restartButler, type ButlerPending } from './butler-client.ts';
import type { RunSettingsHook, RunTicketButler } from './RunView.tsx';
import type { WorkLabels } from './ButlerAsk.tsx';

/** A ticket card (one in `awaiting_analysis` waits for its confirmation) or a running background task. */
export type RunCard = { kind: 'ticket'; row: CardRow } | { kind: 'task'; row: CardRow };
export const cardKey = (card: RunCard) => card.row.key;
export const cardRef = (card: RunCard) => card.kind === 'task' ? card.row.taskId ?? card.row.key
  : card.row.slug ?? card.row.wi ?? card.row.key;
/** A card's 「重试」: a ticket that did not start is submitted again, one whose butler is down gets its butler restarted. */
export function CardRetryButton({ row, onDone }: { row: CardRow; onDone: () => void }) {
  const wi = row.wi ?? '';
  return <RetryButton name={row.slug ?? wi} onDone={onDone} run={() => row.retry === 'butler'
    ? restartButler(row.profile, row.project, wi) : submitAgain({ wi, profile: row.profile, workspace: row.workspace })} />;
}
const isAnalysis = (card: RunCard) => card.kind === 'ticket' && card.row.status === 'awaiting_analysis';

function JobDetail({ row, phone, catalogs, renderStep, labels, asks, onAnswered, useSettings, ticketButler }: {
  row: CardRow; phone: boolean; catalogs?: SettingsHarnessCatalogs;
  renderStep: (session: string) => ReactNode;
  labels: WorkLabels; asks?: readonly ButlerPending[]; onAnswered: () => void;
  useSettings?: RunSettingsHook;
  ticketButler?: RunTicketButler;
}) {
  const project = row.project;
  const runs = useMemo(() => runClient(project), [project]);
  const read = useMemo(() => async (hub: string, wi: string, signal: AbortSignal) => {
    try {
      return await runs.read(hub, wi, signal);
    } catch (error) {
      if (error instanceof HostError && error.message.startsWith('Run not open')) return undefined;
      throw error;
    }
  }, [runs]);
  return <LiveRun hub={row.profile} wi={row.wi ?? ''} project={project} read={read} renderStep={renderStep} labels={labels} catalogs={catalogs}
    phone={phone} asks={asks} onAnswered={onAnswered} useSettings={useSettings} ticketButler={ticketButler}
    takingOver={row.waiting} notStarted={row.retry === 'submit' ? <CardRetryButton row={row} onDone={onAnswered} /> : undefined} />;
}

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

/** The body's 「分析」 section: the analysis's conclusion, up to the next second-level heading. */
export function analysisSection(content: string | undefined): string | undefined {
  const lines = (content ?? '').split('\n');
  const start = lines.findIndex(line => /^##\s*分析\s*$/.test(line.trim()));
  if (start < 0) return;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim() || undefined;
}

/** A work item waiting for its confirmation: the decision, then its analysis folded. */
function AnalysisDetail({ card, onDecided, onOpenWorkItem }: {
  card: CardRow; onDecided: () => void; onOpenWorkItem?: (wi: string) => void;
}) {
  const [read, setRead] = useState<{ value?: WorkRow; error?: string }>();
  const wi = card.wi ?? card.key;
  useEffect(() => {
    const controller = new AbortController();
    const path = `/api/polyforge/work-items/${encodeURIComponent(wi)}?${new URLSearchParams({ profile: card.profile, workspace: card.workspace })}`;
    void hostJson(path, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setRead({ value: workRow(data.item, false) }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [wi, card.profile, card.workspace]);
  const item = read?.value;
  const conclusion = analysisSection(item?.content);
  const cardLine = card.slug ?? wi;
  return <>
    <p className="run-muted">{[item?.project ?? card.project, '等你确认'].join(' · ')}</p>
    {!read ? <p className="run-muted" role="status">正在读取工单…</p>
      : !item ? <p className="run-error" role="alert">无法读取工单：{read.error}</p>
      : <>
        <PrepDecision item={item} workspace={card.workspace} onDecided={({ state, reason }) => {
          // The ticket's card may be gone, and this detail with it: the toast keeps the reason.
          if (state === 'after_ready') toast(`${cardLine} 没有跑起来，可到工单页查看并重试：${reason}`, { tone: 'error', durationMs: 12_000 });
          if (state === 'after_ready' || state === 'accepted') onDecided();
        }} />
        <details className="run-section run-analysis-fold">
          <summary>分析结论</summary>
          {conclusion ? <div className="run-analysis"><SafeSessionMarkdown text={conclusion} /></div> : <p className="run-muted">正文里没有「分析」一节。</p>}
        </details>
      </>}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenWorkItem(wi)}>打开工单</button></div>}
  </>;
}

/**
 * The detail of one running card, beside the 运行态 panel on its left (a desktop) or over the whole screen (a phone).
 * Not modal: the panel stays usable; Esc or 关闭 closes it.
 */
export function RunFlyout({ card, anchor, phone, catalogs, onClose, onDecided, onOpenWorkItem, onOpenTask, labels, asks, onAnswered, useSettings, ticketButler, renderStep }: {
  card: RunCard; anchor: React.RefObject<HTMLElement | null>; phone: boolean; catalogs?: SettingsHarnessCatalogs; onClose: () => void;
  /** A waiting card was decided: the cards are read again. */
  onDecided: () => void;
  onOpenWorkItem?: (wi: string) => void; onOpenTask?: (task: TaskRow) => void;
  /** The work-item display vocabulary, injected by the shell; see WorkLabels. */
  labels: WorkLabels;
  /** The owner's unanswered questions of this ticket, and what is read again after an answer or a retry: see RunView. */
  asks?: readonly ButlerPending[];
  onAnswered: () => void;
  /** The per-step dispatch settings hook (ui/workspace's StepSettings), injected: see JobDetail. */
  useSettings?: RunSettingsHook;
  ticketButler?: RunTicketButler;
  /** Renders a Step session by id in the app's record-mode SessionPanel: see RunView. */
  renderStep: (session: string) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const analysis = isAnalysis(card);
  const wide = card.kind === 'ticket' && !analysis;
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
      if (!wide) {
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
  }, [anchor, phone, wide]);
  // Focus moves in when a card opens, not when a refresh brings the same card again.
  const key = cardKey(card);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, [key]);
  const ticket = card.kind === 'ticket' && !analysis;
  const title = card.kind === 'task'
    ? (card.row.goal ?? '').split('\n')[0] || card.row.taskId || ''
    : (card.row.goal ?? '') || cardRef(card);
  const canOpenWorkItem = ticket && Boolean(onOpenWorkItem && card.row.wi);
  const openWorkItem = () => { if (onOpenWorkItem && card.row.wi) onOpenWorkItem(card.row.wi); };
  const fill = ticket && Boolean(ticketButler);
  return <div ref={box} className="run-flyout" role="dialog" aria-label={`${analysis ? '确认详情' : '运行详情'} ${cardRef(card)}`} tabIndex={-1}
    data-phone={phone || undefined} data-fill={fill || undefined} style={place}
    onKeyDown={event => {
      // An input method's Esc ends its composition only.
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (!(event.target instanceof Element && event.target.closest('dialog'))) { event.stopPropagation(); onClose(); }
    }}>
    <header className="run-flyout-head">
      <div className="run-flyout-heading">
        <p className="run-flyout-meta">
          <b className="run-flyout-ref">{cardRef(card)}</b>
          {labels.workStatus({ value: card.row.status })}
        </p>
        <h3 title={title}>{title}</h3>
      </div>
      {canOpenWorkItem && !phone && <button type="button" className="shell-button run-flyout-open" onClick={openWorkItem}>打开工单</button>}
      <button type="button" className="shell-button run-flyout-close" onClick={onClose} aria-label="关闭运行详情">✕</button>
    </header>
    {card.row.reason && card.row.retry !== 'butler' && <p className="run-muted run-flyout-reason">{card.row.reason}</p>}
    {ticket ? <JobDetail key={key} row={card.row} phone={phone} catalogs={catalogs} renderStep={renderStep}
      labels={labels} asks={asks} onAnswered={onAnswered} useSettings={useSettings} ticketButler={ticketButler} />
      : analysis ? <AnalysisDetail key={key} card={card.row} onOpenWorkItem={onOpenWorkItem}
        onDecided={() => { onDecided(); onClose(); }} />
      : <TaskDetail row={card.row} catalogs={catalogs} onOpenTask={onOpenTask} labels={labels} />}
    {canOpenWorkItem && phone && <div className="run-actions run-flyout-actions">
      <button type="button" className="shell-button run-flyout-open" onClick={openWorkItem}>打开工单</button>
    </div>}
  </div>;
}
