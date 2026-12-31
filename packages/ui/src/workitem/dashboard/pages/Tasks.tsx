import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { AgentsReply, FailReason, TaskRun } from '@polyforge/contract';
import { formatDuration, relativeTime, usePolledRead, zonedDayMinute } from '@polyforge/ui/kit/browser';
import { Loading, ReadError } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, HubOption } from '../board.ts';
import { failReasonLabels, projectDisplay } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, RankBars, RecentTicks, seriesTable } from '../charts/index.ts';
import type { ChartTone, RecentTick } from '../charts/index.ts';
import { FailuresSplit, GridTable, PickedChip, slicePage, StepTrack, TablePager, Tile, ViewToggle } from '../parts/index.ts';
import type { StepTrackItem } from '../parts/index.ts';
import { pollEveryMs } from '../reads.ts';
import { everyWord, sinceText, unprojectedText } from '../words.ts';
import { buildTasksModel, taskDurationMs } from './tasks-model.ts';
import type { TaskDefRow, TasksModel } from './tasks-model.ts';
import './tasks.css';

const RUNS_PER_PAGE = 8;
const DEF_COLUMNS = ['名字', '多久一次', '最近几次', '成了几次', '一次多久', '下次'] as const;
const RUN_COLUMNS = ['任务', '走到第几步', '结果', '用了多久', '什么时候'] as const;

type CardCtx = { page: DashboardPageProps; model: TasksModel };

const taskStateText: Readonly<Record<TaskRun['state'], string>> = {
  running: '在跑',
  waiting: '等回答',
  done: '做完',
  failed: '没做成',
  stopped: '被停下',
  broken: '中途断了',
};

function stateLabel(task: TaskRun): string {
  return task.state === 'failed' ? `没做成 · ${failReasonLabels[task.why ?? 'other']}` : taskStateText[task.state];
}

function tickTone(state: TaskRun['state']): ChartTone {
  return state === 'failed' ? 'bad' : state === 'waiting' ? 'low' : state === 'done' ? 'good' : 'c0';
}

function nextLabel(row: TaskDefRow, now: number): string {
  if (row.kind !== 'timer') return '手动开始';
  if (row.paused) return '已暂停';
  if (!row.enabled) return '已停用';
  return row.next === undefined ? '—' : zonedDayMinute(row.next, row.zone, now);
}

function stepMeta(task: TaskRun): { steps: StepTrackItem[]; text: string } | undefined {
  const steps = task.steps;
  if (!steps?.length) return undefined;
  const items: StepTrackItem[] = steps.map(step => ({
    name: step.name,
    state: step.state === 'now' && task.state === 'waiting' ? 'wait' : step.state,
  }));
  if (task.state === 'done') return { steps: items, text: `全部 ${steps.length} 步` };
  const idx = steps.findIndex(step => step.state === 'now' || step.state === 'failed');
  const current = idx >= 0 ? idx : steps.length - 1;
  return { steps: items, text: `第 ${current + 1}/${steps.length} 步 · ${steps[current]!.name}` };
}

function activeStepName(task: TaskRun, hubs: readonly HubOption[]): string {
  if (task.state === 'waiting') return '等回答';
  const current = task.steps?.find(step => step.state === 'now');
  return current ? current.name : task.project ? projectDisplay(task.project, hubs) : '在跑';
}

function TrendCard({ page, model, since }: CardCtx & { since?: number }) {
  const [showTable, setShowTable] = useState(false);
  const title = `${everyWord(page.filter.range)}跑了几次`;
  const note = [
    sinceText(since, page.filter.from),
    `共 ${model.inRange.length} 次，做完 ${model.goodCount} 次`,
    unprojectedText(model.unprojectedCount),
  ].filter(Boolean).join('，');
  const side = <>
    <ChartLegend items={[{ label: '做完', color: 'good' }, { label: '没做成', color: 'bad' }, { label: '还没结束', color: 'c0' }]} />
    <ViewToggle table={showTable} onToggle={() => setShowTable(value => !value)} />
  </>;
  return <Tile cols={8} title={title} note={note} side={side}>
    {showTable
      ? <DataTable data={seriesTable(model.buckets, model.series)} />
      : <ColumnsChart
        rows={model.buckets}
        series={model.series}
        label="任务跑了几次"
        height={page.phone ? 210 : 286}
        keptSince={since}
        onSelect={(row, index) => page.onOpenDrawer({ kind: 'list', title: row.title ?? row.label, tasks: model.bucketRuns[index] ?? [] })}
      />}
  </Tile>;
}

function ComingCard({ page, model }: CardCtx) {
  const { now, hubs, onOpenSession } = page;
  return <Tile cols={4} title="在跑和接下来">
    {model.open.length + model.upcoming.length > 0
      ? <ol className="tasks-coming">
        {model.open.map(task => <li key={task.id} data-live={task.state}>
          <time>{task.state === 'waiting' ? '等着' : '在跑'}</time>
          {task.session
            ? <button type="button" className="tasks-coming-item" onClick={() => onOpenSession(task.session!)}>
              <strong>{task.name}</strong><small>{activeStepName(task, hubs)}</small>
            </button>
            : <span className="tasks-coming-item"><strong>{task.name}</strong><small>{activeStepName(task, hubs)}</small></span>}
        </li>)}
        {model.upcoming.map(item => <li key={`next-${item.def}`}>
          <time>{nextLabel(item, now)}</time>
          <span className="tasks-coming-item">
            <strong>{item.name}</strong>
            {item.project && <small>{projectDisplay(item.project, hubs)}</small>}
          </span>
        </li>)}
      </ol>
      : <p className="blank">没有定好的任务。</p>}
  </Tile>;
}

