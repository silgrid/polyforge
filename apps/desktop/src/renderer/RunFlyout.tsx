import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import type { JobRow, TaskRow } from '../../../../packages/contract/src/index.ts';
import type { WorkRow } from '../../../../packages/contract/src/index.ts';
import { taskElapsed, workRow } from '../../../../packages/contract/src/index.ts';
import { hostJson } from '@polyforge/ui/kit/browser';
import { SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { readRun } from './butler-client.ts';
import type { RunView } from './butler-client.ts';
import { RunDag, runCounts } from './RunDag.tsx';
import { StepSettings } from './StepSettings.tsx';
import { StepTranscript } from './StepTranscript.tsx';
import { candidateLabel, stepLabel, useDispatchModels, WorkStatus } from './WorkStepPreview.tsx';
import { dispatchClient, PrepDecision, transcriptSource } from './WorkItemParts.tsx';
import { usePoll } from '@polyforge/ui/kit/browser';
import { LiveRun } from '@polyforge/ui/execution';

/** `analysis`: a work item whose analysis waits for the owner (needs_owner), read through one workspace that maps it. */
export type RunCard = { kind: 'job'; row: JobRow } | { kind: 'task'; row: TaskRow } | { kind: 'analysis'; row: WorkRow; workspace: string };
export const cardKey = (card: RunCard) => card.kind === 'job' ? `job:${card.row.profile}:${card.row.wi}` : `${card.kind}:${card.row.profile}:${card.row.id}`;
export const cardRef = (card: RunCard) => card.kind === 'job' ? card.row.slug : card.kind === 'analysis' ? card.row.slug ?? card.row.id : card.row.id;

/** How often an open detail reads its run again. */
const pollMs = 10_000;
const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const tokenText = (value?: number) => value === undefined ? '?' : tokens.format(value);

function useRun(wi: string, profile: string) {
  const [read, setRead] = useState<{ value?: RunView; error?: string }>();
  usePoll(async signal => {
    try {
      const value = await readRun(wi, profile, signal);
      if (!signal.aborted) setRead({ value });
    } catch (error) {
      if (!signal.aborted) setRead(current => ({ value: current?.value, error: errorText(error) }));
    }
  }, pollMs, [wi, profile]);
  return read;
}

function Rounds({ run }: { run: RunView }) {
  const later = run.lane.steps.filter(step => !step.fixup_only && !step.rewind_only && !run.runs[step.id] && step.id !== run.currentStep);
  return <section className="run-section" aria-label="每一轮">
    <h4>每一轮</h4>
    <ol className="run-rounds">
      {run.rounds.map(round => <li key={round.round}>
        <b>第 {round.round} 轮</b>：{round.steps.map((step, index) => <span key={`${step.step}:${index}`} className="run-round-step" data-status={step.status}>
          {index > 0 && ' → '}{step.step}{step.durationMs !== undefined && ` ${formatDuration(step.durationMs)}`}
          {' '}<WorkStatus value={step.status} />{step.reason && <span className="run-round-reason">：{step.reason}</span>}
        </span>)}
      </li>)}
      {later.length > 0 && <li className="run-muted">后续：{later.map(step => step.id).join(' · ')}</li>}
    </ol>
  </section>;
}

function JobDetail({ row, phone, modelScope, onOpenWorkItem }: { row: JobRow; phone: boolean; modelScope?: string; onOpenWorkItem?: (wi: string) => void }) {
  const read = useRun(row.wi, row.profile);
  const models = useDispatchModels(modelScope);
  const dispatch = useMemo(() => dispatchClient(row.wi, row.profile, undefined), [row.wi, row.profile]);
  const transcript = useMemo(() => transcriptSource(row.wi, row.profile, undefined), [row.wi, row.profile]);
  const run = read?.value;
  const current = run?.currentStep ?? row.currentStep;
  const elapsed = run?.startedAt ? Date.now() - Date.parse(run.startedAt) : undefined;
  const meta = [run?.project ?? row.project, run?.executor && `执行人 ${run.executor}`, run?.local === undefined ? undefined : run.local ? '本机' : '其他机器',
    elapsed !== undefined && elapsed > 0 && `运行中 ${formatDuration(elapsed)}`, run && `车道 ${run.lane.name}`].filter(Boolean).join(' · ');
  const lastRound = run?.rounds.at(-1);
  const rewound = run?.rounds.some(round => round.steps.some(step => step.step === current && step.status === 'failed_gate'));
  return <>
    {meta && <p className="run-muted">{meta}</p>}
    <dl className="run-kv">
      <dt>当前步骤</dt><dd>{current ? stepLabel(current) : '—'}{current && run?.runs[current] ? `（第 ${run.runs[current]} 次${rewound ? '，上一轮被打回' : ''}）` : ''}</dd>
      {row.model && <><dt>模型</dt><dd title={row.model}>{candidateLabel(row.model, models?.catalogs)}</dd></>}
      {run?.tokens && <><dt>token</dt><dd>输入 {tokenText(run.tokens.input)} · 缓存 {tokenText(run.tokens.cacheRead)} · 输出 {tokenText(run.tokens.output)}</dd></>}
      {run?.branch && <><dt>分支</dt><dd><code>{run.branch.name}</code>{run.branch.commits !== undefined && ` · ${run.branch.commits} 个提交`}</dd></>}
      {lastRound && <><dt>轮次</dt><dd>第 {lastRound.round} 轮</dd></>}
    </dl>
    {!run ? read?.error ? <p className="run-error" role="alert">无法读取运行详情：{read.error}</p> : <p className="run-muted" role="status">正在读取运行详情…</p>
      : <>
        {read?.error && <p className="run-error" role="alert">刷新失败，显示的是上一次读到的：{read.error}</p>}
        <section className="run-section" aria-label="车道步骤图">
          <h4>车道 DAG（{run.lane.name}） <small className="run-counts">{runCounts(run)}</small></h4>
          <div className="run-dag-scroll"><RunDag run={run} /></div>
          <p className="run-muted run-legend">实线红箭头＝已发生的打回（带次数）；淡虚线＝可能的打回路径（最多 {run.lane.max_rewinds} 次，用完搁置等人）；
            ×N＝这一步跑了几次，●＝正在跑；灰色虚线框＝已设为跳过。</p>
        </section>
      </>}
    {/* pf override answers without the run view: the settings stay usable while it cannot be read. */}
    <StepSettings client={dispatch} models={models} current={current} overrides={run?.overrides ?? {}} readOnly={phone} refresh={0} />
    {run && <Rounds run={run} />}
    {current && <section className="run-section" aria-label="当前 agent 实时">
      <h4>当前 agent 实时</h4>
      <StepTranscript key={`${row.wi}:${current}`} source={transcript} step={current} startable />
    </section>}
    {run && run.logTail.length > 0 && <section className="run-section" aria-label="日志尾部">
      <h4>日志尾部</h4>
      <pre className="run-log" tabIndex={0}>{run.logTail.join('\n')}</pre>
    </section>}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenWorkItem(row.wi)}>打开工单</button></div>}
  </>;
}

