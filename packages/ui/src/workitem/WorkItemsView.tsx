import { terminalWorkItemStatuses, workItemDisplayStatuses } from '@polyforge/contract';
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import { defaultWorkflow, errorText } from '@polyforge/contract';
import { Note, WorkBody, WorkComments, WorkRunNotes } from './WorkDetails.tsx';
import {
  runningTask, taskElapsed, validWorkItem, workListing, workRow,
} from '@polyforge/contract';
import type { TicketBrief, WorkListing, WorkRow } from '@polyforge/contract';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { CheckboxSelect, ChoiceSelect, ListSearch } from '@polyforge/ui/kit/components';
import { ListEnd, usePagedRead } from '@polyforge/ui/kit/components';
import { FailureReason } from '@polyforge/ui/kit/components';
import { readIndex, ScopePicker, ScopeState, useScope } from '@polyforge/ui/kit/components';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from '@polyforge/ui/kit/components';
import { BackIcon, CloseIcon, NextIcon } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';
import { WorkRefs } from '@polyforge/ui/kit/components';
import type { DataScope, Scope, ScopeOption } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { LaneEntry, ProjectSettings, Workspace } from '@polyforge/contract';
import { candidateLabel, endedStatus, relativeTime, statusLabel, stepLabel, WorkStatus } from './labels.tsx';
import { api, request } from './WorkItemParts.tsx';
import { connectionLost, HostError, writeRefused } from '@polyforge/ui/kit/browser';
import { useAfterOutage } from '@polyforge/ui/kit/browser';
import { continueMarkdownLists } from '@polyforge/ui/kit/browser';
import './work-items-view.css';

type ConnectionAction = { label: string; run: () => void };
type Props = {
  onOpenRunning?: (wi: string) => void; blocked?: string; connectionAction?: ConnectionAction;
  /** Opens the add-workspace dialog, offered when no workspace is registered yet. */
  onAddWorkspace?: () => void;
  /** The workspace whose Cell·项目 pairs the page reads, by default the session's; see ScopePicker. */
  scope?: DataScope;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
  /**
   * Select this work item by wi_ ID or slug, e.g. the running-jobs pane's 「完整工单」 or a team message link, or this task
   * (the side panel's 「在任务页查看」) on the 任务 section.
   */
  focusRequest?: WorkItemFocus;
  /** The request was handled — selected, or reported as not on this workstation — and must not run again. */
  onFocusDone?: () => void;
  /** 在会话里建: opens a new session in `workspace` (a directory of this host) with `draft` in its message box. */
  onFileInSession?: (workspace: string, draft: string) => void;
  /** The host's connected-model catalogs, which name a task's model in its detail (candidateLabel). */
  catalogs?: SettingsHarnessCatalogs;
  /**
   * The step view of a work item this host runs (ui#21): the run ledger and the per-step settings, one render callback
   * because the page's package cannot import the run view's. Undefined keeps 执行步骤 a plain note.
   */
  runView?: (item: WorkRow, workspace: string | undefined) => ReactNode;
  /**
   * What an item asks of a person before it runs (ui/execution's components), one render callback for the same reason;
   * the callback picks by the item's own fields. `chat`: the page's 「在会话里聊」, absent without onFileInSession.
   */
  decide?: (item: WorkRow, workspace: string | undefined, onDecided: () => void, chat?: ReactNode) => ReactNode;
  /** The lanes offered by 建工单's 工作流 field, injected: this host's own list (availableLanes). */
  lanes?: (workspace: string, project: string, signal: AbortSignal) => Promise<LaneEntry[]>;
  /** 建工单's project settings read for its default workflow, injected like lanes. */
  projectSettings?: (profile: string, project: string, signal: AbortSignal) => Promise<ProjectSettings>;
};
type Section = 'work-items' | 'tasks';
export type WorkItemFocus = { wi: string } | { task: string; profile: string };
type Read<T> = { value?: T; error?: string };
/** A page alert the owner acts on; receipts are toasts. */
type Notice = { text: string; refresh?: true };

/** The statuses of running and of waiting work, by their AIHub status. */
const runningStatuses = ['running', 'in_progress'];
/**
 * The status filter's choices: the work-item display statuses the host derives and filters the list by, in the status
 * table's order.
 */
const statusChoices: readonly { value: string; label: string }[] = workItemDisplayStatuses.map(s => ({ value: s.value, label: s.label }));
const statusLabels = statusChoices.map(choice => choice.label);
/** 进行中: the display statuses that are not terminal, as the host's active view lists them. */
const activeLabels = workItemDisplayStatuses.filter(s => !terminalWorkItemStatuses.includes(s.value)).map(s => s.label);
const statusPresets = [{ label: '全部', values: statusLabels }, { label: '进行中', values: activeLabels }];
/**
 * A work item's type. The AIHub stores no kind (v2-converge §12, ruling 1): a work item with children, or on the epic
 * lane, is an epic; one without a lane is a registration ticket (登记: it runs nothing); any other is its lane, the
 * default develop being 普通. A lane of this list's own (a workspace lane) is shown by its name.
 */
const laneTypes = new Map([['develop', '普通'], ['integrate', '集成'], ['release', '发布']]);
const plainType = '普通';
const types = [plainType, 'Epic', '集成', '发布', '登记'];
function workType(row: WorkRow): string {
  if (row.childCount || row.bundle === 'epic') return 'Epic';
  if (!row.bundle) return '登记';
  return laneTypes.get(row.bundle) ?? row.bundle;
}
const activeStatus = (value: string) => runningStatuses.includes(value);
const allSelected = (labels: readonly string[]) => statusLabels.every(label => labels.includes(label));
/**
 * The host's list for the selected display statuses (`status=`): `all` every status (the default), `active` the
 * unfinished ones, else the display statuses comma-separated; the host reads their AIHub statuses and filters the page
 * by display status. The rows of a status the list holds but no label selects are filtered here too.
 */