function DefsCard({ page, model, pickedDef, onToggleDef }: CardCtx & { pickedDef?: string; onToggleDef: (def: string) => void }) {
  const { now, hubs } = page;
  const buildTicks = (row: TaskDefRow): RecentTick[] => row.recent.map(run => {
    const duration = taskDurationMs(run, now);
    return {
      key: run.id,
      duration: duration ?? 0,
      state: run.state,
      tip: {
        title: row.name,
        rows: [{ tone: tickTone(run.state), label: stateLabel(run), value: duration !== undefined ? formatDuration(duration, true) : '没记' }],
        foot: relativeTime(run.at, now, 'page'),
      },
    };
  });
  return <Tile title="工作流和定时器" note={`${model.defs.length} 个，竖条越高用时越长`} rows>
    {model.defs.length > 0
      ? <GridTable cols="defs" columns={DEF_COLUMNS}>
        {model.defs.map(row => <button
          key={row.def}
          type="button"
          className="gt-row tasks-table-row"
          aria-pressed={pickedDef === row.def}
          onClick={() => onToggleDef(row.def)}
        >
          <span className="gt-main">
            <strong>{row.name}</strong>
            <small>{row.kind === 'timer' ? '定时器' : '工作流'}{row.project ? ` · ${projectDisplay(row.project, hubs)}` : ''}</small>
            {row.skipText && <small className="tasks-skip">{row.skipText}</small>}
          </span>
          <span>{row.schedule}{row.slowing && <small className="tasks-slow-inline"> · 最近变慢</small>}</span>
          <span>{row.recent.length > 0 ? <RecentTicks items={buildTicks(row)} /> : <small>没跑过</small>}</span>
          <span>{row.runs > 0 ? `${row.done} / ${row.runs}` : '没跑过'}</span>
          <span>{row.medianMs !== undefined ? formatDuration(row.medianMs, true) : '—'}{row.slowing && <small className="tasks-slow">最近变慢</small>}</span>
          <span>{nextLabel(row, now)}</span>
        </button>)}
      </GridTable>
      : <p className="blank">这里没有任务。</p>}
  </Tile>;
}

function FailuresCard({ model, onToggleWhy, onToggleDef }: {
  model: TasksModel;
  onToggleWhy: (why: FailReason) => void;
  onToggleDef: (def: string) => void;
}) {
  const { failures } = model;
  const topFail = failures.reasons[0]?.why;
  return <Tile title="没做成的原因" note={topFail ? `出错 ${failures.total} 次，${failReasonLabels[topFail]}最多` : undefined}>
    {failures.total > 0
      ? <FailuresSplit
        className="tasks-why"
        worstTitle="哪个任务最常没做成"
        reasons={failures.reasons.map(item => ({
          key: item.why,
          name: failReasonLabels[item.why],
          value: item.count,
          color: 'bad',
          onClick: () => onToggleWhy(item.why),
        }))}
        worst={failures.byTask.map(item => ({
          key: item.def,
          name: item.name,
          value: item.count,
          color: 'bad',
          extra: `${failReasonLabels[item.topWhy]}最多`,
          onClick: () => onToggleDef(item.def),
        }))}
      />
      : <p className="blank">这段时间都做成了。</p>}
  </Tile>;
}

function RunsCard({ page, sectionRef, runs, listPage, pickedDefName, pickedWhy, onClearDef, onClearWhy, onTurnPage }: {
  page: DashboardPageProps;
  sectionRef: RefObject<HTMLElement | null>;
  runs: readonly TaskRun[];
  listPage: number;
  pickedDefName?: string;
  pickedWhy?: FailReason;
  onClearDef: () => void;
  onClearWhy: () => void;
  onTurnPage: (next: number) => void;
}) {
  const { now, hubs, onOpenSession } = page;
  const paged = slicePage(runs, listPage, RUNS_PER_PAGE);
  const side = (pickedDefName || pickedWhy) ? <>
    {pickedDefName && <PickedChip text={pickedDefName} onClear={onClearDef} />}
    {pickedWhy && <PickedChip text={failReasonLabels[pickedWhy]} onClear={onClearWhy} />}
  </> : undefined;
  return <Tile title="最近的运行" note={`${runs.length} 次`} side={side} rows sectionRef={sectionRef}>
    {paged.rows.length > 0
      ? <GridTable cols="runs" columns={RUN_COLUMNS}>
        {paged.rows.map(run => {
          const step = stepMeta(run);
          const duration = taskDurationMs(run, now);
          const content = <>
            <span className="gt-main">
              <strong>{run.name}</strong>
              <small>{run.project ? projectDisplay(run.project, hubs) : '没有项目'}</small>
            </span>
            <span className="tasks-step">
              {step ? <><StepTrack steps={step.steps} /><small>{step.text}</small></> : <small>{run.kind === 'timer' ? '定时器' : '—'}</small>}
            </span>
            <span className="state" data-state={run.state === 'waiting' ? 'awaiting' : run.state}>
              <i />
              {stateLabel(run)}
              {(run.returned ?? 0) > 0 && <small className="tasks-rework-note">· 打回 {run.returned} 次</small>}
            </span>
            <span>{duration !== undefined ? formatDuration(duration, true) : '没记'}</span>
            <span>{relativeTime(run.at, now, 'page')}</span>
          </>;
          return run.session
            ? <button key={run.id} type="button" className="gt-row tasks-table-row" onClick={() => onOpenSession(run.session!)}>{content}</button>
            : <div key={run.id} className="gt-row tasks-table-row">{content}</div>;
        })}
      </GridTable>
      : <p className="blank">这段时间没有跑过。</p>}
    <TablePager slice={paged} onTurn={onTurnPage} />
  </Tile>;
}

