import { terminalWorkItemStatuses, workflowLabel, workItemDisplayStatuses } from '@polyforge/contract';
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import { defaultWorkflow, errorText } from '@polyforge/contract';
import { JiraIssue, Note, WorkAutoRecords, WorkBody, WorkRunNotes } from './WorkDetails.tsx';
import {
  runningTask, taskElapsed, validWorkItem, workListing, workRow,
} from '@polyforge/contract';
import type { TicketBrief, WorkListing, WorkRow } from '@polyforge/contract';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { CheckboxSelect, ChoiceSelect, CommentThread, ListSearch } from '@polyforge/ui/kit/components';
import { ListEnd, usePagedRead } from '@polyforge/ui/kit/components';
import { FailureReason } from '@polyforge/ui/kit/components';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import { ScopePicker, ScopeState, useScope, useSessionOpening } from '@polyforge/ui/kit/components';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from '@polyforge/ui/kit/components';
import { BackIcon, CloseIcon, NextIcon } from '@polyforge/ui/kit/components';
import { cellLabel, usePhone, type WorkItemPlace } from '@polyforge/ui/kit/browser';
import { WorkRefs } from '@polyforge/ui/kit/components';
import type { DataScope, Scope, ScopeOption, ScopeWorkspaces } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/models';
import type { LaneEntry, ProjectSettings, Workspace, WorkspaceIndex } from '@polyforge/contract';
import { candidateLabel, endedStatus, relativeTime, statusLabel, stepLabel, WorkStatus } from './labels.tsx';
import { api, request } from './WorkItemParts.tsx';
import { connectionLost, HostError, writeRefused } from '@polyforge/ui/kit/browser';
import { useAfterOutage } from '@polyforge/ui/kit/browser';
import { continueMarkdownLists } from '@polyforge/ui/kit/browser';
import './work-items-view.css';

type ConnectionAction = { label: string; run: () => void };
type Props = {
  onOpenRunning?: (wi: string) => void; blocked?: string; connectionAction?: ConnectionAction;
  onAddWorkspace?: () => void;
  scope?: DataScope;
  workspaces: ScopeWorkspaces;
  focusRequest?: WorkItemFocus | ReadTicket;
  onFocusDone?: () => void;
  onFileInSession?: (workspace: string, draft: string) => void;
  catalogs?: SettingsHarnessCatalogs;
  runView?: (item: WorkRow, workspace: string | undefined) => ReactNode;
  decide?: (item: WorkRow, workspace: string | undefined, onDecided: () => void, chat?: ReactNode) => ReactNode;
  lanes?: (signal: AbortSignal) => Promise<LaneEntry[]>;
  projectSettings?: (profile: string, project: string, signal: AbortSignal) => Promise<ProjectSettings>;
};
type Section = 'work-items' | 'tasks';
export type TicketFocus = { wi: string } & WorkItemPlace;
export type WorkItemFocus = TicketFocus | { task: string; profile: string; project: string };
export type ReadTicket = { row: WorkRow };
type Read<T> = { value?: T; error?: string };
type Notice = { text: string; refresh?: true; choices?: { label: string; focus: TicketFocus }[] };

const runningStatuses = ['running', 'in_progress'];
const statusChoices: readonly { value: string; label: string }[] = workItemDisplayStatuses.map(s => ({ value: s.value, label: s.label }));
const statusLabels = statusChoices.map(choice => choice.label);
const activeLabels = workItemDisplayStatuses.filter(s => !terminalWorkItemStatuses.includes(s.value)).map(s => s.label);
const statusPresets = [{ label: '全部', values: statusLabels }, { label: '进行中', values: activeLabels }];
const laneTypes = new Map([['develop', '普通'], ['integrate', '集成'], ['release', '发布']]);
const plainType = '普通';
const types = [plainType, 'Epic', '集成', '发布', '登记'];
function workType(row: WorkRow): string {
  if (row.childCount || row.bundle === 'epic') return 'Epic';
  if (!row.bundle) return '登记';
  return laneTypes.get(row.bundle) ?? workflowLabel(row.bundle)!;
}
const activeStatus = (value: string) => runningStatuses.includes(value);
const allSelected = (labels: readonly string[]) => statusLabels.every(label => labels.includes(label));
function hostView(labels: readonly string[]): string {
  if (allSelected(labels)) return 'all';
  if (labels.length === activeLabels.length && activeLabels.every(label => labels.includes(label))) return 'active';
  return statusChoices.filter(choice => labels.includes(choice.label)).map(choice => choice.value).join(',');
}
const rowStatus = (row: WorkRow, task: boolean) => task ? row.status : row.displayStatus ?? row.status;
function statusSummary(labels: readonly string[]) {
  if (allSelected(labels)) return '状态';
  if (labels.length === activeLabels.length && activeLabels.every(label => labels.includes(label))) return '进行中';
  return labels.length === 1 ? labels[0] : `${labels.length} 项`;
}