function hostView(labels: readonly string[]): string {
  if (allSelected(labels)) return 'all';
  if (labels.length === activeLabels.length && activeLabels.every(label => labels.includes(label))) return 'active';
  return statusChoices.filter(choice => labels.includes(choice.label)).map(choice => choice.value).join(',');
}
/** A work item row's host display status; a task row only has its own status. */
const rowStatus = (row: WorkRow, task: boolean) => task ? row.status : row.displayStatus ?? row.status;
/** The status dropdown's closed face (owner 2026-12-02): 状态 when all are selected, 进行中, the one label, or how many. */
function statusSummary(labels: readonly string[]) {
  if (allSelected(labels)) return '状态';
  if (labels.length === activeLabels.length && activeLabels.every(label => labels.includes(label))) return '进行中';
  return labels.length === 1 ? labels[0] : `${labels.length} 项`;
}


const sectionOf = (path: string) => new URL(path, location.origin).pathname.slice(api.length + 1);

/**
 * `GET /api/polyforge/(work-items|tasks)?workspace[&profile&project&status][&cursor]`: one page of the rows of the selected
 * Cell·项目 pairs, the page after `cursor` (a previous page's `nextCursor`). A later page no list could read is no page:
 * it fails with the host's reason, so reading it again retries.
 */
async function readListing(path: string, cursor: string | undefined, signal: AbortSignal): Promise<WorkListing> {
  const data = await request(cursor ? `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ cursor })}` : path, { signal });
  return workListing(data, sectionOf(path) === 'tasks', cursor);
}
const rowKey = (row: WorkRow) => JSON.stringify([row.profile, row.id]);

async function readDetail(path: string, signal: AbortSignal): Promise<WorkRow> {
  const data = await request(path, { signal });
  const task = sectionOf(path).startsWith('tasks/');
  if (data.error !== undefined) throw new Error(`无法读取${task ? '任务' : '工单'}详情。`);
  return workRow(task ? data.task : data.item, task);
}

/**
 * A work item a link names (a team message, the running-jobs pane) that the loaded pages do not list — e.g. one that
 * ended: read by its wi_ ID or slug through each Cell of the scope that could hold it (a slug names its project). None
 * found: undefined; a Cell that cannot be read fails the lookup with the host's words.
 */