export function Tasks(page: DashboardPageProps) {
  const { filter, now, reads, readAgents, focus, onClearFocus, onOpenDrawer } = page;
  const [pickedDef, setPickedDef] = useState<string | undefined>(focus);
  const [pickedWhy, setPickedWhy] = useState<FailReason | undefined>();
  const [listPage, setListPage] = useState(0);
  const runsCardRef = useRef<HTMLElement>(null);
  const scrolledFocus = useRef<string | undefined>(undefined);

  const loadAgents = useCallback((_key: string, _signal: AbortSignal) => readAgents!(), [readAgents]);
  const agentsRead = usePolledRead<AgentsReply>(readAgents ? 'agents' : undefined, loadAgents, pollEveryMs);
  const reply = reads.tasks.value;

  useEffect(() => {
    if (!focus) {
      scrolledFocus.current = undefined;
      return;
    }
    setPickedDef(focus);
    setPickedWhy(undefined);
    setListPage(0);
  }, [focus]);

  useEffect(() => {
    if (!focus || !reply || scrolledFocus.current === focus || !runsCardRef.current) return;
    scrolledFocus.current = focus;
    runsCardRef.current.scrollIntoView({ block: 'start' });
  }, [focus, reply]);

  useEffect(() => {
    setListPage(0);
  }, [filter.range, filter.project, pickedDef, pickedWhy]);

  const model = useMemo(
    () => buildTasksModel({ reply, agents: agentsRead.value, filter, now }),
    [reply, agentsRead.value, filter, now],
  );

  if (reads.tasks.error && !reply) return <Tile title="任务"><ReadError error={reads.tasks.error} retry={reads.tasks.refresh} what="任务数据" /></Tile>;
  if (reads.tasks.reading && !reply) return <Tile title="任务"><Loading what="任务数据" /></Tile>;

  const toggleDef = (def: string) => {
    setPickedDef(current => (current === def ? undefined : def));
    if (focus !== undefined) onClearFocus();
  };
  const toggleWhy = (why: FailReason) => {
    setPickedWhy(current => (current === why ? undefined : why));
    if (focus !== undefined) onClearFocus();
  };
  const clearDef = () => {
    setPickedDef(undefined);
    if (focus !== undefined) onClearFocus();
  };

  const filteredRuns = model.inRange.filter(run =>
    (!pickedDef || run.def === pickedDef) && (!pickedWhy || (run.state === 'failed' && (run.why ?? 'other') === pickedWhy)));
  const pickedDefName = pickedDef ? (model.defs.find(item => item.def === pickedDef)?.name ?? pickedDef) : undefined;
  const reworksNote = model.reworks.total > 0 ? `共 ${model.reworks.total} 次，涉及 ${model.reworks.runCount} 次运行` : undefined;

  return <>
    <TrendCard page={page} model={model} since={reply?.since} />
    <ComingCard page={page} model={model} />
    <DefsCard page={page} model={model} pickedDef={pickedDef} onToggleDef={toggleDef} />
    <FailuresCard model={model} onToggleWhy={toggleWhy} onToggleDef={toggleDef} />
    <Tile title="被打回" note={reworksNote}>
      {model.reworks.rows.length > 0
        ? <RankBars wide showExtra rows={model.reworks.rows.map(item => ({
          key: item.def,
          name: item.name,
          value: item.count,
          color: 'low',
          extra: `${item.runs.length} 次运行`,
          onClick: () => onOpenDrawer({ kind: 'list', title: `${item.name} · 被打回`, tasks: item.runs }),
        }))} />
        : <p className="blank">这段时间没有被打回。</p>}
    </Tile>
    <RunsCard
      page={page}
      sectionRef={runsCardRef}
      runs={filteredRuns}
      listPage={listPage}
      pickedDefName={pickedDefName}
      pickedWhy={pickedWhy}
      onClearDef={clearDef}
      onClearWhy={() => setPickedWhy(undefined)}
      onTurnPage={setListPage}
    />
  </>;
}
