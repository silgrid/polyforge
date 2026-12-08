import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText } from '../shared/contract.ts';
import type { JobRow, TaskRow } from '../shared/contract.ts';
import { taskElapsed } from '../shared/jobs-wire.ts';
import { dateMinute, formatDuration } from './format.ts';
import { readRun } from './butler-client.ts';
import type { RunView } from './butler-client.ts';
import { RunDag, runCounts } from './RunDag.tsx';
import { StepSettings } from './StepSettings.tsx';
import { StepTranscript } from './StepTranscript.tsx';
import { candidateLabel, stepLabel, useDispatchModels, WorkStatus } from './WorkStepPreview.tsx';
import { dispatchClient, transcriptSource } from './WorkItemsView.tsx';
import { usePoll } from './poll.ts';

export type RunCard = { kind: 'job'; row: JobRow } | { kind: 'task'; row: TaskRow };
export const cardKey = (card: RunCard) => card.kind === 'job' ? `job:${card.row.profile}:${card.row.wi}` : `task:${card.row.profile}:${card.row.id}`;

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
        <StepSettings client={dispatch} models={models} current={current} overrides={run.overrides} readOnly={phone} refresh={0} />
        <Rounds run={run} />
      </>}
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

/**
 * The detail of one running card, beside the 运行态 panel on its left (a desktop) or over the whole screen (a phone).
 * Not modal: the panel stays usable; Esc or 关闭 closes it.
 */
export function RunFlyout({ card, anchor, phone, modelScope, onClose, onOpenWorkItem, onOpenTask }: {
  card: RunCard; anchor: React.RefObject<HTMLElement | null>; phone: boolean; modelScope?: string; onClose: () => void;
  onOpenWorkItem?: (wi: string) => void; onOpenTask?: (task: TaskRow) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [right, setRight] = useState<number>();
  useLayoutEffect(() => {
    if (phone) return;
    const place = () => {
      const left = anchor.current?.getBoundingClientRect().left;
      if (left !== undefined) setRight(Math.max(0, window.innerWidth - left + 12));
    };
    place();
    const resize = new ResizeObserver(place);
    if (anchor.current) resize.observe(anchor.current);
    window.addEventListener('resize', place);
    return () => { resize.disconnect(); window.removeEventListener('resize', place); };
  }, [anchor, phone]);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, [card.kind, card.row]);
  const title = card.kind === 'job' ? `${card.row.slug}${card.row.goal ? ` ${card.row.goal}` : ''}` : card.row.goal.split('\n')[0] || card.row.id;
  return <div ref={box} className="run-flyout" role="dialog" aria-label={`运行详情 ${card.kind === 'job' ? card.row.slug : card.row.id}`} tabIndex={-1}
    data-phone={phone || undefined} style={right === undefined ? undefined : { right } as CSSProperties}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <header className="run-flyout-head">
      <h3 title={title}>{title}</h3>
      <WorkStatus value={card.row.status} />
      <button type="button" className="shell-button run-flyout-close" onClick={onClose} aria-label="关闭运行详情">✕ 关闭</button>
    </header>
    {card.kind === 'job' ? <JobDetail key={cardKey(card)} row={card.row} phone={phone} modelScope={modelScope} onOpenWorkItem={onOpenWorkItem} />
      : <TaskDetail row={card.row} onOpenTask={onOpenTask} />}
  </div>;
}