const sectionOf = (path: string) => new URL(path, location.origin).pathname.slice(api.length + 1);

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

const projectOf = (slug?: string) => slug?.match(/^(.+)#\d+$/)?.[1];
const ownerOf = (focus: WorkItemFocus) => focus.project ?? ('task' in focus ? undefined : projectOf(focus.slug ?? focus.wi));
const pairsOf = (row: Workspace) => row.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })));
const holds = (options: readonly { profile: string; project?: string }[], focus: WorkItemFocus, owner = ownerOf(focus)) => options.filter(option =>
  option.project !== undefined && (!owner || option.project === owner) && (!focus.profile || option.profile === focus.profile));

async function lookupWork(focus: TicketFocus, place: Pick<Scope, 'workspace' | 'options'>, signal: AbortSignal): Promise<WorkRow | undefined> {
  const workspace = place.workspace?.path;
  const profiles = [...new Set(holds(place.options, focus).map(option => option.profile))];
  for (const profile of profiles) {
    const path = `${api}/work-items/${encodeURIComponent(focus.wi)}?${new URLSearchParams({ profile, ...(workspace ? { workspace } : {}) })}`;
    let data: Record<string, unknown>;
    try { data = await request(path, { signal }); } catch (error) {
      if (error instanceof HostError && (error.status === 404 || error.status === 403)) continue;
      throw error;
    }
    return workRow(data.item, false);
  }
}

async function findWork(focus: TicketFocus, range: Scope, signal: AbortSignal): Promise<WorkRow | undefined> {
  for (const place of [range, ...range.groups.filter(({ workspace }) => workspace && workspace.path !== range.workspace?.path)]) {
    const row = await lookupWork(focus, place, signal);
    if (row) return row;
  }
}

function showPlace(range: Scope, { id: wi, profile, project }: WorkRow) {
  const at = { wi, profile, project };
  if (!holds(range.options, at).length) range.select(range.groups.find(({ options }) => holds(options, at).length)!.workspace!.path, '');
  else if (range.option && !holds([range.option], at).length) range.selectOption('');
}

