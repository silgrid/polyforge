// 执行 (design v2 §5; dev.31: 只看我的 lists queued too, a step past 60 minutes is marked, running comes from the live view):
// one status at a time and a work item's read-only detail beside the list (on a phone, instead of it). Paused, blocked
// and queued: 25 work items a page from the host (its cursor passed back as is), filtered by project (the top bar) and
// workflow at the AIHub, grouped within the page. Running: every running work item at once with its host's live
// summary — step, harness and model, a waiting question, a rate-limit backoff — filtered by step, harness, model and
// machine and grouped over all of them here, 25 a page shown. 已运行 turns amber with 「本步已超过 60 分钟」 once the
// current step — when its live summary names its start — has run longer than stepOverdueMinutes. A row without a live
// summary says why: its machine's version sends none, or the AIHub predates the view.
import { useEffect } from 'react';
import type { DashboardActive, DashboardLens, DashboardOverview, DashboardProject, DashboardStatus, Row } from '@polyforge/shared';
import { statusLabel, stepLabel } from '../WorkStepPreview.tsx';
import { Button } from '../ui/index.ts';
import { ItemDetail } from './ItemDetail.tsx';
import {
  activeStatuses, countText, filtered, groupings, groupPage, groupValue, liveGroupings, liveUnsupportedText, machineLabel, modelText, rangeText, sinceText,
  sortPage, stepOverdue, stepOverdueMinutes, stepText, tagged, unreportedText,
} from './model.ts';
import type { ActiveTag, Grouping, LiveFilter } from './model.ts';
import { GapNote, ItemName, Loading, ReadError, Tag } from './parts.tsx';
import { DashboardReadError, dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

/** The host pages 执行 25 at a time (v2 §5). */
export const perPage = 25;

/**
 * What 执行 shows: the status, the workflow filter, the grouping, the 「仅看」 tag, running's filters by its live faces
 * and the pages read so far.
 */
export type ActiveView = {
  status: DashboardStatus; bundle: string; grouping: Grouping; tag?: ActiveTag; filter: LiveFilter;
  /** `cursors[i]`: the cursor that reads page i (none for the first; running reads all at once); `of`: the list they belong to. */
  paging: { of: string; page: number; cursors: (string | undefined)[] };
};

/**
 * running's filter selects, in the toolbar's order: each its field's name (its accessible name) and what it says with
 * nothing chosen — no label beside it (UI-COPY R1).
 */
/** A grouping as its option says it, so the select needs no 「分组」 label: 「不分组」, 「按项目分组」, 「按 harness 分组」. */
const groupingText = ({ id, label }: { id: Grouping; label: string }) =>
  id === 'none' ? label : /^[a-z]/i.test(label) ? `按 ${label} 分组` : `按${label}分组`;
const filterKeys = [['step', '步骤', '全部步骤'], ['harness', 'harness', '全部 harness'], ['model', '模型', '全部模型'], ['machine', '机器', '全部机器']] as const;

type Props = {
  /**
   * A phone (polyforge#318): 我的工单 — the statuses one row, no filter, no grouping; each work item a card of two lines
   * (its number and title with its marks; project, workflow, step and time) and its detail in the list's place.
   */
  phone?: boolean;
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

export function ActivePage({ phone = false, profile, lens, project, overview, now, view, onView, selected, onSelect, bundles, onRows, projectOf, onAnswer,
  onOpenWorkItem, token }: Props) {
  const list = listOf(profile, lens, project, view);
  const paging = view.paging.of === list ? view.paging : { of: list, page: 0, cursors: [undefined] };
  const running = view.status === 'running';
  const cursor = running ? undefined : paging.cursors[paging.page];
  const read = usePolledRead(dashboardPaths.active(profile, view.status, lens, { project: project || undefined, bundle: view.bundle || undefined,
    cursor }), readDashboard, running ? refreshMs.running : refreshMs.active, token);
  const answer = read.value as DashboardActive | undefined;
  useEffect(() => { if (answer?.items) onRows(answer.items); }, [answer, onRows]);
  const { counts, stale } = overview;
  const count = (status: DashboardStatus) => countText(counts[status], counts.capped.includes(status));
  const set = (next: Partial<ActiveView>) => onView({ ...view, ...next, paging });
  const turn = (page: number, cursors = paging.cursors) => onView({ ...view, paging: { of: list, page, cursors } });
  const rows = answer?.items ? sortPage(answer.items, view.status) : [];
  const grouping: Grouping = running || !liveGroupings.includes(view.grouping) ? view.grouping : 'none';
  const shown = running ? filtered(tagged(rows, view.tag, stale), view.filter, stepLabel) : tagged(rows, view.tag, stale);
  // running: grouped over every row, then shown 25 a page (a group's count is all of it); the others: their page
  const ordered = groupPage(shown, grouping, stepLabel);
  const page = running ? ordered.flatMap(group => group.rows.map(row => ({ group, row }))).slice(paging.page * perPage, (paging.page + 1) * perPage) : undefined;
  const groups = page ? ordered.flatMap(group => {
    const here = page.filter(entry => entry.group === group).map(entry => entry.row);
    return here.length ? [{ ...group, rows: here, all: group.rows.length }] : [];
  }) : ordered.map(group => ({ ...group, all: undefined }));
  const pageRows = page ? page.length : rows.length;
  const queued = view.status === 'queued';
  const total = running ? countText(shown.length, answer?.capped === true) : view.bundle ? undefined : count(view.status);
  const staleRow = (row: Row) => Boolean((row.machine && stale?.machines.includes(row.machine)) || stale?.items.includes(row.id));
  const overdueText = `本步已超过 ${stepOverdueMinutes} 分钟`;
  const unsupported = answer?.live === 'unsupported';
  const columns = queued ? ['工单', '项目 · 工作流', '等待依赖', '落地锁排位', '已排队（近似）']
    : ['工单', '项目 · 工作流', '机器', '已运行', '步骤', 'harness · 模型', '标记'];
  const choices = [...new Set([...bundles, ...(view.bundle ? [view.bundle] : [])])].sort((a, b) => a.localeCompare(b));
  const filterChoices = (key: keyof LiveFilter) => [...new Set([...rows.flatMap(row => groupValue(row, key, stepLabel) ?? []),
    ...(view.filter[key] ? [view.filter[key]!] : [])])].sort((a, b) => a.localeCompare(b));
  const tagText = view.tag?.kind === 'stale' ? '持有机器已失联' : view.tag?.kind === 'machine' ? `机器：${view.tag.machine}`
    : view.tag?.kind === 'throttled' ? '限流中' : view.tag ? '等待答复' : '';
  const scope = running ? '' : '（本页）';
  const whyNoLive = (row: Row) => unreportedText(row) ?? (unsupported && row.status === 'running' ? '此 AIHub 版本不提供实时数据' : undefined);
  const body = !answer ? read.error ? <ReadError error={read.error} retry={read.refresh} what="无法读取执行列表" /> : <Loading what="执行列表" />
    : answer.issue ? <ReadError error={new DashboardReadError(answer.issue.error, undefined, answer.issue.detail)} retry={read.refresh} />
      : !answer.items ? <p className="dash-empty">没有读到这一页。</p>
        : !shown.length ? <p className="dash-empty">{view.tag || Object.values(view.filter).some(Boolean) ? `${running ? '' : '本页'}没有符合筛选的工单。`
          : `没有${{ running: '运行中', paused: '暂停', blocked: '受阻', queued: '等待认领' }[view.status]}的工单。`}</p>
          : phone ? <ul className="dash-phone-list" aria-label="执行列表">{(page ? page.map(entry => entry.row) : shown).map(row => {
            const step = row.live && stepText(row.live, stepLabel);
            const since = queued ? sinceText(row.updatedAt, now) : sinceText(row.startedAt, now);
            return <li key={row.id} className="dash-phone-card" aria-current={selected?.id === row.id || undefined}>
              <button type="button" onClick={() => onSelect(row)}>
                <span className="dash-phone-card-head"><span className="dash-row-name"><ItemName row={row} /></span>
                  <span className="dash-row-tags">
                    {row.local?.awaiting && <Tag tone="amber">本机待答</Tag>}
                    {!row.local?.awaiting && row.live?.question !== undefined && <Tag tone="amber">他机待答</Tag>}
                    {row.live?.throttled && <Tag tone="red">限流中</Tag>}
                    {staleRow(row) && <Tag tone="red">失联</Tag>}
                    {!queued && stepOverdue(row, now) && <span title={overdueText}><Tag tone="amber">超 {stepOverdueMinutes} 分钟</Tag></span>}
                  </span></span>
                <small data-tone={!queued && stepOverdue(row, now) ? 'amber' : undefined}>
                  {[row.project, row.bundle, step, since].filter(Boolean).join(' · ')}</small>
              </button>
            </li>;
          })}</ul>
          : <table className="dash-table" aria-label="执行列表">
            <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
            {groups.map(group => <tbody key={group.key}>
              {group.label && <tr className="dash-group"><th colSpan={columns.length} scope="rowgroup">{group.label} · {group.all === undefined
                ? `本页 ${group.rows.length} 张` : `${group.all} 张`}</th></tr>}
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
                  <td data-label="步骤">{row.live && stepText(row.live, stepLabel) ? <>{stepText(row.live, stepLabel)}
                    {row.live.stepStartedAt && <small>本步 {sinceText(row.live.stepStartedAt, now)}</small>}</>
                    : <>—{whyNoLive(row) && <small>{whyNoLive(row)}</small>}</>}</td>
                  <td data-label="harness · 模型">{modelText(row.live) ?? '—'}</td>
                  <td data-label="标记"><span className="dash-row-tags">
                    {row.local?.awaiting && <Tag tone="amber">本机待答</Tag>}
                    {!row.local?.awaiting && row.live?.question !== undefined && <span title={row.live.question}><Tag tone="amber">他机待答</Tag></span>}
                    {row.live?.throttled && <Tag tone="red">限流中</Tag>}
                    {staleRow(row) && <Tag tone="red">失联</Tag>}
                  </span></td>
                </>}
              </tr>)}
            </tbody>)}
          </table>;
  return <div className="dash-active" data-detail={selected ? true : undefined}>
    <div className="dash-list">
      {/* The statuses, then the filters and the grouping, on one row as far as the width allows (owner 12-05). */}
      <div className="dash-toolbar">
        <div className="dash-status-tabs" role="group" aria-label="状态">{activeStatuses.map(status =>
          <button key={status.id} type="button" aria-pressed={view.status === status.id}
            onClick={() => { onSelect(undefined); set({ status: status.id }); }}>{status.label} {count(status.id)}</button>)}</div>
        {!phone && <><select aria-label="工作流" value={view.bundle} onChange={event => set({ bundle: event.target.value })}>
          <option value="">全部工作流</option>{choices.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        {running && filterKeys.map(([key, label, all]) => <select key={key} aria-label={label} value={view.filter[key] ?? ''}
          onChange={event => onView({ ...view, filter: { ...view.filter, [key]: event.target.value || undefined }, paging: { ...paging, page: 0 } })}>
          <option value="">{all}</option>{filterChoices(key).map(name => <option key={name} value={name}>{name}</option>)}
        </select>)}
        <select aria-label="分组" value={grouping} onChange={event => onView({ ...view, grouping: event.target.value as Grouping,
          paging: { ...paging, page: running ? 0 : paging.page } })}>
          {groupings.filter(group => running || !liveGroupings.includes(group.id)).map(group => <option key={group.id} value={group.id}>
            {groupingText(group)}</option>)}
        </select></>}
        {view.tag && <span className="dash-chip">仅看：{tagText}{scope}
          <button type="button" aria-label={`清除「仅看：${tagText}」`} onClick={() => set({ tag: undefined })}>✕</button></span>}
      </div>
      {running && unsupported && <p className="dash-banner" data-tone="note">{liveUnsupportedText}。</p>}
      {answer && <GapNote gap={answer} retry={read.refresh} />}
      {read.error && answer && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
      <div className="dash-card dash-table-card">{body}</div>
      {answer?.items && <div className="dash-pager">
        <span>{rangeText(paging.page, pageRows, perPage, total)}</span>
        <Button size="small" disabled={paging.page === 0} onClick={() => turn(paging.page - 1)}>上一页</Button>
        <Button size="small" disabled={running ? (paging.page + 1) * perPage >= shown.length : !answer.nextCursor} onClick={() => turn(paging.page + 1,
          running ? paging.cursors : [...paging.cursors.slice(0, paging.page + 1), answer.nextCursor])}>下一页</Button>
      </div>}
      {running && answer?.capped && <p className="dash-foot">只读了前 200 张运行中的工单。</p>}
    </div>
    {selected ? <ItemDetail key={selected.id} phone={phone} profile={profile} row={selected} now={now} project={projectOf(selected.project)}
      onBack={() => onSelect(undefined)} onAnswer={onAnswer} onOpenWorkItem={onOpenWorkItem} />
      : !phone && <p className="dash-detail-empty">点一张工单查看只读详情。</p>}
  </div>;
}
