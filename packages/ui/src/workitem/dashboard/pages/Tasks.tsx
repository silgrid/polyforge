import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { AgentsReply, FailReason, TaskRun } from '@polyforge/contract';
import {
  dayText, formatDuration, relativeTime, usePolledRead, zonedDayMinute,
} from '@polyforge/ui/kit/browser';
import { CloseIcon, Loading, Pager, ReadError } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, HubOption } from '../board.ts';
import { failReasonLabels, projectDisplay } from '../board.ts';
import {
  ChartLegend, ColumnsChart, DataTable, RankBars, RecentTicks, seriesTable,
} from '../charts/index.ts';
import type { ChartTone, RecentTick } from '../charts/index.ts';
import { pollEveryMs } from '../reads.ts';
import { buildTasksModel, taskDurationMs } from './tasks-model.ts';
import type { TaskDefRow } from './tasks-model.ts';
import './tasks.css';

const PER_PAGE = 8;

const taskStateText: Readonly<Record<TaskRun['state'], string>> = {
  running: '在跑',
  waiting: '等回答',
  done: '做完',
  failed: '没做成',
  stopped: '被停下',
  broken: '中途断了',
};

function ModeIcon({ table }: { table: boolean }) {
  const path = table
    ? 'M2.5 2.8v10.4h11M5.4 10.8V7.6m3 3.2V5m3 5.8V6.4'
    : 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.4 6.3V13';
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}

function stateLabel(task: TaskRun): string {
  if (task.state === 'failed') return `没做成 · ${failReasonLabels[task.why ?? 'other']}`;
  return taskStateText[task.state];
}

function stateAttr(state: TaskRun['state']): string {
  return state === 'waiting' ? 'awaiting' : state;
}

function tickTone(state: TaskRun['state']): ChartTone {
  if (state === 'failed') return 'bad';
  if (state === 'waiting') return 'low';
  if (state === 'done') return 'good';
  return 'c0';
}

function nextLabel(row: TaskDefRow, now: number): string {
  if (row.kind !== 'timer') return '手动开始';
  if (row.paused) return '已暂停';
  if (!row.enabled) return '已停用';
  if (row.next === undefined) return '—';
  return zonedDayMinute(row.next, row.zone, now);
}

function stepMeta(task: TaskRun): { states: string[]; text: string } | undefined {
  const steps = task.steps;
  if (!steps?.length) return undefined;
  const states = steps.map(step => (step.state === 'now' && task.state === 'waiting' ? 'wait' : step.state));
  if (task.state === 'done') return { states, text: `全部 ${steps.length} 步` };
  const idx = steps.findIndex(step => step.state === 'now' || step.state === 'failed');
  const current = idx >= 0 ? idx : steps.length - 1;
  return { states, text: `第 ${current + 1}/${steps.length} 步 · ${steps[current]!.name}` };
}

function activeStepName(task: TaskRun, hubs: readonly HubOption[]): string {
  if (task.state === 'waiting') return '等回答';
  const current = task.steps?.find(step => step.state === 'now');
  if (current) return current.name;
  return task.project ? projectDisplay(task.project, hubs) : '在跑';
}

function trendNote(
  since: number | undefined,
  from: number,
  total: number,
  done: number,
  unprojected: number,
): string {
  const parts: string[] = [];
  if (since !== undefined && from < since) parts.push(`从 ${dayText(since)}起记`);
  parts.push(`共 ${total} 次，做完 ${done} 次`);
  if (unprojected > 0) parts.push(`另有 ${unprojected} 次没有项目`);
  return parts.join('，');
}