function TaskDetail({ row, onOpenTask }: { row: TaskRow; onOpenTask?: (task: TaskRow) => void }) {
  const elapsed = taskElapsed(row);
  return <>
    <dl className="run-kv">
      <dt>任务</dt><dd>{row.id}</dd>
      <dt>项目</dt><dd>{row.project}</dd>
      <dt>AIHub</dt><dd>{row.profile}</dd>
      {row.model && <><dt>模型</dt><dd title={row.model}>{candidateLabel(row.model)}</dd></>}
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
function AnalysisDetail({ row, workspace, onDecided, onOpenWorkItem }: {
  row: WorkRow; workspace: string; onDecided: () => void; onOpenWorkItem?: (wi: string) => void;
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
        <section className="run-section" aria-label="分析结论">
          <h4>分析结论</h4>
          {conclusion ? <div className="run-analysis"><SafeSessionMarkdown text={conclusion} /></div> : <p className="run-muted">正文里没有「分析」一节。</p>}
        </section>
        <PrepDecision wi={item.id} profile={item.profile} workspace={workspace} aiStarted={item.approval === true} onDecided={onDecided}
          suggested={item.bundle ? undefined : item.suggestedLane ?? ''} asks={item.prepAsks} />
      </>}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={() => onOpenWorkItem(row.id)}>打开工单</button></div>}
  </>;
}

/**
 * The detail of one running card, beside the 运行态 panel on its left (a desktop) or over the whole screen (a phone).
 * Not modal: the panel stays usable; Esc or 关闭 closes it.
 */
export type RunClient = Pick<React.ComponentProps<typeof LiveRun>, 'read' | 'readHistory'>;

export function RunFlyout({ card, anchor, phone, modelScope, onClose, onDecided, onOpenWorkItem, onOpenTask, runs }: {
  runs?: RunClient;
  card: RunCard; anchor: React.RefObject<HTMLElement | null>; phone: boolean; modelScope?: string; onClose: () => void;
  /** An analysis card was decided: the cards are read again. */
  onDecided: () => void;
  onOpenWorkItem?: (wi: string) => void; onOpenTask?: (task: TaskRow) => void;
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
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <header className="run-flyout-head">
      <h3 title={title}>{title}</h3>
      <WorkStatus value={card.row.status} />
      <button type="button" className="shell-button run-flyout-close" onClick={onClose} aria-label="关闭运行详情">✕ 关闭</button>
    </header>
    {card.kind === 'job' && runs ? <div className="run-detail"><LiveRun key={key} {...runs} hub={card.row.profile} wi={card.row.wi} />
      {onOpenWorkItem && <button className="shell-button" onClick={() => onOpenWorkItem(card.row.wi)}>打开工单</button>}</div>
      : card.kind === 'job' ? <JobDetail key={cardKey(card)} row={card.row} phone={phone} modelScope={modelScope} onOpenWorkItem={onOpenWorkItem} />
      : card.kind === 'analysis' ? <AnalysisDetail key={cardKey(card)} row={card.row} workspace={card.workspace} onOpenWorkItem={onOpenWorkItem}
        onDecided={() => { onDecided(); onClose(); }} />
      : <TaskDetail row={card.row} onOpenTask={onOpenTask} />}
  </div>;
}