function useRead<T>(path: string | undefined, load: (path: string, signal: AbortSignal) => Promise<T>, basis?: object, first?: T) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ path: string; version: number; read: Read<T> } | undefined>(path && first ? { path, version, read: { value: first } } : undefined);
  const given = useRef(first !== undefined);
  const outage = useAfterOutage();
  useEffect(() => {
    if (!path) return;
    if (given.current) return void (given.current = false);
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


function TypeTag({ row }: { row: WorkRow }) {
  const type = workType(row);
  return <>{type !== plainType && <span className="pf-tag work-type">{type}</span>}
    {row.blockerParked && <span className="pf-tag work-type work-flag" data-tone="amber" title={`前置工单 ${row.blockerParked.join('、')} 在等人处理`}>前置被搁置</span>}</>;
}

const displayRef = (row: WorkRow) => row.slug?.match(/#\d+$/)?.[0] ?? row.slug ?? row.id;
const titleOf = (row: WorkRow) => row.goal || row.slug || row.id;

function BriefLines({ brief }: { brief: TicketBrief }) {
  return <span className="work-row-brief">
    <span><b>做什么：</b>{brief.what}</span>
    <span><b>为什么：</b>{brief.why}</span>
    <span><b>做完后：</b>{brief.after}</span>
  </span>;
}

function rowMeta(row: WorkRow, task: boolean, cells?: WorkspaceIndex['cells']) {
  if (task) {
    const elapsed = taskElapsed(row);
    return [row.project, cellLabel(cells, row.profile), elapsed !== undefined ? formatDuration(elapsed) : undefined];
  }
  return [row.project, row.currentStep && stepLabel(row.currentStep), row.updatedAt && relativeTime(row.updatedAt)];
}

function ItemDetail({ section, row, given, workspace, onList, onRead, onOpenRunning, catalogs, runView, decide, onFileInSession, cells }: {
  section: Section; row: WorkRow; given?: WorkRow; cells?: WorkspaceIndex['cells']; workspace?: string; onList: () => void; onOpenRunning?: Props['onOpenRunning'];
  onRead: (item: WorkRow) => void;
  catalogs?: SettingsHarnessCatalogs; runView?: Props['runView']; decide?: Props['decide']; onFileInSession?: Props['onFileInSession'];
}) {
  const phone = usePhone();
  const at = `${api}/${section}/${encodeURIComponent(row.id)}`, place = { profile: row.profile, ...(workspace ? { workspace } : {}) };
  const path = `${at}?${new URLSearchParams(place)}`;
  const { read, retry } = useRead(path, readDetail, undefined, given);
  useTopic(section === 'tasks' ? undefined : topics.wi(row.profile, row.project), retry, [], false);
  const item = read?.value ?? row;
  useEffect(() => { if (read?.value) onRead(read.value); }, [read?.value]);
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
  const steps = watchable && runView;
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
      <dl className="work-fields">
        <div><dt>项目</dt><dd>{item.project || '未指定'}</dd></div>
        {profile && <div><dt>AIHub</dt><dd>{cellLabel(cells, profile)}</dd></div>}
        {!task && item.bundle && <div><dt>工作流</dt><dd>{workflowLabel(item.bundle)}</dd></div>}
        {!task && item.currentStep && <div><dt>当前步骤</dt><dd>{stepLabel(item.currentStep)}</dd></div>}
        {task && item.model && <div><dt>模型</dt><dd title={item.model}>{candidateLabel(item.model, catalogs)}</dd></div>}
        {task && elapsed !== undefined && <div><dt>用时</dt><dd>{formatDuration(elapsed)}{runningTask(item.status) && '（运行中）'}</dd></div>}
        {!task && updatedAt && <div><dt>最近更新</dt><dd>
          <time dateTime={updatedAt} title={dateMinute(updatedAt)}>{relativeTime(updatedAt)}</time>
        </dd></div>}
        {item.jira && <div className="work-jira"><dt>Jira</dt><dd><JiraIssue jira={item.jira} /></dd></div>}
      </dl>
      {watchable && read?.value && decide?.(item, workspace, retry, chat)}
      {!task && item.blockerParked && <p className="work-callout work-blocker-parked">
        <strong>前置被搁置</strong>前置工单 {item.blockerParked.join('、')} 停下来在等人处理；它恢复并完成之前，这张工单不会开始执行。</p>}
      {!task && item.content?.trim() && <WorkBody content={item.content} />}
      {report && <p className="work-callout work-prose">{report}</p>}
      {!read ? <Note kind="loading">正在读取{task ? '任务' : '工单'}详情…</Note> : read.error
        ? <Note kind="error" retry={retry}>{read.error}</Note> : task && !report ? <p className="work-callout">
          {runningTask(status) ? '任务仍在运行，完成后可查看报告。' : '暂无任务报告。'}
        </p> : null}
    </div>
    {!task && (steps || read) && <section className="work-card work-execution" aria-label="执行步骤">
      <header><h2>执行步骤</h2>
        <div className="work-execution-actions">
          {feedbackOn && <button type="button" className="shell-button work-link" onClick={() => feedbackOn()}>反馈</button>}
          {canOpen && <button type="button" className="shell-button work-link" onClick={() => onOpenRunning(item.id)}>
            <NextIcon />打开运行工单
          </button>}
        </div>
      </header>
      {!watchable ? <Note>暂无执行步骤</Note>
        : read?.error && !read.value ? <Note>读取工单详情后才能查看执行步骤。</Note>
          : steps ? <div className="work-execution-body">{steps(item, workspace)}</div> : <Note>暂无执行步骤</Note>}
    </section>}
    {!task && read?.value && <CommentThread className="work-card" path={`${at}/comments`} place={place} comments={item.thread ?? []} reload={retry}
      onOpenRunning={canOpen ? () => onOpenRunning(item.id) : undefined} />}
    {!task && (item.notes || item.notesError) && <WorkRunNotes notes={item.notes} error={item.notesError} retry={retry} />}
    {!task && item.comments && <WorkAutoRecords comments={item.comments} />}
  </>;
}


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
  const [chosenLane, setChosenLane] = useState<string>();
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; unknown?: true }>({});
  const [lanes, setLanes] = useState<{ value?: LaneEntry[]; error?: string }>({});
  const [lanesRead, setLanesRead] = useState(0);
  const [settingsRead, setSettingsRead] = useState<{ key: string; value?: ProjectSettings; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    setLanes({});
    readLanes?.(controller.signal).then(value => { if (!controller.signal.aborted) setLanes({ value }); },
      error => { if (!controller.signal.aborted) setLanes({ error: errorText(error) }); });
    return () => controller.abort();
  }, [lanesRead]);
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
  const bound = boundSettings ? defaultWorkflow(boundSettings) : undefined;
  const boundLabel = boundSettings?.default_workflow ? '项目绑定的工作流' : '默认工作流';
  const boundUnavailable = Boolean(lanes.value && bound && ![...builtin, ...locals].some(row => row.name === bound));
  const lane = chosenLane ?? (lanes.value && bound && !boundUnavailable ? bound : '');
  const local = locals.some(row => row.name === lane);
  const noLanes = Boolean(lanes.value) && !builtin.length && !locals.length;
  const valid = pair?.project !== undefined && goal.trim() !== '' && !/[\r\n]/.test(goal) && [...goal.trim()].length <= 500 && content.trim() !== '';
  const locked = Boolean(state.sending || state.unknown);
  const close = () => onClose(Boolean(state.unknown));

  const opening = (project: string, profile: string) => `我要在项目 ${project}（AIHub ${profile}）下建一张工单。请按 ticket-talk 技能聊清楚再建票；`
    + `建好后给出票号（${project}#编号）。\n\n想做的事：${[goal.trim(), content.trim()].filter(Boolean).join('\n')}`;
  const session = useSessionOpening(onFileInSession && ((path, draft) => { onFileInSession(path, draft); onClose(false); }), '在会话里建',
    pair?.project ? opening(pair.project, pair.profile) : '');
  const unknownText = '无法确认工单是否已创建，请核对列表，勿重复创建。';

  async function create() {
    if (!pair?.project) return;
    setChosenLane(lane);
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
      onChange={event => { setPairKey(event.target.value); setChosenLane(undefined); session.reset(); }}>
      {!pair && <option value="" disabled>选一个项目</option>}
      {pairs.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></Field>
    <Field label="标题"><input aria-label="标题" required maxLength={500} value={goal} readOnly={locked}
      placeholder="例如 检查发布说明" onChange={event => setGoal(event.target.value.replace(/[\r\n]+/g, ' '))} /></Field>
    <Field label="目标"><textarea ref={continueMarkdownLists} aria-label="目标" required rows={5} value={content} readOnly={locked}
      placeholder="要交付什么？如何验收？" onChange={event => setContent(event.target.value)} /></Field>
    <Field label="工作流" hint={local ? '本地工作流仅本主机可执行：工单被别的主机认领时找不到它，会卡在队列里。' : undefined}>
      <select aria-label="工作流" value={lane} disabled={locked} onChange={event => setChosenLane(event.target.value)}>
        <option value="">先不选，存为草稿</option>
        {builtin.length + locals.length > 0 && <optgroup label="工作流">
          {builtin.map(row => <option key={row.name} value={row.name}>{`${row.name} · 内置`}</option>)}
          {locals.map(row => <option key={row.name} value={row.name}>{`${row.name} · 本地`}</option>)}</optgroup>}
      </select></Field>
    {boundUnavailable && <p className="desktop-field-hint" role="note">{boundLabel} {bound} 在本机不可用。</p>}
    {current?.error && <p className="desktop-field-hint" role="note">
      无法读取项目设置，未预选默认工作流：{current.error}。仍可手动选择工作流，或先存为草稿。</p>}
    {pairId && readSettings && !current && <p className="desktop-field-hint" role="status">正在读取项目设置…</p>}
    {noLanes && <div className="work-create-no-lanes" role="note">
      <p>还没有工作流：在「工作流」页新建一条。</p>
    </div>}
    {!lanes.value && !lanes.error && <p className="desktop-field-hint" role="status">正在读取工作流…</p>}
    {lanes.error && <ErrorDetail detail={lanes.error}>无法读取工作流，现在只能存为草稿。</ErrorDetail>}
    {lanes.error && <Button size="small" className="work-create-lanes-retry" onClick={() => setLanesRead(value => value + 1)}>重新读取工作流</Button>}
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {session.notes}
  </Dialog>;
}

function notFoundText(focus: WorkItemFocus, range: Scope, phone: boolean, index?: WorkspaceIndex) {
  const owner = ownerOf(focus), task = 'task' in focus;
  const ref = task ? focus.task : focus.slug ?? focus.wi;
  const off = owner && index?.workspaces.find(row => row.disabled && holds(pairsOf(row), focus).length);
  if (off) return `${task ? '任务' : '工单'} ${ref} 在已停用的工作空间「${off.name}」里。先${phone ? '在电脑上' : ''}到「设置 › 工作空间」启用它，再打开。`;
  const where = range.workspace ? `工作空间「${range.workspace.name}」` : '已添加的工作空间';
  return owner && !holds(range.options, focus).length
    ? `${ref} 属于项目 ${owner}，${where}未配置此项目。`
    : `${where}中没有${task ? '任务' : '工单'} ${ref}。`;
}

function WorkSection({ section, onOpenRunning, range, filter, onFilter, type, onType, catalogs, runView, decide, lanes, projectSettings, focus, onFocused, actions, onFileInSession, index }: {
  section: Section; onOpenRunning?: Props['onOpenRunning']; range: Scope; index?: WorkspaceIndex; onFileInSession?: Props['onFileInSession'];
  actions: HTMLElement | null;
  filter: readonly string[]; onFilter: (value: readonly string[]) => void;
  type: string; onType: (value: string) => void;
  catalogs?: SettingsHarnessCatalogs;
  runView?: Props['runView'];
  decide?: Props['decide'];
  lanes?: Props['lanes'];
  projectSettings?: Props['projectSettings'];
  focus?: WorkItemFocus | ReadTicket; onFocused: () => void;
}) {
  const phone = usePhone();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  const [linked, setLinked] = useState<{ row: WorkRow; read?: true }>();
  const [creating, setCreating] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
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
  const [seen, setSeen] = useState<{ items: ReadonlyMap<string, WorkRow>; listing?: WorkListing }>();
  const rows = paged.rows.map(row => {
    const item = seen?.listing === listing ? seen?.items.get(rowKey(row)) : undefined;
    return item ? { ...row, status: item.status, displayStatus: item.displayStatus } : row;
  });
  const partials = paged.partials;
  const retry = paged.retry;
  const unknownCreate = () => {
    setNotice({ text: '无法确认工单是否已创建，请核对列表，勿重复创建。', refresh: true });
    retry();
  };
  const search = query.trim().toLocaleLowerCase();
  const visible = rows.filter(row => (task || every || filter.includes(statusLabel(rowStatus(row, task)))) &&
    (task || !type || workType(row) === type) &&
    [row.id, row.slug, row.goal, row.project].some(value => value?.toLocaleLowerCase().includes(search)));
  const typeOptions = [...types, ...[...new Set(rows.map(workType))].filter(value => !types.includes(value)).sort((a, b) => a.localeCompare(b))];
  const inScope = (row: WorkRow) => (range.option ? [range.option] : range.options).some(({ profile, project }) =>
    profile === row.profile && (project === undefined || project === row.project));
  const selection = visible.find(row => rowKey(row) === selected) ?? (linked && rowKey(linked.row) === selected && inScope(linked.row) ? linked.row : undefined);
  const chosen = selection && rowKey(selection);
  const listed = visible.some(row => rowKey(row) === chosen);
  const reaching = linked !== undefined && chosen === rowKey(linked.row) && !task && !rows.some(row => rowKey(row) === chosen) &&
    (every || filter.includes(statusLabel(rowStatus(linked.row, task))));
  useEffect(() => { if (reaching && paged.end === 'more') paged.more(); }, [reaching, paged.end, paged.more]);
  const detailRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listPane = useRef<HTMLElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const workspace = range.workspace?.path;
  const pairs = range.options.filter(option => option.project !== undefined);
  useLayoutEffect(() => { if (listPane.current) listPane.current.scrollTop = 0; }, [path]);
  useLayoutEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
    if (selection) detailRef.current?.querySelector('h2')?.focus();
    else if (returnFocus.current) {
      const row = Array.from(listRef.current?.querySelectorAll('button') ?? []).find(button => button.dataset.key === returnFocus.current);
      row?.focus();
      returnFocus.current = undefined;
    }
  }, [chosen]);
  useLayoutEffect(() => {
    if (!listed) return;
    const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>('button[data-id]') ?? []).find(button => button.dataset.key === chosen);
    const pane = listPane.current?.getBoundingClientRect();
    if (!row?.checkVisibility() || !pane) return;
    const { top, bottom } = row.getBoundingClientRect();
    if (top < Math.max(pane.top, 0) || bottom > Math.min(pane.bottom, window.innerHeight)) row.scrollIntoView({ block: 'center' });
  }, [chosen, listed]);
  const request = referenced ?? focus;
  const handled = () => { if (referenced) setReferenced(undefined); else onFocused(); };
  useEffect(() => {
    const onFocused = handled;
    if (!request || task !== 'task' in request) return;
    const open = (row: WorkRow, read?: true) => {
      setNotice(undefined);
      setQuery('');
      onType('');
      setLinked({ row, read });
      setSelected(rowKey(row));
    };
    if ('row' in request) {
      open(request.row, true);
      return onFocused();
    }
    if (!listing) return;
    const focus = 'task' in request || holds(index?.workspaces.flatMap(pairsOf) ?? [], request).length ? request : { ...request, profile: undefined };
    const twins = 'task' in focus || focus.profile || !projectOf(focus.wi) ? []
      : [...new Set(holds(range.groups.flatMap(group => group.options), focus).map(option => option.profile))];
    const found = rows.find(row => 'task' in focus ? row.id === focus.task && row.profile === focus.profile
      : (row.id === focus.wi || row.slug === focus.wi) && (!focus.profile || row.profile === focus.profile));
    if (twins.length > 1 && !('task' in focus)) {
      setNotice({ text: `有 ${twins.length} 个 AIHub 都有项目 ${projectOf(focus.wi)}，打开哪一个的 ${focus.wi}？`,
        choices: twins.map(profile => ({ label: cellLabel(index?.cells, profile), focus: { ...focus, profile } })) });
    } else if (found) {
      open(found);
    } else if (range.option) {
      range.selectOption('');
      return;
    } else if ('task' in focus) {
      const home = range.groups.find(group => holds(group.options, focus).length)?.workspace?.path;
      if (home && home !== workspace) return range.select(home, '');
      if (listing.unavailable === undefined) setNotice({ text: notFoundText(focus, range, phone, index) });
    } else {
      const controller = new AbortController();
      void findWork(focus, range, controller.signal).then(row => {
        if (controller.signal.aborted) return;
        if (row) {
          showPlace(range, row);
          open(row, true);
        } else setNotice({ text: notFoundText(focus, range, phone, index) });
        onFocused();
      }, error => {
        if (controller.signal.aborted) return;
        setNotice({ text: `无法读取工单 ${focus.slug ?? focus.wi}：${errorText(error)}` });
        onFocused();
      });
      return () => controller.abort();
    }
    onFocused();
  }, [request, listing]);
  const project = !task ? selection?.project : undefined, hub = selection?.profile;
  const refs = useMemo(() => project === undefined ? undefined : { project, open: (wi: string) => setReferenced({ wi, profile: hub }) }, [project, hub]);

  const openCreate = () => {
    setNotice(undefined);
    setCreating((range.option ?? (pairs.length === 1 ? pairs[0] : undefined))?.key ?? '');
  };

  return <>
    {actions && !task && listing && workspace && pairs.length > 0 && createPortal(phone
      ? <Button kind="icon" className="work-create-open" aria-label="建工单" title="建工单" icon={<Icon name="plus" />}
        onClick={openCreate} />
      : <Button kind="primary" className="work-create-open"
        icon={<Icon name="plus" />} onClick={openCreate}>建工单</Button>, actions)}
    {creating !== undefined && workspace && <CreateWorkItem workspace={workspace} pairs={pairs} initial={creating} lanes={lanes} projectSettings={projectSettings}
      onFileInSession={phone ? undefined : onFileInSession}
      onClose={unknown => {
      setCreating(undefined);
      if (unknown) unknownCreate();
    }} onUnknown={unknownCreate} onCreated={(item, closed) => {
      toast(`已创建 ${displayRef(item)}`);
      if (closed) return retry();
      setCreating(undefined);
      setNotice(undefined);
      setQuery('');
      onFilter(statusLabels);
      onType('');
      if (range.option && range.option.key !== JSON.stringify([item.profile, item.project])) range.selectOption('');
      setSelected(rowKey(item));
      retry();
    }} />}
    {notice && <div className="work-notice">
      <p role="alert">{notice.text}</p>
      {notice.choices && <span className="work-notice-choices">{notice.choices.map(({ label, focus }) =>
        <button key={label} type="button" className="shell-button work-link" onClick={() => { setNotice(undefined); setReferenced(focus); }}>{label}</button>)}</span>}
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
        <div className="work-toolbar list-toolbar" data-filters={task ? 1 : 3}>
          <ScopePicker scope={range} />
          {!task && <ChoiceSelect className="work-type-filter" label="工单类型" value={type} summary={type || '类型'}
            groups={[{ key: 'types', choices: [{ value: '', label: '全部类型' }, ...typeOptions.map(value => ({ value, label: value }))] }]}
            onChange={value => { onType(value); setSelected(undefined); }} />}
          {!task && <CheckboxSelect className="work-status-filter" label="工单状态" options={statusLabels} selected={filter}
            summary={statusSummary(filter)} spoken={every ? '全部状态' : statusSummary(filter)} presets={statusPresets}
            onChange={value => { onFilter(value); setSelected(undefined); }} />}
          <ListSearch className="work-search" label={prompt} placeholder={`搜索${label}`} value={query} icon={<Icon name="search" />}
            onChange={value => { setQuery(value); setSelected(undefined); }} />
        </div>
        <section className="work-card work-list" ref={listPane} aria-label={`${label}列表`}>
          {visible.length > 0 ? <ul ref={listRef}>{visible.map(row => <li key={rowKey(row)}>
            <button className="pf-list-row work-row" type="button" data-id={row.id} data-key={rowKey(row)} aria-pressed={chosen === rowKey(row)}
              onClick={() => { setLinked({ row }); setSelected(rowKey(row)); }}>
              {task ? <span className="work-row-icon"><Icon name="terminal" /></span>
                : <span className="work-ref" title={row.slug}>{displayRef(row)}</span>}
              <span className="work-row-text"><strong className="work-row-title" title={titleOf(row)}>{!task && <TypeTag row={row} />}{titleOf(row)}</strong>
                {row.status === 'needs_owner' && row.brief && <BriefLines brief={row.brief} />}
                <small>{rowMeta(row, task, index?.cells).filter(Boolean).join(' · ')}</small></span>
              <WorkStatus value={rowStatus(row, task)} />
            </button>
          </li>)}</ul> : read?.error ? <Note kind="error" retry={retry}>{read.error}</Note> : !listing ? <Note kind="loading">正在读取{label}…</Note>
            : <Note>{query || range.option || (!task && (!every || type)) ? `没有匹配的${label}`
              : <>暂无{label}<small className="work-note-hint">{task ? '这里显示一次性任务的状态与报告。' : '这里显示工单的进度与交付。'}</small></>}</Note>}
          {listing && (visible.length > 0 || paged.end !== 'done') &&
            <ListEnd state={paged.end} error={paged.error} onLoad={paged.more} noun={label} count={rows.length} read={read} />}
        </section>
      </div>
      <section className="work-detail" ref={detailRef} aria-label={`${label}详情`}>
        {selection ? <WorkRefs.Provider value={refs}><ItemDetail key={chosen} cells={index?.cells} row={selection} given={linked?.read && rowKey(linked.row) === chosen ? linked.row : undefined} section={section} workspace={workspace}
          onOpenRunning={onOpenRunning} catalogs={catalogs} runView={runView} decide={decide} onFileInSession={onFileInSession}
          onRead={item => setSeen(last => ({ listing, items: new Map([...(last && last.listing === listing ? last.items : []), [rowKey(item), item]]) }))}
          onList={() => { returnFocus.current = chosen; setSelected(undefined); }} /></WorkRefs.Provider>
          : <div className="work-detail-empty"><Note>{task ? '从左侧选择一项任务。' : '从左侧选择一张工单。'}</Note></div>}
      </section>
    </div>}
  </>;
}

