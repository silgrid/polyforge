// 执行 (design v2 §5, dev.30 column; dev.31: 只看我的 lists queued too, a step past 60 minutes is marked): one status at
// a time, 25 work items a page from the host (its cursor passed back as is), filtered by project (the top bar) and
// workflow at the AIHub, grouped by project, workflow or machine within the page, and a work item's read-only detail
// beside the list (on a phone, instead of it). 已运行 turns amber with 「本步已超过 60 分钟」 once the current step — when
// its start is known (this host's job, or the heartbeat's live face) — has run longer than stepOverdueMinutes.
import { useEffect } from 'react';
import type { DashboardActive, DashboardLens, DashboardOverview, DashboardProject, DashboardStatus, Row } from '@polyforge/shared';
import { statusLabel, stepLabel } from '../WorkStepPreview.tsx';
import { Button } from '../ui/index.ts';
import { ItemDetail } from './ItemDetail.tsx';
import { activeStatuses, countText, groupings, groupPage, machineLabel, rangeText, sinceText, sortPage, stepOverdue, stepOverdueMinutes, tagged } from './model.ts';
import type { ActiveTag, Grouping } from './model.ts';
import { GapNote, ItemName, Loading, ReadError, Tag } from './parts.tsx';
import { DashboardReadError, dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

/** The host pages 执行 25 at a time (v2 §5). */
export const perPage = 25;

/** What 执行 shows: the status, the workflow filter, the grouping, the 「仅看」 tag and the pages read so far. */
export type ActiveView = {
  status: DashboardStatus; bundle: string; grouping: Grouping; tag?: ActiveTag;
  /** `cursors[i]`: the cursor that reads page i (none for the first); `of`: the list they belong to. */
  paging: { of: string; page: number; cursors: (string | undefined)[] };
};

type Props = {
  profile: string; lens: DashboardLens; project: string; overview: DashboardOverview; now: number;
  view: ActiveView; onView: (next: ActiveView) => void;
  selected?: Row; onSelect: (row: Row | undefined) => void;
  /** The workflows seen in this AIHub's rows so far: the workflow filter's choices. */
  bundles: readonly string[]; onRows: (rows: readonly Row[]) => void;
  projectOf: (name: string) => DashboardProject | undefined;
  onAnswer: (wi: string) => void; onOpenWorkItem?: (wi: string) => void;
  /** The page's 「刷新」: a new value reads again now. */
  token: number;
};

/** The list a page of cursors belongs to: a new status, project, workflow or lens starts again at its first page. */
export const listOf = (profile: string, lens: DashboardLens, project: string, view: Pick<ActiveView, 'status' | 'bundle'>) =>
  JSON.stringify([profile, lens, project, view.status, view.bundle]);

export function ActivePage({ profile, lens, project, overview, now, view, onView, selected, onSelect, bundles, onRows, projectOf, onAnswer,
  onOpenWorkItem, token }: Props) {
  const list = listOf(profile, lens, project, view);
  const paging = view.paging.of === list ? view.paging : { of: list, page: 0, cursors: [undefined] };
  const cursor = paging.cursors[paging.page];
  const read = usePolledRead(dashboardPaths.active(profile, view.status, lens, { project: project || undefined, bundle: view.bundle || undefined,
    cursor }), readDashboard, refreshMs.active, token);
  const answer = read.value as DashboardActive | undefined;
  useEffect(() => { if (answer?.items) onRows(answer.items); }, [answer, onRows]);
  const { counts, stale } = overview;
  const count = (status: DashboardStatus) => countText(counts[status], counts.capped.includes(status));
  const set = (next: Partial<ActiveView>) => onView({ ...view, ...next, paging });
  const turn = (page: number, cursors = paging.cursors) => onView({ ...view, paging: { of: list, page, cursors } });
  const rows = answer?.items ? sortPage(answer.items, view.status) : [];
  const shown = tagged(rows, view.tag, stale);
  const groups = groupPage(shown, view.grouping);
  const queued = view.status === 'queued';
  const total = view.bundle ? undefined : count(view.status);
  const staleRow = (row: Row) => Boolean((row.machine && stale?.machines.includes(row.machine)) || stale?.items.includes(row.id));
  const overdueText = `本步已超过 ${stepOverdueMinutes} 分钟`;
  const columns = queued ? ['工单', '项目 · 工作流', '等待依赖', '落地锁排位', '已排队（近似）'] : ['工单', '项目 · 工作流', '机器', '已运行', '步骤', '标记'];
  const choices = [...new Set([...bundles, ...(view.bundle ? [view.bundle] : [])])].sort((a, b) => a.localeCompare(b));
  const tagText = view.tag?.kind === 'stale' ? '持有机器已失联' : view.tag ? `机器：${view.tag.machine}` : '';
  const body = !answer ? read.error ? <ReadError error={read.error} retry={read.refresh} what="无法读取执行列表" /> : <Loading what="执行列表" />
    : answer.issue ? <ReadError error={new DashboardReadError(answer.issue.error, undefined, answer.issue.detail)} retry={read.refresh} />
      : !answer.items ? <p className="dash-empty">没有读到这一页。</p>
        : !shown.length ? <p className="dash-empty">{view.tag ? '本页没有符合「仅看」的工单。'
          : `没有${{ running: '运行中', paused: '暂停', blocked: '受阻', queued: '等待认领' }[view.status]}的工单。`}</p>
          : <table className="dash-table" aria-label="执行列表">
            <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
            {groups.map(group => <tbody key={group.key}>
              {group.label && <tr className="dash-group"><th colSpan={columns.length} scope="rowgroup">{group.label} · 本页 {group.rows.length} 张</th></tr>}
              {group.rows.map(row => <tr key={row.id} aria-selected={selected?.id === row.id}>
                <td data-label="工单"><button type="button" className="dash-row-link" onClick={() => onSelect(row)}><ItemName row={row} /></button></td>
                <td data-label="项目 · 工作流"><span>{row.project}</span><small>{row.bundle ?? '—'}</small></td>
                {queued ? <>
                  <td data-label="等待依赖">{row.waitingFor?.length ? row.waitingFor.map(wait => `${wait.slug}（${statusLabel(wait.status)}）`).join('、') : '—'}</td>
                  <td data-label="落地锁排位">{row.landingLock?.positions.length ? row.landingLock.positions.map(at =>
                    `${at.repo} ${at.branch} 第 ${at.position} 位`).join('；') : '—'}</td>
                  <td data-label="已排队（近似）">{sinceText(row.updatedAt, now) ?? '—'}</td>
                </> : <>
                  <td data-label="机器">{machineLabel(row) ?? '—'}</td>
                  <td data-label="已运行" data-tone={stepOverdue(row, now) ? 'amber' : undefined}>{sinceText(row.startedAt, now) ?? '—'}
                    {stepOverdue(row, now) && <small>{overdueText}</small>}</td>
                  <td data-label="步骤">{row.local?.step ? stepLabel(row.local.step) : row.machine ? <span title="步骤只记在执行它的机器上">—，点开读取</span> : '—'}</td>
                  <td data-label="标记"><span className="dash-row-tags">
                    {row.local?.awaiting && <Tag tone="amber">本机待答</Tag>}
                    {staleRow(row) && <Tag tone="red">失联</Tag>}
                  </span></td>
                </>}
              </tr>)}
            </tbody>)}
          </table>;
  return <div className="dash-active" data-detail={selected ? true : undefined}>
    <div className="dash-list">
      <div className="dash-status-tabs" role="group" aria-label="状态">{activeStatuses.map(status =>
        <button key={status.id} type="button" aria-pressed={view.status === status.id}
          onClick={() => { onSelect(undefined); set({ status: status.id }); }}>{status.label} {count(status.id)}</button>)}</div>
      <div className="dash-toolbar">
        <label>工作流<select aria-label="工作流" value={view.bundle} onChange={event => set({ bundle: event.target.value })}>
          <option value="">全部工作流</option>{choices.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>分组<select aria-label="分组" value={view.grouping} onChange={event => set({ grouping: event.target.value as Grouping })}>
          {groupings.map(group => <option key={group.id} value={group.id}>{group.label}</option>)}
        </select></label>
        {view.tag && <span className="dash-chip">仅看：{tagText}（本页）
          <button type="button" aria-label={`清除「仅看：${tagText}」`} onClick={() => set({ tag: undefined })}>✕</button></span>}
      </div>
      {answer && <GapNote gap={answer} retry={read.refresh} />}
      {read.error && answer && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
      <div className="dash-card dash-table-card">{body}</div>
      {answer?.items && <div className="dash-pager">
        <span>{rangeText(paging.page, rows.length, perPage, total)}</span>
        <Button size="small" disabled={paging.page === 0} onClick={() => turn(paging.page - 1)}>上一页</Button>
        <Button size="small" disabled={!answer.nextCursor} onClick={() => turn(paging.page + 1,
          [...paging.cursors.slice(0, paging.page + 1), answer.nextCursor])}>下一页</Button>
      </div>}
    </div>
    {selected ? <ItemDetail key={selected.id} profile={profile} row={selected} now={now} project={projectOf(selected.project)}
      onBack={() => onSelect(undefined)} onAnswer={onAnswer} onOpenWorkItem={onOpenWorkItem} />
      : <p className="dash-detail-empty">点一张工单查看只读详情。</p>}
  </div>;
}