async function lookupWork(ref: string, range: Scope, signal: AbortSignal): Promise<WorkRow | undefined> {
  const owner = ref.match(/^(.+)#\d+$/)?.[1];
  const workspace = range.workspace?.path;
  const profiles = [...new Set(range.options.filter(option => option.project !== undefined && (!owner || option.project === owner))
    .map(option => option.profile))];
  for (const profile of profiles) {
    const path = `${api}/work-items/${encodeURIComponent(ref)}?${new URLSearchParams({ profile, ...(workspace ? { workspace } : {}) })}`;
    let data: Record<string, unknown>;
    try { data = await request(path, { signal }); } catch (error) {
      // Not in this Cell, or in a project of it outside the scope: try the next one.
      if (error instanceof HostError && (error.status === 404 || error.status === 403)) continue;
      throw error;
    }
    return workRow(data.item, false);
  }
}

/**
 * One read of `path`, again on retry and whenever `basis` (e.g. the scope's params) is a new object. While it reads again,
 * and when that fails, the value read before stays: what a person opened, typed or was told is not taken away.
 */
function useRead<T>(path: string | undefined, load: (path: string, signal: AbortSignal) => Promise<T>, basis?: object) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ path: string; version: number; read: Read<T> }>();
  // No answer leaves the read as it was (the connection bar says why) and reads again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const finish = (read: Read<T>) => {
      if (!controller.signal.aborted) setResult(previous => ({ path, version, read: previous?.path === path ? { value: previous.read.value, ...read } : read }));
    };
    void load(path, controller.signal).then(value => finish({ value }), error => {
      if (connectionLost(error)) { if (!controller.signal.aborted) outage.lost(); }
      else finish({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [load, path, version, basis, outage.again]);
  const last = result?.path === path ? result : undefined;
  const read = last?.version === version ? last.read : last?.read.value !== undefined ? { value: last.read.value } : undefined;
  return { read, retry: () => setVersion(value => value + 1) };
}

function Icon({ name }: { name: 'search' | 'terminal' | 'plus' }) {
  const paths = {
    plus: 'M8 3v10M3 8h10',
    search: 'M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z',
    terminal: 'M1.6 2.7h12.8v10.6H1.6zM4.3 5.7 6.6 8l-2.3 2.3M8.3 10.3h3.3',
  };
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}


/** The row's type tag beside its title: none for the default 普通. */
function TypeTag({ row }: { row: WorkRow }) {
  const type = workType(row);
  return <>{type !== plainType && <span className="work-type">{type}</span>}
    {row.blockerParked && <span className="work-type work-flag" title={`前置工单 ${row.blockerParked.join('、')} 在等人处理`}>前置被搁置</span>}</>;
}

const displayRef = (row: WorkRow) => row.slug?.match(/#\d+$/)?.[0] ?? row.slug ?? row.id;
const titleOf = (row: WorkRow) => row.goal || row.slug || row.id;

/** The three plain-language lines a ticket waiting on a person carries under its title. */
function BriefLines({ brief }: { brief: TicketBrief }) {
  return <span className="work-row-brief">
    <span><b>做什么：</b>{brief.what}</span>
    <span><b>为什么：</b>{brief.why}</span>
    <span><b>做完后：</b>{brief.after}</span>
  </span>;
}

function rowMeta(row: WorkRow, task: boolean) {
  if (task) {
    const elapsed = taskElapsed(row);
    return [row.project, row.profile, elapsed !== undefined ? formatDuration(elapsed) : undefined];
  }
  return [row.project, row.currentStep && stepLabel(row.currentStep), row.updatedAt && relativeTime(row.updatedAt)];
}

/**
 * 「在会话里建」 and 「在会话里聊」: `start` opens the session, `notes` says why none opened or offers the workspaces.
 * `draft`: the session's first words as they stand when it opens, a workspace picked later included.
 */
function useSessionOpening(open: Props['onFileInSession'], label: string, draft: string) {
  const closed = useClosed();
  const words = useRef(draft);
  words.current = draft;
  /** The start being answered; a reset leaves an earlier one unanswered. */
  const asked = useRef(0);
  const [state, setState] = useState<{ reading?: true; choices?: Workspace[]; project?: string; note?: string }>({});
  const openAt = (path: string) => { setState({}); open?.(path, words.current); };
  /**
   * The workspaces of this host that map the AIHub·项目, read now (a binding may have changed since the page read them):
   * none says so and opens nothing, one opens at once, several are offered.
   */
  async function start(profile: string, project: string) {
    const ask = ++asked.current;
    const gone = () => closed.current || ask !== asked.current;
    setState({ reading: true });
    let found: Workspace[];
    try {
      found = (await readIndex(new AbortController().signal)).workspaces
        .filter(row => row.bindings.some(binding => binding.profile === profile && binding.projects.includes(project)));
    } catch (error) {
      if (!gone()) setState({ note: `无法读取这台主机的工作空间：${errorText(error)}` });
      return;
    }
    if (gone()) return;
    if (!found.length) setState({ note: `项目 ${project} 还没有绑定到这台主机的工作空间，请先在「设置 › 工作空间」里绑定，再${label}。` });
    else if (found.length === 1) openAt(found[0].path);
    else setState({ choices: found, project });
  }
  const notes = <>
    {state.note && <p className="work-create-chat-note" role="alert">{state.note}</p>}
    {state.choices && <div className="work-create-chat-choices" role="group" aria-label="选择在哪个工作空间开会话">
      <p>项目 {state.project} 绑定在这台主机的多个工作空间，选一个开会话：</p>
      {state.choices.map(row => <Button key={row.path} size="small" title={row.path} onClick={() => openAt(row.path)}>{row.name}</Button>)}
    </div>}
  </>;
  return { start, notes, reading: Boolean(state.reading), reset: () => { asked.current++; setState({}); } };
}

function ItemDetail({ section, row, workspace, onList, onRead, onOpenRunning, catalogs, runView, decide, onFileInSession }: {
  section: Section; row: WorkRow; workspace?: string; onList: () => void; onOpenRunning?: Props['onOpenRunning'];
  /** The item as the detail read it: its row in the list follows. */
  onRead: (item: WorkRow) => void;
  catalogs?: SettingsHarnessCatalogs; runView?: Props['runView']; decide?: Props['decide']; onFileInSession?: Props['onFileInSession'];
}) {
  // A phone's detail replaces the page's head: 「← #1 标题」 is its one title row.
  // Off a phone the detail beside the list has 关闭详情, one in the list's place (a narrow page) 返回列表; the stylesheet
  // shows one of them.
  const phone = usePhone();
  const path = `${api}/${section}/${encodeURIComponent(row.id)}?${new URLSearchParams({ profile: row.profile, ...(workspace ? { workspace } : {}) })}`;
  const { read, retry } = useRead(path, readDetail);
  const item = read?.value ?? row;
  useEffect(() => { if (read?.value) onRead(read.value); }, [read?.value]); // eslint-disable-line react-hooks/exhaustive-deps
  const session = useSessionOpening(onFileInSession, '在会话里聊',
    `请按 ticket-talk 技能和我聊工单 ${item.slug ?? item.id}（AIHub ${item.profile}）：${item.goal}\n先读正文、评论和方案审查，再和我把它聊清楚。\n\n我想说的：`);
  const chat = onFileInSession && <>
    <Button size="small" className="work-prep-chat" disabled={session.reading} onClick={() => void session.start(item.profile, item.project)}>
      {session.reading ? '正在查找工作空间…' : '在会话里聊'}</Button>
    {session.notes}
  </>;
  const profile = row.profile;
  const task = section === 'tasks';
  const watchable = !task && validWorkItem(item.id);
  const status = rowStatus(item, task);
  const canOpen = onOpenRunning && watchable && activeStatus(item.status);
  const report = task ? item.content || item.summary || row.summary : undefined;
  const updatedAt = item.updatedAt ?? row.updatedAt;
  const elapsed = task ? taskElapsed(item) : undefined;
  const feedback = useContext(FeedbackContext);
  const feedbackOn = watchable && feedback ? (step?: string) => feedback({ wi: item.id, profile, ...(workspace && { workspace }), ...(step && { step }) })
    : undefined;
  return <>
    <div className="work-card work-detail-summary">
      {!phone && <button type="button" className="shell-button work-link work-detail-back" data-back-action onClick={onList}><BackIcon />返回列表</button>}
      <div className="work-detail-title">{phone && <button type="button" className="shell-button shell-icon-button work-detail-back"
        data-back-action aria-label="返回列表" title="返回列表" onClick={onList}><BackIcon /></button>}<h2 tabIndex={-1}>{task || !item.goal ? titleOf(item) : `${displayRef(item)} ${item.goal}`}</h2>
        <WorkStatus value={status} />
        {!phone && <button type="button" className="shell-button shell-icon-button work-detail-close" aria-label="关闭详情" title="关闭详情"
          onClick={onList}><CloseIcon /></button>}</div>
      {!task && item.content?.trim() && <WorkBody content={item.content} />}
      <dl className="work-fields">
        <dt>项目</dt><dd>{item.project || '未指定'}</dd>
        {profile && <><dt>AIHub</dt><dd>{profile}</dd></>}
        {!task && item.bundle && <><dt>工作流</dt><dd>{item.bundle}</dd></>}
        {!task && item.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(item.currentStep)}</dd></>}
        {task && item.model && <><dt>模型</dt><dd title={item.model}>{candidateLabel(item.model, catalogs)}</dd></>}
        {task && elapsed !== undefined && <><dt>用时</dt><dd>{formatDuration(elapsed)}{runningTask(item.status) && '（运行中）'}</dd></>}
        {!task && updatedAt && <><dt>最近更新</dt><dd>
          <time dateTime={updatedAt} title={dateMinute(updatedAt)}>{relativeTime(updatedAt)}</time>
        </dd></>}
      </dl>
      {report && <p className="work-callout work-prose">{report}</p>}
      {watchable && read?.value && decide?.(item, workspace, retry, chat)}
      {!task && item.blockerParked && <p className="work-callout work-blocker-parked">
        <strong>前置被搁置</strong>前置工单 {item.blockerParked.join('、')} 停下来在等人处理；它恢复并完成之前，这张工单不会开始执行。</p>}
      {!read ? <Note kind="loading">正在读取{task ? '任务' : '工单'}详情…</Note> : read.error
        ? <Note kind="error" retry={retry}>{read.error}</Note> : task && !report ? <p className="work-callout">
          {runningTask(status) ? '任务仍在运行，完成后可查看报告。' : '暂无任务报告。'}
        </p> : null}
    </div>
    {!task && <section className="work-card work-execution" aria-label="执行步骤">
      <header><h2>执行步骤</h2>
        <div className="work-execution-actions">
          {feedbackOn && <button type="button" className="shell-button work-link" onClick={() => feedbackOn()}>反馈</button>}
          {canOpen && <button type="button" className="shell-button work-link" onClick={() => onOpenRunning(item.id)}>
            <NextIcon />打开运行工单
          </button>}
        </div>
      </header>
      {/* The run ledger's view (ui#21): one data source, live through the run topic; a work item this host holds no
          run of says so inside the view. */}
      {!watchable ? <Note>暂无执行步骤</Note>
        : read?.error && !read.value ? <Note>读取工单详情后才能查看执行步骤。</Note>
          : runView ? <div className="work-execution-body">{runView(item, workspace)}</div> : <Note>暂无执行步骤</Note>}
    </section>}
    {!task && (item.notes || item.notesError) && <WorkRunNotes notes={item.notes} error={item.notesError} retry={retry} />}
    {!task && item.comments && <WorkComments comments={item.comments} />}
  </>;
}


/**
 * The design's 建工单: the Cell·项目 of the workspace, title and goal, both required. The title is pf's one-line --goal
 * and the goal text the ticket body (what to deliver and how to accept it). The 工作流 (the lane) defaults to the project's
 * default workflow; when its settings cannot be read or that workflow is unavailable on this host, nothing is
 * preselected, and the ticket stays a draft. The lanes offered
 * (GET /api/lanes), one list: the built-in ones (a development host's), the public workflows the chosen project
 * installed (the host pins the installed version when it files the work item; one whose author deleted it is not
 * offered), then the workspace's local lanes — only a host mapping this workspace runs those, which the field's hint
 * says. None at all points at 初始化车道.
 * ×, Esc and 取消 close it at any time; a create under way goes on, and a toast says how it ended
 * (`closed` in onCreated; onUnknown when it may have made the work item).
 */
function CreateWorkItem({ workspace, pairs, initial, lanes: readLanes, projectSettings: readSettings, onClose, onCreated, onUnknown, onFileInSession }: {
  workspace: string; pairs: readonly ScopeOption[]; initial: string; lanes?: Props['lanes'];
  projectSettings?: Props['projectSettings'];
  onClose: (unknown: boolean) => void; onCreated: (item: WorkRow, closed: boolean) => void; onUnknown: () => void;
  onFileInSession?: Props['onFileInSession'];
}) {
  const closed = useClosed();
  const [pairKey, setPairKey] = useState(initial);
  const pair = pairs.find(row => row.key === pairKey);
  const [goal, setGoal] = useState('');
  const [content, setContent] = useState('');
  const [lane, setLane] = useState('');
  const [laneChosen, setLaneChosen] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; unknown?: true }>({});
  const [lanes, setLanes] = useState<{ value?: LaneEntry[]; error?: string }>({});
  const [lanesRead, setLanesRead] = useState(0);
  const [settingsRead, setSettingsRead] = useState<{ key: string; value?: ProjectSettings; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    setLanes({});
    readLanes?.(workspace, pair?.project ?? '', controller.signal).then(value => { if (!controller.signal.aborted) setLanes({ value }); },
      error => { if (!controller.signal.aborted) setLanes({ error: errorText(error) }); });
    return () => controller.abort();
  }, [workspace, pairKey, lanesRead]);
  const profile = pair?.profile;
  const project = pair?.project;
  const pairId = profile !== undefined && project !== undefined ? JSON.stringify([profile, project]) : '';
  useEffect(() => {
    setSettingsRead(undefined);
    if (!pairId || !readSettings || profile === undefined || project === undefined) return;
    const controller = new AbortController();
    const key = pairId;
    readSettings(profile, project, controller.signal).then(
      value => { if (!controller.signal.aborted) setSettingsRead({ key, value }); },
      error => { if (!controller.signal.aborted) setSettingsRead({ key, error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [pairId, profile, project, readSettings]);
  const current = settingsRead?.key === pairId ? settingsRead : undefined;
  const boundSettings = current?.value;
  const builtin = lanes.value?.filter(row => row.source === 'factory') ?? [];
  const locals = lanes.value?.filter(row => row.source === 'workspace') ?? [];
  const local = locals.some(row => row.name === lane);
  const bound = boundSettings ? defaultWorkflow(boundSettings) : undefined;
  const boundLabel = boundSettings?.default_workflow ? '项目绑定的工作流' : '默认工作流';
  const boundUnavailable = Boolean(lanes.value && bound && ![...builtin, ...locals].some(row => row.name === bound));
  useEffect(() => {
    if (laneChosen || !lanes.value || !boundSettings) return;
    const name = defaultWorkflow(boundSettings);
    if (lanes.value.some(row => (row.source === 'factory' || row.source === 'workspace') && row.name === name)) setLane(name);
  }, [laneChosen, lanes.value, boundSettings]);
  // Nothing to run a work item on yet: the entry says where a lane comes from.
  const noLanes = Boolean(lanes.value) && !builtin.length && !locals.length;
  const valid = pair?.project !== undefined && goal.trim() !== '' && !/[\r\n]/.test(goal) && [...goal.trim()].length <= 500 && content.trim() !== '';
  const locked = Boolean(state.sending || state.unknown);
  const close = () => onClose(Boolean(state.unknown));

  /** The new session's message box: the project, how the session files the work item, and what the form holds so far. */
  const opening = (project: string, profile: string) => `我要在项目 ${project}（AIHub ${profile}）下建一张工单。请按 ticket-talk 技能聊清楚再建票；`
    + `建好后给出票号（${project}#编号）。\n\n想做的事：${[goal.trim(), content.trim()].filter(Boolean).join('\n')}`;
  const session = useSessionOpening(onFileInSession && ((path, draft) => { onFileInSession(path, draft); onClose(false); }), '在会话里建',
    pair?.project ? opening(pair.project, pair.profile) : '');
  const unknownText = '无法确认工单是否已创建，请核对列表，勿重复创建。';

  async function create() {
    if (!pair?.project) return;
    setLaneChosen(true);
    setState({ sending: true });
    let data: Record<string, unknown>;
    try {
      data = await request(`${api}/work-items`, { body: {
        workspace, profile: pair.profile, project: pair.project, goal: goal.trim(), content, ...(lane ? { bundle: lane } : {}),
      } });
    } catch (error) {
      if (!closed.current) {
        setState(writeRefused(error) ? { error: '主机拒绝创建工单。', detail: error.message } : { error: errorText(error), unknown: true });
      } else if (writeRefused(error)) toast(`主机拒绝创建工单：${error.message}`, { tone: 'error' });
      else {
        toast(unknownText, { tone: 'error' });
        onUnknown();
      }
      return;
    }
    let item: WorkRow;
    try { item = workRow(data.item, false); }
    catch {
      // pf answered with a record this page cannot read: the work item may exist all the same.
      if (!closed.current) setState({ error: '无法确认工单是否已创建，请刷新核对，勿重复提交。', unknown: true });
      else {
        toast(unknownText, { tone: 'error' });
        onUnknown();
      }
      return;
    }
    onCreated(item, closed.current);
  }

  return <Dialog title="建工单" onClose={close} onSubmit={() => { if (valid && !locked) void create(); }} footer={<>
    <Button onClick={close}>{state.unknown ? '关闭并刷新列表' : '取消'}</Button>
    {onFileInSession && <Button className="work-create-chat" disabled={pair?.project === undefined || locked || session.reading}
      onClick={() => { if (pair?.project) void session.start(pair.profile, pair.project); }}>{session.reading ? '正在查找工作空间…' : '在会话里建'}</Button>}
    <Button kind="primary" type="submit" disabled={!valid || locked}>{state.sending ? '正在创建…' : lane ? '建工单' : '存为草稿'}</Button>
  </>}>
    <Field label="AIHub · 项目"><select value={pairKey} disabled={locked || pairs.length < 2} aria-label="AIHub · 项目"
      onChange={event => { setPairKey(event.target.value); setLane(''); setLaneChosen(false); session.reset(); }}>
      {pairs.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></Field>
    <Field label="标题"><input aria-label="标题" required maxLength={500} value={goal} readOnly={locked}
      placeholder="例如 检查发布说明" onChange={event => setGoal(event.target.value.replace(/[\r\n]+/g, ' '))} /></Field>
    <Field label="目标"><textarea ref={continueMarkdownLists} aria-label="目标" required rows={5} value={content} readOnly={locked}
      placeholder="要交付什么？如何验收？" onChange={event => setContent(event.target.value)} /></Field>
    <Field label="工作流" hint={local ? '本地工作流仅本主机可执行：工单被别的主机认领时找不到它，会卡在队列里。' : undefined}>
      <select aria-label="工作流" value={lane} disabled={locked} onChange={event => { setLaneChosen(true); setLane(event.target.value); }}>
        <option value="">先不选，存为草稿</option>
        {builtin.length + locals.length > 0 && <optgroup label="工作流">
          {builtin.map(row => <option key={row.name} value={row.name}>{`${row.name} · 已安装`}</option>)}
          {locals.map(row => <option key={row.name} value={row.name}>{`${row.name} · 本地`}</option>)}</optgroup>}
      </select></Field>
    {boundUnavailable && <p className="desktop-field-hint" role="note">{boundLabel} {bound} 在本机不可用。</p>}
    {current?.error && <p className="desktop-field-hint" role="note">
      无法读取项目设置，未预选默认工作流：{current.error}。仍可手动选择工作流，或先存为草稿。</p>}
    {pairId && readSettings && !current && <p className="desktop-field-hint" role="status">正在读取项目设置…</p>}
    {noLanes && <div className="work-create-no-lanes" role="note">
      <p>这个项目还没有可用的工作流：在「工作流」页新建一条，或从内置安装入口重装一条。</p>
    </div>}
    {!lanes.value && !lanes.error && <p className="desktop-field-hint" role="status">正在读取工作流…</p>}
    {lanes.error && <ErrorDetail detail={lanes.error}>无法读取工作流，现在只能存为草稿。</ErrorDetail>}
    {lanes.error && <Button size="small" className="work-create-lanes-retry" onClick={() => setLanesRead(value => value + 1)}>重新读取工作流</Button>}
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {session.notes}
  </Dialog>;
}

/** Where a requested work item is not in the selected scope: another project's slug, or a reference it cannot find. */
function notFoundText(wi: string, range: Scope) {
  const owner = wi.match(/^(.+)#\d+$/)?.[1];
  const where = range.workspace ? `工作空间「${range.workspace.name}」` : '已添加的工作空间';
  return owner && !range.options.some(option => option.project === owner)
    ? `${wi} 属于项目 ${owner}，${where}未配置此项目。`
    : `${where}中没有工单 ${wi}。`;
}

function WorkSection({ section, onOpenRunning, range, filter, onFilter, type, onType, catalogs, runView, decide, lanes, projectSettings, focus, onFocused, actions, onFileInSession }: {
  section: Section; onOpenRunning?: Props['onOpenRunning']; range: Scope; onFileInSession?: Props['onFileInSession'];
  /** The title row's end, where 建工单 goes (the page's 「工单｜任务」 row is its title, UI-COPY R2). */
  actions: HTMLElement | null;
  /** The status labels shown (statusChoices'), all of them by default. */
  filter: readonly string[]; onFilter: (value: readonly string[]) => void;
  /** The work-item type shown ('' every type; workType's labels). */
  type: string; onType: (value: string) => void;
  /** The host's connected-model catalogs, which name a task's model in its detail. */
  catalogs?: SettingsHarnessCatalogs;
  /** The step view of a work item this host runs (ui#21): see Props. */
  runView?: Props['runView'];
  /** What an item asks of a person before it runs: see Props. */
  decide?: Props['decide'];
  /** The lanes offered by 建工单's 工作流 field: see Props. */
  lanes?: Props['lanes'];
  /** 建工单's project settings read for its default workflow: see Props. */
  projectSettings?: Props['projectSettings'];
  focus?: WorkItemFocus; onFocused: () => void;
}) {
  const phone = usePhone();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  /** The opened work item's row, kept so the detail stays open when a new list read omits it. */
  const [linked, setLinked] = useState<WorkRow>();
  const [creating, setCreating] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  /** A work item a reference in the shown detail opened (WorkRefs): handled as a link's focus request. */
  const [referenced, setReferenced] = useState<WorkItemFocus>();
  const task = section === 'tasks';
  const label = task ? '任务' : '工单';
  const prompt = task ? '搜索任务或项目' : '搜索工单、项目或编号';
  const params = new URLSearchParams(range.params);
  const every = allSelected(filter);
  if (!task) params.set('status', hostView(filter));
  const path = `${api}/${section}${params.size ? `?${params}` : ''}`;
  const paged = usePagedRead(path, readListing, rowKey, range.params);
  const read = paged.first;
  const listing = read?.value;
  /** The opened items as their details read them since this list was read: their rows show the same status. */
  const [seen, setSeen] = useState<{ items: ReadonlyMap<string, WorkRow>; listing?: WorkListing }>();
  const rows = paged.rows.map(row => {
    const item = seen?.listing === listing ? seen?.items.get(rowKey(row)) : undefined;
    return item ? { ...row, status: item.status, displayStatus: item.displayStatus } : row;
  });
  const partials = paged.partials;
  const retry = paged.retry;
  /** A create may have made the work item: read the list again, and keep a way to read it once more. */
  const unknownCreate = () => {
    setNotice({ text: '无法确认工单是否已创建，请核对列表，勿重复创建。', refresh: true });
    retry();
  };
  const search = query.trim().toLocaleLowerCase();
  // The type, like the search, filters the pages read so far: the list's end stays in view and reads on (ListEnd) until
  // the list fills or 「已全部加载」. The AIHub's list filters one lane exactly and cannot select 登记 (no lane) or an
  // epic (children), so the host does not filter by type.
  const visible = rows.filter(row => (task || every || filter.includes(statusLabel(rowStatus(row, task)))) &&
    (task || !type || workType(row) === type) &&
    [row.id, row.slug, row.goal, row.project].some(value => value?.toLocaleLowerCase().includes(search)));
  // The types to pick: the known ones, then any other lane the rows read so far run (a workspace's own lane).
  const typeOptions = [...types, ...[...new Set(rows.map(workType))].filter(value => !types.includes(value)).sort((a, b) => a.localeCompare(b))];
  const inScope = (row: WorkRow) => (range.option ? [range.option] : range.options).some(({ profile, project }) =>
    profile === row.profile && (project === undefined || project === row.project));
  const selection = visible.find(row => row.id === selected) ?? (linked && linked.id === selected && inScope(linked) ? linked : undefined);
  const detailRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listPane = useRef<HTMLElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const workspace = range.workspace?.path;
  const pairs = range.options.filter(option => option.project !== undefined);
  // The list and the detail scroll on their own: another list starts at its top, another selection at the detail's top.
  useLayoutEffect(() => { if (listPane.current) listPane.current.scrollTop = 0; }, [path]);
  useLayoutEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
    if (selection) {
      // A link's work item may lie further down the list: its row comes into view beside the detail.
      const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>('button[data-id]') ?? []).find(button => button.dataset.id === selection.id);
      if (row?.checkVisibility()) row.scrollIntoView({ block: 'nearest' });
      detailRef.current?.querySelector('h2')?.focus();
    }
    else if (returnFocus.current) {
      const row = Array.from(listRef.current?.querySelectorAll('button') ?? []).find(button => button.dataset.id === returnFocus.current);
      row?.focus();
      returnFocus.current = undefined;
    }
  }, [selection?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const request = referenced ?? focus;
  const handled = () => { if (referenced) setReferenced(undefined); else onFocused(); };
  useEffect(() => {
    const focus = request;
    const onFocused = handled;
    if (!focus || task !== 'task' in focus || !listing) return;
    // Team messages may name a work item by its slug instead of its wi_ ID.
    const found = 'task' in focus ? rows.find(row => row.id === focus.task && row.profile === focus.profile)
      : rows.find(row => row.id === focus.wi || row.slug === focus.wi);
    if (found) {
      // The status filter stays: the row is selected even where the filter would not list it.
      setNotice(undefined);
      setQuery('');
      onType('');
      setLinked(found);
      setSelected(found.id);
    } else if (range.option) {
      // Only one Cell·项目 is listed: look again in all of the workspace's pairs.
      range.selectOption('');
      return;
    } else if ('task' in focus) {
      if (listing.unavailable === undefined) {
        setNotice({ text: `${range.workspace ? `工作空间「${range.workspace.name}」` : '已添加的工作空间'}中没有任务 ${focus.task}。` });
      }
    } else {
      // Not in the pages read so far (e.g. it ended, or lies further down): read it on its own.
      const controller = new AbortController();
      const wanted = focus.wi;
      void lookupWork(wanted, range, controller.signal).then(row => {
        if (controller.signal.aborted) return;
        if (row) {
          setNotice(undefined);
          setLinked(row);
          setSelected(row.id);
        } else setNotice({ text: notFoundText(wanted, range) });
        onFocused();
      }, error => {
        if (controller.signal.aborted) return;
        setNotice({ text: `无法读取工单 ${wanted}：${errorText(error)}` });
        onFocused();
      });
      return () => controller.abort();
    }
    onFocused();
  }, [request, listing]); // eslint-disable-line react-hooks/exhaustive-deps
  const project = !task ? selection?.project : undefined;
  const refs = useMemo(() => project === undefined ? undefined : { project, open: (wi: string) => setReferenced({ wi }) }, [project]);

  return <>
    {/* A phone's is the title row's 「＋」, named 建工单 as the desktop's button reads. */}
    {actions && !task && listing && workspace && pairs.length > 0 && createPortal(phone
      ? <Button kind="icon" className="work-create-open" aria-label="建工单" title="建工单" icon={<Icon name="plus" />}
        onClick={() => { setNotice(undefined); setCreating(range.option?.key ?? pairs[0].key); }} />
      : <Button kind="primary" className="work-create-open"
        icon={<Icon name="plus" />} onClick={() => { setNotice(undefined); setCreating(range.option?.key ?? pairs[0].key); }}>建工单</Button>, actions)}
    {/* A phone files by the form only (it keeps the main things). */}
    {creating && workspace && <CreateWorkItem workspace={workspace} pairs={pairs} initial={creating} lanes={lanes} projectSettings={projectSettings}
      onFileInSession={phone ? undefined : onFileInSession}
      onClose={unknown => {
      setCreating(undefined);
      if (unknown) unknownCreate();
    }} onUnknown={unknownCreate} onCreated={(item, closed) => {
      toast(`已创建 ${displayRef(item)}`);
      // Made after its dialog closed: the list shows it, the page stays as the owner left it.
      if (closed) return retry();
      setCreating(undefined);
      setNotice(undefined);
      setQuery('');
      onFilter(statusLabels);
      onType('');
      if (range.option && range.option.key !== JSON.stringify([item.profile, item.project])) range.selectOption('');
      setSelected(item.id);
      retry();
    }} />}
    {notice && <div className="work-notice">
      <p role="alert">{notice.text}</p>
      {notice.refresh && <button type="button" className="shell-button work-link" disabled={!read} onClick={retry}>刷新列表</button>}
    </div>}
    {rows.length > 0 && partials.map(partial => <div className="work-notice" key={partial.unavailable}>
      <div className="work-notice-text"><p role="alert">{partial.unavailable}</p><FailureReason failure={partial.failure} /></div>
    </div>)}
    {listing?.unavailable !== undefined && !rows.length ? <>
      <ScopePicker scope={range} className="work-unavailable-scope" />
      <EmptyState tone="alert" actions={listing.failure && <FailureReason failure={listing.failure} />}>
        {listing.unavailable || `${label}列表暂不可用。`}
      </EmptyState>
    </> : <div className={`work-columns work-items-columns${selection ? ' has-selection' : ''}`}>
      <div className="work-list-pane">
        {/* The filter row heads the list column only, so the detail column starts level with it (design work.js:141).
            One row, the dropdowns first (owner 2026-12-02): 项目, 类型, 状态, then search in the remaining width, a magnifier
            where the column is narrow (list-filters.css). Closed, the type and status say 类型 and 状态 until filtered. */}
        <div className="work-toolbar list-toolbar" data-filters={task ? 1 : 3}>
          <ScopePicker scope={range} />
          {!task && <ChoiceSelect className="work-type-filter" label="工单类型" value={type} summary={type || '类型'}
            groups={[{ key: 'types', choices: [{ value: '', label: '全部类型' }, ...typeOptions.map(value => ({ value, label: value }))] }]}
            onChange={value => { onType(value); setSelected(undefined); }} />}
          {!task && <CheckboxSelect className="work-status-filter" label="工单状态" options={statusLabels} selected={filter}
            summary={statusSummary(filter)} spoken={every ? '全部状态' : statusSummary(filter)} presets={statusPresets}
            onChange={value => { onFilter(value); setSelected(undefined); }} />}
          <ListSearch className="work-search" label={prompt} value={query} icon={<Icon name="search" />}
            onChange={value => { setQuery(value); setSelected(undefined); }} />
        </div>
        <section className="work-card work-list" ref={listPane} aria-label={`${label}列表`}>
          {visible.length > 0 ? <ul ref={listRef}>{visible.map(row => <li key={rowKey(row)}>
            <button className="work-row" type="button" data-id={row.id} aria-pressed={selection?.id === row.id}
              onClick={() => { setLinked(row); setSelected(row.id); }}>
              {task ? <span className="work-row-icon"><Icon name="terminal" /></span>
                : <span className="work-ref" title={row.slug}>{displayRef(row)}</span>}
              <span className="work-row-text"><strong className="work-row-title" title={titleOf(row)}>{!task && <TypeTag row={row} />}{titleOf(row)}</strong>
                {row.status === 'needs_owner' && row.brief && <BriefLines brief={row.brief} />}
                <small>{rowMeta(row, task).filter(Boolean).join(' · ')}</small></span>
              <WorkStatus value={rowStatus(row, task)} />
            </button>
          </li>)}</ul> : read?.error ? <Note kind="error" retry={retry}>{read.error}</Note> : !listing ? <Note kind="loading">正在读取{label}…</Note>
            : <Note>{query || range.option || (!task && (!every || type)) ? `没有匹配的${label}`
              // The page's description, its title row now only 「工单｜任务」, lives in an empty list's note (UI-COPY A9).
              : <>暂无{label}<small className="work-note-hint">{task ? '这里显示一次性任务的状态与报告。' : '这里显示工单的进度与交付。'}</small></>}</Note>}
          {/* Rows filtered out by the search still page on: the end stays in view and reads on until a match or the end. */}
          {listing && (rows.length > 0 || paged.end !== 'done') &&
            <ListEnd state={paged.end} error={paged.error} onLoad={paged.more} noun={label} count={rows.length} read={read} />}
        </section>
      </div>
      <section className="work-detail" ref={detailRef} aria-label={`${label}详情`}>
        {selection ? <WorkRefs.Provider value={refs}><ItemDetail key={selection.id} row={selection} section={section} workspace={workspace}
          onOpenRunning={onOpenRunning} catalogs={catalogs} runView={runView} decide={decide} onFileInSession={onFileInSession}
          onRead={item => setSeen(last => ({ listing, items: new Map([...(last && last.listing === listing ? last.items : []), [rowKey(item), item]]) }))}
          onList={() => { returnFocus.current = selection.id; setSelected(undefined); }} /></WorkRefs.Provider>
          : <div className="work-card work-detail-empty"><Note>{task ? '从左侧选择一项任务。' : '从左侧选择一张工单。'}</Note></div>}
      </section>
    </div>}
  </>;
}

export function WorkItemsView({ onOpenRunning, blocked, connectionAction, onAddWorkspace, focusRequest, onFocusDone, scope,
  workspaceRevision, onFileInSession, catalogs, runView, decide, lanes, projectSettings }: Props) {
  const [section, setSection] = useState<Section>('work-items');
  const range = useScope(scope, 'filter', !blocked, workspaceRevision);
  const { status } = range;
  const [filter, setFilter] = useState<readonly string[]>(statusLabels);
  const [type, setType] = useState('');
  const page = useRef<HTMLElement | null>(null);
  const attach = useCallback((node: HTMLElement | null) => { page.current = node; }, []);
  const label = useId();
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const phone = usePhone();
  // The sidebar opens and leaves this page (owner 2026-12-02: no 「返回会话」): opening it moves focus to the page itself,
  // so the next Tab reaches its section tabs.
  useLayoutEffect(() => { page.current?.focus({ preventScroll: true }); }, []);
  // The work item list resolves the request; the owner calls it done so it never runs again.
  useEffect(() => { if (focusRequest) setSection('task' in focusRequest ? 'tasks' : 'work-items'); }, [focusRequest]);
  return <main ref={attach} className="work-workspace" aria-labelledby={label} tabIndex={-1} data-phone={phone || undefined}>
    <div className="work-content">
      <span className="shell-visually-hidden" id={label}>工作</span>
      {/* The title row's 「工单｜任务」 says which list this is (UI-COPY R2); the heading names it for a screen reader. */}
      <h1 className="shell-visually-hidden">{section === 'tasks' ? '任务' : '工单'}</h1>
      <div className="work-navigation">
        <nav className="work-segments work-section-tabs" aria-label="工作分类">
          <button type="button" aria-pressed={section === 'work-items'} onClick={() => setSection('work-items')}>工单</button>
          <button type="button" aria-pressed={section === 'tasks'} onClick={() => setSection('tasks')}>任务</button>
        </nav>
        {/* Without a list (no Cell·项目 yet, a read error) the picker stays here, so another workspace can still be picked. */}
        {!blocked && status.kind !== 'ready' && <ScopePicker scope={range} />}
        <div ref={setActions} className="work-head-actions" />
      </div>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState> : status.kind !== 'ready' ? <ScopeState scope={range} configure={connectionAction} addWorkspace={onAddWorkspace} />
        : <WorkSection key={section} section={section} onOpenRunning={onOpenRunning} range={range}
          filter={filter} onFilter={setFilter} type={type} onType={setType} catalogs={catalogs} runView={runView} decide={decide}
          lanes={lanes} projectSettings={projectSettings}
          focus={focusRequest} onFocused={() => onFocusDone?.()} actions={actions} onFileInSession={onFileInSession} />}
    </div>
  </main>;
}