export function Tasks({
  filter, now, phone, hubs, reads, readAgents, focus, onClearFocus, onOpenDrawer, onOpenSession,
}: DashboardPageProps) {
  const [showTable, setShowTable] = useState(false);
  const [pickedDef, setPickedDef] = useState<string | undefined>(focus);
  const [pickedWhy, setPickedWhy] = useState<FailReason | undefined>();
  const [page, setPage] = useState(0);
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
    setPage(0);
  }, [focus]);

  useEffect(() => {
    if (!focus || !reply || scrolledFocus.current === focus) return;
    if (!runsCardRef.current) return;
    scrolledFocus.current = focus;
    runsCardRef.current.scrollIntoView({ block: 'start' });
  }, [focus, reply]);

  useEffect(() => {
    setPage(0);
  }, [filter.range, filter.project, pickedDef, pickedWhy]);

  const model = useMemo(() => buildTasksModel({
    reply,
    agents: agentsRead.value,
    filter,
    now,
  }), [reply, agentsRead.value, filter, now]);

  if (reads.tasks.error && !reply) {
    return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="任务">
      <ReadError error={reads.tasks.error} retry={reads.tasks.refresh} what="任务数据" />
    </section>;
  }
  if (reads.tasks.reading && !reply) {
    return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="任务">
      <Loading what="任务数据" />
    </section>;
  }

  const toggleDef = (def: string) => {
    setPickedDef(current => current === def ? undefined : def);
    if (focus !== undefined) onClearFocus();
  };

  const toggleWhy = (why: FailReason) => {
    setPickedWhy(current => current === why ? undefined : why);
    if (focus !== undefined) onClearFocus();
  };

  const clearDef = () => {
    setPickedDef(undefined);
    if (focus !== undefined) onClearFocus();
  };

  const filteredRuns = model.inRange.filter(run =>
    (!pickedDef || run.def === pickedDef)
    && (!pickedWhy || (run.state === 'failed' && (run.why ?? 'other') === pickedWhy)));

  const currentPage = Math.min(page, Math.max(0, Math.ceil(filteredRuns.length / PER_PAGE) - 1));
  const pagedRuns = filteredRuns.slice(currentPage * PER_PAGE, (currentPage + 1) * PER_PAGE);
  const pickedDefName = pickedDef
    ? (model.defs.find(item => item.def === pickedDef)?.name ?? pickedDef)
    : undefined;

  const everyTitle = `${filter.range === 'today' ? '每小时' : '每天'}跑了几次`;
  const topFail = model.failures.reasons[0]?.why;

  const buildTicks = (row: TaskDefRow): RecentTick[] => row.recent.map(run => {
    const duration = taskDurationMs(run, now);
    return {
      key: run.id,
      duration: duration ?? 0,
      state: run.state,
      tip: {
        title: row.name,
        rows: [{
          tone: tickTone(run.state),
          label: stateLabel(run),
          value: duration !== undefined ? formatDuration(duration, true) : '没记',
        }],
        foot: relativeTime(run.at, now, 'page'),
      },
    };
  });

  return <>
    <section className="tile" style={{ '--cols': 8 } as CSSProperties} aria-label={everyTitle}>
      <header>
        <h2>{everyTitle}</h2>
        <small>{trendNote(reply?.since, filter.from, model.inRange.length, model.goodCount, model.unprojectedCount)}</small>
        <span className="tile-side">
          <ChartLegend items={[
            { label: '做完', color: 'good' },
            { label: '没做成', color: 'bad' },
            { label: '还没结束', color: 'c0' },
          ]} />
          <button
            type="button"
            className="card-tool"
            aria-pressed={showTable}
            title={showTable ? '看图' : '看表格'}
            aria-label={showTable ? '看图' : '看表格'}
            onClick={() => setShowTable(value => !value)}
          >
            <ModeIcon table={showTable} />
          </button>
        </span>
      </header>
      <div className="tile-body">
        {showTable
          ? <DataTable data={seriesTable(model.buckets, model.series)} />
          : <ColumnsChart
            rows={model.buckets}
            series={model.series}
            label="任务跑了几次"
            height={phone ? 210 : 286}
            keptSince={reply?.since}
            onSelect={(row, index) => onOpenDrawer({
              kind: 'list',
              title: row.title ?? row.label,
              tasks: model.bucketRuns[index] ?? [],
            })}
          />}
      </div>
    </section>

    <section className="tile" style={{ '--cols': 4 } as CSSProperties} aria-label="在跑和接下来">
      <header><h2>在跑和接下来</h2></header>
      <div className="tile-body">
        {model.open.length + model.upcoming.length > 0
          ? <ol className="tasks-coming">
            {model.open.map(task => <li key={task.id} data-live={task.state}>
              <time>{task.state === 'waiting' ? '等着' : '在跑'}</time>
              {task.session
                ? <button type="button" className="tasks-coming-item" onClick={() => onOpenSession(task.session!)}>
                  <strong>{task.name}</strong>
                  <small>{activeStepName(task, hubs)}</small>
                </button>
                : <span className="tasks-coming-item">
                  <strong>{task.name}</strong>
                  <small>{activeStepName(task, hubs)}</small>
                </span>}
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
      </div>
    </section>

    <section className="tile tasks-tile-rows" style={{ '--cols': 12 } as CSSProperties} aria-label="工作流和定时器">
      <header>
        <h2>工作流和定时器</h2>
        <small>{model.defs.length} 个，竖条越高用时越长</small>
      </header>
      <div className="tile-body">
        {model.defs.length > 0
          ? <div className="tasks-table" data-cols="defs">
            <div className="tasks-table-head">
              <span>名字</span><span>多久一次</span><span>最近几次</span>
              <span>成了几次</span><span>一次多久</span><span>下次</span>
            </div>
            {model.defs.map(row => <button
              key={row.def}
              type="button"
              className="tasks-table-row"
              aria-pressed={pickedDef === row.def}
              onClick={() => toggleDef(row.def)}
            >
              <span className="tasks-main">
                <strong>{row.name}</strong>
                <small>{row.kind === 'timer' ? '定时器' : '工作流'}{row.project ? ` · ${projectDisplay(row.project, hubs)}` : ''}</small>
                {row.skipText && <small className="tasks-skip">{row.skipText}</small>}
              </span>
              <span>
                {row.schedule}
                {row.slowing && <small className="tasks-slow-inline"> · 最近变慢</small>}
              </span>
              <span>{row.recent.length > 0 ? <RecentTicks items={buildTicks(row)} /> : <small>没跑过</small>}</span>
              <span>{row.runs > 0 ? `${row.done} / ${row.runs}` : '没跑过'}</span>
              <span>
                {row.medianMs !== undefined ? formatDuration(row.medianMs, true) : '—'}
                {row.slowing && <small className="tasks-slow">最近变慢</small>}
              </span>
              <span>{nextLabel(row, now)}</span>
            </button>)}
          </div>
          : <p className="blank">这里没有任务。</p>}
      </div>
    </section>

    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="没做成的原因">
      <header>
        <h2>没做成的原因</h2>
        {topFail && <small>出错 {model.failures.total} 次，{failReasonLabels[topFail]}最多</small>}
      </header>
      <div className="tile-body">
        {model.failures.total > 0
          ? <div className="tasks-why">
            <div>
              <RankBars rows={model.failures.reasons.map(item => ({
                key: item.why,
                name: failReasonLabels[item.why],
                value: item.count,
                color: 'bad',
                onClick: () => toggleWhy(item.why),
              }))} />
            </div>
            <div>
              <h3>哪个任务最常没做成</h3>
              <RankBars showExtra rows={model.failures.byTask.map(item => ({
                key: item.def,
                name: item.name,
                value: item.count,
                color: 'bad',
                extra: `${failReasonLabels[item.topWhy]}最多`,
                onClick: () => toggleDef(item.def),
              }))} />
            </div>
          </div>
          : <p className="blank">这段时间都做成了。</p>}
      </div>
    </section>

    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="被打回">
      <header>
        <h2>被打回</h2>
        {model.reworks.total > 0 && <small>共 {model.reworks.total} 次，涉及 {model.reworks.runCount} 次运行</small>}
      </header>
      <div className="tile-body">
        {model.reworks.rows.length > 0
          ? <RankBars wide showExtra rows={model.reworks.rows.map(item => ({
            key: item.def,
            name: item.name,
            value: item.count,
            color: 'low',
            extra: `${item.runs.length} 次运行`,
            onClick: () => onOpenDrawer({
              kind: 'list',
              title: `${item.name} · 被打回`,
              tasks: item.runs,
            }),
          }))} />
          : <p className="blank">这段时间没有被打回。</p>}
      </div>
    </section>

    <section ref={runsCardRef} className="tile tasks-tile-rows" style={{ '--cols': 12 } as CSSProperties} aria-label="最近的运行">
      <header>
        <h2>最近的运行</h2>
        <small>{filteredRuns.length} 次</small>
        <span className="tile-side">
          {pickedDefName && <span className="picked">
            {pickedDefName}
            <button type="button" aria-label="清除筛选" onClick={clearDef}><CloseIcon /></button>
          </span>}
          {pickedWhy && <span className="picked">
            {failReasonLabels[pickedWhy]}
            <button type="button" aria-label="清除筛选" onClick={() => setPickedWhy(undefined)}><CloseIcon /></button>
          </span>}
        </span>
      </header>
      <div className="tile-body">
        {pagedRuns.length > 0
          ? <div className="tasks-table" data-cols="runs">
            <div className="tasks-table-head">
              <span>任务</span><span>走到第几步</span><span>结果</span><span>用了多久</span><span>什么时候</span>
            </div>
            {pagedRuns.map(run => {
              const step = stepMeta(run);
              const duration = taskDurationMs(run, now);
              const content = <>
                <span className="tasks-main">
                  <strong>{run.name}</strong>
                  <small>{run.project ? projectDisplay(run.project, hubs) : '没有项目'}</small>
                </span>
                <span className="tasks-step">
                  {step
                    ? <>
                      <span className="tasks-track" aria-hidden="true">
                        {step.states.map((s, idx) => <i key={idx} data-s={s} />)}
                      </span>
                      <small>{step.text}</small>
                    </>
                    : <small>{run.kind === 'timer' ? '定时器' : '—'}</small>}
                </span>
                <span className="state" data-state={stateAttr(run.state)}>
                  <i />
                  {stateLabel(run)}
                  {(run.returned ?? 0) > 0 && <small className="tasks-rework-note">· 打回 {run.returned} 次</small>}
                </span>
                <span>{duration !== undefined ? formatDuration(duration, true) : '没记'}</span>
                <span>{relativeTime(run.at, now, 'page')}</span>
              </>;
              return run.session
                ? <button key={run.id} type="button" className="tasks-table-row" onClick={() => onOpenSession(run.session!)}>{content}</button>
                : <div key={run.id} className="tasks-table-row">{content}</div>;
            })}
          </div>
          : <p className="blank">这段时间没有跑过。</p>}
        {filteredRuns.length > PER_PAGE && <Pager
          page={currentPage}
          shown={pagedRuns.length}
          perPage={PER_PAGE}
          total={String(filteredRuns.length)}
          more={(currentPage + 1) * PER_PAGE < filteredRuns.length}
          onTurn={setPage}
        />}
      </div>
    </section>
  </>;
}