export function WorkItemsView({ onOpenRunning, blocked, connectionAction, onAddWorkspace, focusRequest, onFocusDone, scope,
  workspaces, onFileInSession, catalogs, runView, decide, lanes, projectSettings }: Props) {
  const [section, setSection] = useState<Section>('work-items');
  const range = useScope(scope, 'filter', workspaces);
  const { status } = range;
  const [filter, setFilter] = useState<readonly string[]>(statusLabels);
  const [type, setType] = useState('');
  const page = useRef<HTMLElement | null>(null);
  const attach = useCallback((node: HTMLElement | null) => { page.current = node; }, []);
  const label = useId();
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const phone = usePhone();
  useLayoutEffect(() => { page.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!focusRequest) return;
    setSection('task' in focusRequest ? 'tasks' : 'work-items');
    if ('row' in focusRequest) showPlace(range, focusRequest.row);
  }, [focusRequest]);
  return <main ref={attach} className="work-workspace" aria-labelledby={label} tabIndex={-1} data-phone={phone || undefined}>
    <div className="work-content">
      <span className="shell-visually-hidden" id={label}>工作</span>
      <h1 className="shell-visually-hidden">{section === 'tasks' ? '任务' : '工单'}</h1>
      <div className="work-navigation">
        <nav className="pf-inline-segments work-section-tabs" aria-label="工作分类">
          <button type="button" data-tap aria-pressed={section === 'work-items'} onClick={() => setSection('work-items')}>工单</button>
          <button type="button" data-tap aria-pressed={section === 'tasks'} onClick={() => setSection('tasks')}>任务</button>
        </nav>
        {!blocked && status.kind !== 'ready' && <ScopePicker scope={range} />}
        <div ref={setActions} className="work-head-actions" />
      </div>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState> : status.kind !== 'ready' ? <ScopeState scope={range} configure={connectionAction} addWorkspace={onAddWorkspace} />
        : <WorkSection key={section} section={section} onOpenRunning={onOpenRunning} range={range}
          filter={filter} onFilter={setFilter} type={type} onType={setType} catalogs={catalogs} runView={runView} decide={decide}
          lanes={lanes} projectSettings={projectSettings}
          focus={focusRequest} onFocused={() => onFocusDone?.()} actions={actions} onFileInSession={onFileInSession} index={workspaces.index} />}
    </div>
  </main>;
}
