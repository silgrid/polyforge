import { terminalWorkItemStatuses, unfinishedWorkItemStatuses, workItemStatuses } from '@polyforge/shared';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { errorText } from '../shared/contract.ts';
import {
  jobDispatchResult, jobDispatchView, jobExecution, jobTranscript, runningTask, taskElapsed, validWorkItem, workflowSteps, workListing, workRow,
} from '../shared/jobs-wire.ts';
import type { JobExecution, WorkComment, WorkListing, WorkNote, WorkRow } from '../shared/jobs-wire.ts';
import { dateMinute, formatDuration } from './format.ts';
import { JobAnswerForm, JobAnswerHistory, useShellJobAnswers } from './JobAnswer.tsx';
import { CheckboxSelect, ChoiceSelect, ListSearch } from './CheckboxSelect.tsx';
import { ListEnd, usePagedRead } from './PagedList.tsx';
import { kindLabels } from './RunNotes.tsx';
import { FailureReason, ListNote } from './ReadFailure.tsx';
import type { ListNoteProps } from './ReadFailure.tsx';
import { readIndex, ScopePicker, ScopeState, useScope } from './ScopePicker.tsx';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { BackIcon, CloseIcon, NextIcon } from './ui/icons.tsx';
import { usePhone } from './mobile-shell.ts';
import { SafeSessionMarkdown, WorkRefs } from './SafeSessionMarkdown.tsx';
import type { DataScope, Scope, ScopeOption } from './ScopePicker.tsx';
import type { Workspace } from '@polyforge/shared';
import type { TranscriptSource } from './StepTranscript.tsx';
import { candidateLabel, endedStatus, relativeTime, statusLabel, stepLabel, StepProgress, useDispatchModels, WorkStatus } from './WorkStepPreview.tsx';
import type { DispatchClient, DispatchModels } from './WorkStepPreview.tsx';
import { connectionLost, HostError, hostJson, writeRefused } from './host-login.ts';
import { useAfterOutage } from './after-outage.ts';
import { continueMarkdownLists } from './markdown-list-continuation.ts';
import { confirmLane, listWorkflows, readLaneConfirmation } from './workflow-client.ts';
import { prepFailure, prepRequest, ReadyButton } from './PrepReady.tsx';
import type { LaneConfirmation, WorkflowList } from './workflow-client.ts';
import './list-filters.css';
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
};
type Section = 'work-items' | 'tasks';
export type WorkItemFocus = { wi: string } | { task: string; profile: string };
type Read<T> = { value: T; error?: never } | { error: string; value?: never };
/** A page alert the owner acts on; receipts are toasts. */
type Notice = { text: string; refresh?: true };
const api = '/api/polyforge';

/** The statuses of running and of waiting work, by their label (statusLabel's). */
const runningStatuses = ['running', 'in_progress'];
type Row = WorkRow;
type Listing = WorkListing;
type Execution = JobExecution;
const awaitingStatuses = ['needs_input', 'awaiting_owner'];
/**
 * The status filter's choices, by the label a row shows (statusLabel of rowStatus), each with the AIHub statuses
 * (work-items.ts) the host reads for it. 等待答复 is no AIHub status: a job on this host waiting for the owner's answer,
 * listed among the running, paused and blocked work items.
 */
const statusChoices: readonly { label: string; reads: readonly string[] }[] = [
  ...workItemStatuses.filter(s => unfinishedWorkItemStatuses.includes(s.value)).map(s => ({ label: s.label, reads: [s.value] })),
  { label: '等待答复', reads: ['running', 'paused', 'parked'] },
  ...workItemStatuses.filter(s => terminalWorkItemStatuses.includes(s.value)).map(s => ({ label: s.label, reads: [s.value] })),
];
/** The AIHub's work-item statuses in the host's order: the unfinished ones first. */
const aihubStatuses = workItemStatuses.map(s => s.value as string);
const unfinishedStatuses = unfinishedWorkItemStatuses;
const statusLabels = statusChoices.map(choice => choice.label);
/** 进行中: the unfinished work items, as the host's active view lists them (等待答复 among them). */
const activeLabels = statusLabels.slice(0, unfinishedStatuses.length + 1);
const statusPresets = [{ label: '全部', values: statusLabels }, { label: '进行中', values: activeLabels }];
/**
 * A work item's type. The AIHub stores no kind (v2-converge §12, ruling 1): a work item with children, or on the epic
 * lane, is an epic; one without a lane is a registration ticket (登记: it runs nothing); any other is its lane, the
 * default develop being 普通. A lane of this list's own (a workspace lane) is shown by its name.
 */
const laneTypes = new Map([['develop', '普通'], ['integrate', '集成'], ['release', '发布'], ['micro', '微改']]);
const plainType = '普通';
const types = [plainType, 'Epic', '集成', '发布', '微改', '登记'];
function workType(row: Row): string {
  if (row.childCount || row.bundle === 'epic') return 'Epic';
  if (!row.bundle) return '登记';
  return laneTypes.get(row.bundle) ?? row.bundle;
}
const activeStatus = (value: string) => runningStatuses.includes(value) || awaitingStatuses.includes(value);
const allSelected = (labels: readonly string[]) => statusLabels.every(label => labels.includes(label));
/**
 * The host's list for the selected statuses (`status=`), one paged list the latest by creation first: `all` every status
 * (the default), `awaiting` only the jobs waiting for an answer (no AIHub status says so; not paged), `active` the
 * unfinished ones, else the AIHub statuses the labels need, comma-separated, merged by the host into one order. The rows
 * of a status the list holds but no label selects (运行中 beside 等待答复) are filtered here (statusMatches).
 */
function hostView(labels: readonly string[]): string {
  if (allSelected(labels)) return 'all';
  if (labels.length === 1 && labels[0] === '等待答复') return 'awaiting';
  const reads = new Set<string>(statusChoices.filter(choice => labels.includes(choice.label)).flatMap(choice => choice.reads));
  const statuses = aihubStatuses.filter(status => reads.has(status));
  return statuses.length === unfinishedStatuses.length && unfinishedStatuses.every(status => reads.has(status)) ? 'active' : statuses.join(',');
}
/** The status dropdown's closed face (owner 2026-12-02): 状态 when all are selected, 进行中, the one label, or how many. */
function statusSummary(labels: readonly string[]) {
  if (allSelected(labels)) return '状态';
  if (labels.length === activeLabels.length && activeLabels.every(label => labels.includes(label))) return '进行中';
  return labels.length === 1 ? labels[0] : `${labels.length} 项`;
}
/** The status a list row shows: 等待答复 for a job waiting for the owner's answer, else the AIHub's. */
const rowStatus = (row: Row) => row.awaiting && !endedStatus(row.status) ? 'awaiting_owner' : row.status;


/**
 * One request to the workstation's work-item API: a GET, or a POST of `body`. A refusal's own text (pf's wording included)
 * is what the owner acts on. A write the workstation marks `outcome: 'refused'` wrote nothing (writeRefused); any other
 * failed write may have taken effect.
 */
const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });

/** The Cell a work item runs in, and the workspace whose scope the workstation checks it against. */
const cellQuery = (wi: string, profile: string, workspace: string | undefined) => ({ wi, profile, ...(workspace ? { workspace } : {}) });

function dispatchClient(wi: string, profile: string, workspace: string | undefined): DispatchClient {
  const query = cellQuery(wi, profile, workspace);
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async view(signal) {
      const view = jobDispatchView(await request(`${api}/override?${new URLSearchParams(query)}`, { signal }), wi);
      if (!view) throw new Error('主机返回了无效的派发设置。');
      return view;
    },
    async save(step, change) {
      const result = jobDispatchResult(await request(`${api}/override`, { body: { ...query, step, ...change } }));
      if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
      return result;
    },
  };
}

/** The step agents' conversation of one work item (polyforge#287), read page by page. */
function transcriptSource(wi: string, profile: string, workspace: string | undefined): TranscriptSource {
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async read({ step, round, spawn, after }, signal) {
      // A dispatch without a recorded round is named by its spawn alone; the workstation refuses it with a step or round.
      const selection: Record<string, string> = spawn !== undefined ? { spawn: String(spawn) }
        : { step, ...(round !== undefined ? { round: String(round) } : {}) };
      const query = new URLSearchParams({ ...cellQuery(wi, profile, workspace), ...selection, ...(after ? { after: String(after) } : {}) });
      const read = jobTranscript(await request(`${api}/transcript?${query}`, { signal }), wi);
      if (!read) throw new Error('主机返回了无效的步骤对话。');
      return read;
    },
  };
}

const sectionOf = (path: string) => new URL(path, location.origin).pathname.slice(api.length + 1);

/**
 * `GET /api/polyforge/(work-items|tasks)?workspace[&profile&project&status][&cursor]`: one page of the rows of the selected
 * Cell·项目 pairs, the page after `cursor` (a previous page's `nextCursor`). A later page no list could read is no page:
 * it fails with the host's reason, so reading it again retries.
 */
async function readListing(path: string, cursor: string | undefined, signal: AbortSignal): Promise<Listing> {
  const data = await request(cursor ? `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ cursor })}` : path, { signal });
  return workListing(data, sectionOf(path) === 'tasks', cursor);
}
const rowKey = (row: Row) => JSON.stringify([row.profile, row.id]);

async function readDetail(path: string, signal: AbortSignal): Promise<Row> {
  const data = await request(path, { signal });
  const task = sectionOf(path).startsWith('tasks/');
  if (data.error !== undefined) throw new Error(`无法读取${task ? '任务' : '工单'}详情。`);
  const row = workRow(task ? data.task : data.item, task);
  const { pathname, searchParams } = new URL(path, location.origin);
  if (pathname !== `${api}/${task ? 'tasks' : 'work-items'}/${encodeURIComponent(row.id)}` || row.profile !== searchParams.get('profile')) {
    throw new Error('主机返回的详情与所选记录不符。');
  }
  return row;
}

/**
 * A work item a link names (a team message, the running-jobs pane) that the loaded pages do not list — e.g. one that
 * ended: read by its wi_ ID or slug through each Cell of the scope that could hold it (a slug names its project). None
 * found: undefined; a Cell that cannot be read fails the lookup with the host's words.
 */
async function lookupWork(ref: string, range: Scope, signal: AbortSignal): Promise<Row | undefined> {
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
    const row = workRow(data.item, false);
    if ((row.id !== ref && row.slug !== ref) || row.profile !== profile) throw new Error('主机返回的详情与所选记录不符。');
    return row;
  }
}

/**
 * `GET /api/polyforge/watch?wi&profile[&workspace]`: `{ status }` the steps, `{ status: null, note }` why there are none
 * to show here, `{ status: null, error, reason, detail }` why the host could not read them.
 */
async function readExecution(path: string, signal: AbortSignal): Promise<Execution> {
  // The path names the work item and its Cell (cellQuery).
  const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
  const read = jobExecution(await request(path, { signal }), params.get('wi'), params.get('profile'));
  if (!read) throw new Error('主机返回了无效的执行步骤。');
  return read;
}

/** One read of `path`, again on retry and whenever `basis` (e.g. the scope's params) is a new object. */
function useRead<T>(path: string | undefined, load: (path: string, signal: AbortSignal) => Promise<T>, basis?: object) {
  const [version, setVersion] = useState(0);
  const versionRef = useRef(0);
  const [result, setResult] = useState<{ path: string; version: number; startedAt: number; read: Read<T> }>();
  // No answer leaves the read as it was (the connection bar says why) and reads again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const startedAt = performance.now();
    const finish = (read: Read<T>) => {
      if (!controller.signal.aborted) setResult({ path, version, startedAt, read });
    };
    void load(path, controller.signal).then(value => finish({ value }), error => {
      if (connectionLost(error)) { if (!controller.signal.aborted) outage.lost(); }
      else finish({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [load, path, version, basis, outage.again]);
  const current = result && result.path === path && result.version === version ? result : undefined;
  return {
    read: current?.read,
    startedAt: current?.startedAt,
    version,
    isCurrent: () => version === versionRef.current,
    retry: () => setVersion(++versionRef.current),
  };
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

const Note = (props: Omit<ListNoteProps, 'className'>) => <ListNote className="work-note" {...props} />;

/** The row's type tag beside its title: none for the default 普通. */
function TypeTag({ row }: { row: Row }) {
  const type = workType(row);
  return <>{type !== plainType && <span className="work-type">{type}</span>}
    {row.blockerParked && <span className="work-type work-flag" title={`前置工单 ${row.blockerParked.join('、')} 在等人处理`}>前置被搁置</span>}</>;
}

const displayRef = (row: Row) => row.slug?.match(/#\d+$/)?.[0] ?? row.slug ?? row.id;
const titleOf = (row: Row) => row.goal || row.slug || row.id;

/**
 * A work item's body as Markdown, under the sessions' rules (SafeSessionMarkdown). A long one shows its start, about a
 * screen's worth (a phone less, so its steps stay in the first screen), and 展开全文 shows the rest.
 */
function WorkBody({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || open) return;
    const measure = () => setLong(element.scrollHeight > element.clientHeight + 1);
    measure();
    // The clamped box keeps its height while its text grows (a diagram drawn later): watch the text too.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [open, content]);
  return <div className="work-body" data-clamped={(!open && long) || undefined}>
    <div ref={box} className="work-body-text" data-open={open || undefined}><SafeSessionMarkdown text={content} /></div>
    {(long || open) && <button type="button" className="shell-button work-link work-body-toggle" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>{open ? '收起正文' : '展开全文'}</button>}
  </div>;
}

/** The start of a comment a reply answers, as one plain line. */
function excerpt(body: string) {
  const first = body.split('\n').map(text => text.replace(/^[#>*\-+\s|`]+|[*_`|]+/g, '').trim()).find(Boolean) ?? '';
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}

/** A work item's comments in time order, each as Markdown; a reply first quotes the comment it answers. */
function WorkComments({ comments }: { comments: readonly WorkComment[] }) {
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  return <section className="work-card work-comments" aria-label="评论">
    <header><h2>评论</h2><small>{comments.length}</small></header>
    <ol>{comments.map(comment => {
      const target = comment.replyTo !== undefined ? byId.get(comment.replyTo) : undefined;
      return <li key={comment.id} className="work-comment" aria-label={`${comment.author || '未署名'}的评论`}>
        <div className="work-comment-head"><strong>{comment.author || '未署名'}</strong>
          <time dateTime={comment.createdAt}>{dateMinute(comment.createdAt)}</time></div>
        {comment.replyTo !== undefined && <p className="work-comment-reply">{target
          ? <>回复 <strong>{target.author || '未署名'}</strong>（{dateMinute(target.createdAt)}）：{excerpt(target.body)}</>
          : '回复一条较早的评论'}</p>}
        <SafeSessionMarkdown text={comment.body} />
      </li>;
    })}</ol>
  </section>;
}

const noteStates: Record<string, string> = {
  open: '未整理', handled: '已处理', pending: '待确认', follow_up: '尾巴', dropped: '不处理', agreed: '已同意', disagreed: '已不同意', deferred: '已延后',
};

/**
 * A work item's run notes, oldest first and read-only (a pending one is concluded in the 「待确认」 tab): what each step
 * recorded, where and when, the wrap's mark and a person's conclusion; or why they could not be read.
 */
function WorkRunNotes({ notes, error, retry }: { notes?: readonly WorkNote[]; error?: string; retry: () => void }) {
  return <section className="work-card work-run-notes" aria-label="运行记录">
    <header><h2>运行记录</h2>{notes && <small>{notes.length}</small>}</header>
    {error ? <Note kind="error" retry={retry}>{error}</Note> : <ol>{(notes ?? []).map(note => {
      const outcome = [note.markReason && `收尾：${note.markReason}`, note.resolutionReason && `结论：${note.resolutionReason}`,
        note.followupWi && `后续工单 ${note.followupWi}`, note.deferMilestone && `延后到 ${note.deferMilestone}`,
        note.deferWi && `延后到 ${note.deferWi}`].filter(Boolean);
      return <li key={note.id} className="work-run-note" data-note={note.id} aria-label={`${kindLabels[note.kind]}：${note.title}`}>
        <div className="work-run-note-head">
          <span className="work-run-note-kind" data-kind={note.kind}>{kindLabels[note.kind]}</span>
          <strong>{note.title}</strong>
          <span className="work-run-note-state" data-state={note.state}>{noteStates[note.state] ?? note.state}</span>
        </div>
        <p className="work-run-note-meta">{[note.step && `步骤 ${note.step}`, note.round && `第 ${note.round} 轮`, dateMinute(note.notedAt)]
          .filter(Boolean).join(' · ')}</p>
        {note.body && <p className="work-run-note-body">{note.body}</p>}
        {note.evidence && <pre className="work-run-note-evidence" role="region" tabIndex={0} aria-label="证据">{note.evidence}</pre>}
        {outcome.length > 0 && <p className="work-run-note-outcome">{outcome.join(' · ')}</p>}
      </li>;
    })}</ol>}
  </section>;
}

function rowMeta(row: Row, task: boolean) {
  if (task) {
    const elapsed = taskElapsed(row);
    return [row.project, row.profile, elapsed !== undefined ? formatDuration(elapsed) : undefined];
  }
  return [row.project, row.currentStep && stepLabel(row.currentStep), row.updatedAt && relativeTime(row.updatedAt)];
}

function ItemDetail({ section, row, workspace, onList, onOpenRunning, answers, models }: {
  section: Section; row: Row; workspace?: string; onList: () => void; onOpenRunning?: Props['onOpenRunning'];
  answers: ReturnType<typeof useShellJobAnswers>; models?: DispatchModels;
}) {
  const [selectedStep, setSelectedStep] = useState<string>();
  // A phone's detail replaces the page's head: 「← #10 标题」 is its one title row (polyforge#318 W-B2).
  // Off a phone the detail beside the list has 关闭详情, one in the list's place (a narrow page) 返回列表; the stylesheet
  // shows one of them.
  const phone = usePhone();
  const path = `${api}/${section}/${encodeURIComponent(row.id)}?${new URLSearchParams({ profile: row.profile, ...(workspace ? { workspace } : {}) })}`;
  const { read, retry } = useRead(path, readDetail);
  const item = read?.value ?? row;
  const profile = row.profile;
  const task = section === 'tasks';
  const watchable = !task && validWorkItem(item.id);
  // Read the detail before any watch read: it proves the work item is in the selected scope.
  const execution = useRead(watchable && read?.value ? `${api}/watch?${new URLSearchParams(cellQuery(item.id, profile, workspace))}` : undefined,
    readExecution);
  const executed = execution.read?.value;
  const progress = executed?.watch;
  const steps = progress ? workflowSteps(progress) : [];
  const currentStep = steps.find(item => item.name === progress?.currentStep)?.name;
  const confirmedCurrentStep = progress?.steps.find(item => item.name === progress.currentStep)?.name;
  const step = steps.find(item => item.name === selectedStep)?.name ?? currentStep ?? steps[0]?.name;
  const question = progress?.question;
  const questionStep = question?.step ?? progress?.currentStep;
  const hiddenQuestionStep = question && questionStep !== step && steps.some(item => item.name === questionStep) ? questionStep : undefined;
  const showQuestion = question && !hiddenQuestionStep;
  const target = watchable ? { wi: item.id, profile } : undefined;
  const canAnswer = answers && target && question && progress.status === 'running' && progress.reportedSlug === item.slug &&
    confirmedCurrentStep && questionStep === confirmedCurrentStep;
  const status = question && !endedStatus(item.status) ? 'awaiting_owner' : item.status;
  const canOpen = onOpenRunning && watchable && progress && (activeStatus(progress.status) || status === 'awaiting_owner');
  const report = task ? item.content || item.summary || row.summary : undefined;
  // pf keeps an overlay only for a work item that runs again.
  const runsAgain = !endedStatus(item.status);
  const dispatch = useMemo(() => watchable && runsAgain && read?.value ? dispatchClient(item.id, profile, workspace) : undefined,
    [watchable, runsAgain, Boolean(read?.value), item.id, profile, workspace]); // eslint-disable-line react-hooks/exhaustive-deps
  const transcript = useMemo(() => watchable && read?.value ? transcriptSource(item.id, profile, workspace) : undefined,
    [watchable, Boolean(read?.value), item.id, profile, workspace]); // eslint-disable-line react-hooks/exhaustive-deps
  const updatedAt = progress?.updatedAt ?? item.updatedAt ?? row.updatedAt;
  const elapsed = task ? taskElapsed(item) : undefined;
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
        {!task && !item.bundle && item.suggestLane && <><dt>工作流</dt><dd>{item.suggestedLane ? `分析建议 ${item.suggestedLane}，待确认` : '待分析建议'}</dd></>}
        {!task && progress?.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(progress.currentStep)}</dd></>}
        {!task && progress?.context?.stats?.model && <><dt>当前模型</dt><dd>{progress.context.stats.model}</dd></>}
        {task && item.model && <><dt>模型</dt><dd title={item.model}>{candidateLabel(item.model, models?.catalogs)}</dd></>}
        {task && elapsed !== undefined && <><dt>用时</dt><dd>{formatDuration(elapsed)}{runningTask(item.status) && '（运行中）'}</dd></>}
        {!task && updatedAt && <><dt>最近更新</dt><dd>
          <time dateTime={updatedAt} title={dateMinute(updatedAt)}>{relativeTime(updatedAt)}</time>
        </dd></>}
      </dl>
      {report && <p className="work-callout work-prose">{report}</p>}
      {!task && item.status === 'parked' && item.bundle && watchable && read?.value &&
        <LaneConfirm wi={item.id} profile={profile} workspace={workspace} onResumed={() => { retry(); execution.retry(); }} />}
      {!task && item.status === 'needs_owner' && item.version && watchable && read?.value &&
        <ReleaseDecision wi={item.id} profile={profile} workspace={workspace} version={item.version} onDecided={retry} />}
      {!task && item.status === 'needs_owner' && !item.version && (item.bundle || item.suggestLane) && watchable && read?.value &&
        <PrepDecision wi={item.id} profile={profile} workspace={workspace} aiStarted={item.source === 'ai'} onDecided={retry}
          suggested={item.bundle ? undefined : item.suggestedLane ?? ''} asks={item.prepAsks} />}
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
          {watchable && read?.value && <button type="button" className="shell-button work-link" onClick={execution.retry}
            disabled={!execution.read} aria-label="刷新执行步骤">刷新</button>}
          {canOpen && <button type="button" className="shell-button work-link" onClick={() => onOpenRunning(item.id)}>
            <NextIcon />打开运行工单
          </button>}
        </div>
      </header>
      {!watchable ? <Note>暂无执行步骤</Note>
        : read?.error ? <Note>读取工单详情后才能查看执行步骤。</Note>
          : !execution.read ? <Note kind="loading">正在读取执行步骤…</Note>
            : execution.read.error ? <Note kind="error" retry={execution.retry}>{execution.read.error}</Note>
              : executed?.failed ? <Note kind="error" retry={execution.retry} failure={executed.failure}>{executed.failed}</Note>
              : executed?.note ? <Note>{executed.note}</Note>
              : progress && steps.length ? <div className="work-execution-body">
                <StepProgress detail={progress} selected={step} onSelect={setSelectedStep} hiddenQuestionStep={hiddenQuestionStep}
                  dispatch={dispatch} models={models} transcript={transcript} refresh={execution.version} variant="page" shownStatus={status} />
              </div> : <Note>暂无执行步骤</Note>}
    </section>}
    {!task && (item.notes || item.notesError) && <WorkRunNotes notes={item.notes} error={item.notesError} retry={retry} />}
    {!task && item.comments && <WorkComments comments={item.comments} />}
    {!task && <footer className="work-job-answer" id="work-job-reply">
      <JobAnswerHistory answers={answers} target={target} question={question} />
      {showQuestion && question && (canAnswer && execution.startedAt !== undefined
        ? <JobAnswerForm answers={answers} target={target} question={question} readStartedAt={execution.startedAt} enabled
          canSubmit={execution.isCurrent} onResult={result => { if (result.kind === 'changed' || result.kind === 'ack') execution.retry(); }} />
        : <div className="work-callout"><strong>待答问题</strong><div className="work-question-text"><SafeSessionMarkdown text={question.question} /></div>
          <small>无法确认答复目标，请点「执行步骤」旁的「刷新」。</small></div>)}
    </footer>}
  </>;
}

/**
 * 确认并继续 (OD-AM15): a blocked work item pinned to a public workflow version whose steps loosen access keys this host
 * has not confirmed — a claim here ends blocked before anything runs. It names the version and the keys; confirming
 * records them on this host (never in AIHub) and resumes the work item. Nothing shows for any other blocked work item.
 */
function LaneConfirm({ wi, profile, workspace, onResumed }: { wi: string; profile: string; workspace?: string; onResumed: () => void }) {
  const [read, setRead] = useState<{ value?: LaneConfirmation; error?: string }>();
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    readLaneConfirmation({ profile, wi, workspace }, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [wi, profile, workspace]);
  const value = read?.value;
  if (!value?.pin || !value.unconfirmed.length) return null;
  const pin = value.pin;
  async function confirm() {
    setState({ sending: true });
    try {
      const done = await confirmLane({ profile, wi, workspace, hash: pin.hash, keys: value!.unconfirmed });
      toast(done.resumed ? `已确认放宽项，${pin.name}@v${pin.version} 的工单已恢复` : `已确认放宽项；恢复工单未成功：${done.resumeError ?? ''}`,
        done.resumed ? undefined : { tone: 'error' });
      setRead({ value: { ...value!, unconfirmed: [] } });
      onResumed();
    } catch (error) {
      setState(writeRefused(error) ? { error: '主机拒绝确认，什么都没有改。', detail: error.message } : { error: `无法确认是否已记下：${errorText(error)}` });
    }
  }
  return <div className="work-callout work-lane-confirm" role="note">
    <strong>钉住的公共工作流 {pin.name}@v{pin.version} 有本机未确认的放宽项</strong>
    <p>它的步骤权限比默认宽松：{value.unconfirmed.map(key => <code key={key}>{key}</code>)}。在本机确认之前，这台主机认领它就停在搁置，什么都不运行。确认只记在本机，不进 AIHub。</p>
    <Button kind="primary" size="small" disabled={Boolean(state.sending)} onClick={() => void confirm()}>{state.sending ? '正在确认…' : '确认并继续'}</Button>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </div>;
}

/**
 * 待人回答: the preparation put questions to a person (they are in the work item's comments). 按建议放行 accepts every
 * recommendation; 回答并重新分析 records the answers and lets the analysis update its plan. A work item an AI started also
 * needs a maintainer's approval, given with either; the AIHub refuses it from anyone else. A ticket filed without a lane
 * (`suggested`: the lane its analysis named, '' none) is confirmed with a lane, the suggested one unless the person picks
 * another; the lane is bound in the same write.
 */
function PrepDecision({ wi, profile, workspace, aiStarted, onDecided, suggested, asks }: {
  wi: string; profile: string; workspace?: string; aiStarted: boolean; onDecided: () => void; suggested?: string;
  asks?: readonly { trigger: string; text: string }[];
}) {
  const [text, setText] = useState('');
  const [approve, setApprove] = useState(false);
  const [lane, setLane] = useState(suggested ?? '');
  const [names, setNames] = useState<string[]>([]);
  const [releasing, setReleasing] = useState(false);
  const [state, setState] = useState<{ sending?: 'answer'; error?: string; detail?: string }>({});
  const target = { wi, profile, ...(workspace ? { workspace } : {}) };
  const choosing = suggested !== undefined;
  useEffect(() => {
    if (!choosing || !workspace) return;
    const controller = new AbortController();
    // the lanes a person may pick instead: built-in, installed on this AIHub, then the workspace's own
    listWorkflows(workspace, controller.signal).then(list => {
      if (controller.signal.aborted) return;
      const installed = list.hubs.find(hub => hub.profile === profile)?.installs.filter(row => row.status === 'active').map(row => row.name) ?? [];
      setNames([...new Set([...list.builtin.map(row => row.name), ...installed, ...list.local.map(row => row.name)])]);
    }, () => undefined);
    return () => controller.abort();
  }, [choosing, workspace, profile]);
  const blocked = (aiStarted && !approve) || (choosing && !lane);
  async function answer() {
    setState({ sending: 'answer' });
    try {
      await prepRequest(target, 'answer', { text, approve });
      toast('已记下回答，工单回到草稿重新分析');
      setState({});
      setText('');
      onDecided();
    } catch (error) {
      setState(prepFailure(error));
    }
  }
  const options = lane && !names.includes(lane) ? [lane, ...names] : names;
  return <div className="work-callout work-prep-decision" role="group" aria-label="待人回答">
    <strong>这张工单在等人回答</strong>
    <p>准备期的问题列在工单评论里，推荐写在分析的「问人清单」中。按建议放行会把每条推荐记进「已定」；有不同意见就写下回答，分析会据此更新方案。</p>
    {asks && asks.length > 0 && <ol className="work-prep-asks" aria-label="问人清单">
      {asks.map((ask, index) => <li key={index}><span className="work-prep-trigger">{ask.trigger}</span>{ask.text}</li>)}</ol>}
    {choosing && <label className="work-prep-lane">工作流
      <select aria-label="工作流" value={lane} onChange={event => setLane(event.target.value)}>
        {!lane && <option value="">分析没有建议，请选一个</option>}
        {options.map(name => <option key={name} value={name}>{name === suggested ? `${name}（分析建议）` : name}</option>)}
      </select></label>}
    {aiStarted && <label className="work-prep-approve"><input type="checkbox" checked={approve} onChange={event => setApprove(event.target.checked)} />
      同意立项（这张工单由 AI 发起，需要维护者同意）</label>}
    <textarea aria-label="回答" rows={4} value={text} onChange={event => setText(event.target.value)} placeholder="写下你的回答（可选）" />
    <div className="work-prep-actions">
      <ReadyButton target={target} label={choosing ? '绑定工作流并放行' : '按建议放行'} approve={approve} bundle={choosing && lane ? lane : undefined}
        done={choosing ? `已绑定工作流 ${lane} 并放行，工单转为就绪` : '已按建议放行，工单转为就绪'}
        disabled={Boolean(state.sending) || blocked} onBusy={setReleasing} onReady={onDecided} />
      <Button size="small" disabled={Boolean(state.sending) || releasing || !text.trim()} onClick={() => void answer()}>
        {state.sending === 'answer' ? '正在提交…' : '回答并重新分析'}</Button>
    </div>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </div>;
}

/**
 * A version ticket the release gate handed over (needs_owner): its confirmation is a maintainer's release
 * confirmation — the host judges the gate again, then binds the release lane and makes the ticket ready in one write.
 */
function ReleaseDecision({ wi, profile, workspace, version, onDecided }: {
  wi: string; profile: string; workspace?: string; version: string; onDecided: () => void;
}) {
  const target = { wi, profile, ...(workspace ? { workspace } : {}) };
  return <div className="work-callout work-prep-decision" role="group" aria-label="确认发版">
    <strong>版本 {version} 在等维护者确认发版</strong>
    <p>发版门禁的第 1–5 项已经通过，结论写在正文的「发版门禁」一节。确认时主机会再查一遍，通过后绑定发版工作流、转为就绪，随后开始发版。只有项目维护者或管理员能确认。</p>
    <div className="work-prep-actions">
      <ReadyButton target={target} label="确认发版" sendingLabel="正在确认…" done={`已确认发版：版本 ${version} 转为就绪`} onReady={onDecided} />
    </div>
  </div>;
}

/**
 * The design's 建工单: the Cell·项目 of the workspace, title and goal, both required. The title is pf's one-line --goal
 * and the goal text the ticket body (what to deliver and how to accept it). The 工作流 (the lane) starts empty: pf then
 * files a registration ticket the daemon never claims (「登记」); a lane queues it to run (「加入队列」). The lanes offered
 * (GET /api/workflows): the built-in ones, the public workflows the chosen project installed (the host pins the installed
 * version when it files the work item; one whose author deleted it is not offered), then the workspace's local lanes —
 * only a host mapping this workspace runs those, which the field's hint says.
 * ×, Esc and 取消 close it at any time (owner 12-03); a create under way goes on, and a toast says how it ended
 * (`closed` in onCreated; onUnknown when it may have made the work item).
 */
/** The 工作流 choice 「由分析建议」: no lane name starts with '@' (bundleName). */
const suggestOption = '@suggest';

function CreateWorkItem({ workspace, pairs, initial, onClose, onCreated, onUnknown, onFileInSession }: {
  workspace: string; pairs: readonly ScopeOption[]; initial: string;
  onClose: (unknown: boolean) => void; onCreated: (item: Row, closed: boolean) => void; onUnknown: () => void;
  onFileInSession?: Props['onFileInSession'];
}) {
  const closed = useClosed();
  const [pairKey, setPairKey] = useState(initial);
  const pair = pairs.find(row => row.key === pairKey);
  const [goal, setGoal] = useState('');
  const [content, setContent] = useState('');
  const [lane, setLane] = useState('');
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; unknown?: true }>({});
  const [lanes, setLanes] = useState<{ value?: WorkflowList; error?: string }>({});
  const [lanesRead, setLanesRead] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLanes({});
    listWorkflows(workspace, controller.signal).then(value => { if (!controller.signal.aborted) setLanes({ value }); },
      error => { if (!controller.signal.aborted) setLanes({ error: errorText(error) }); });
    return () => controller.abort();
  }, [workspace, lanesRead]);
  const builtinNames = new Set(lanes.value?.builtin.map(row => row.name) ?? []);
  // The lanes installed on the chosen project's AIHub (every project's); a public name equal to a built-in one never runs here (WFC-122).
  const installs = lanes.value?.hubs.find(hub => hub.profile === pair?.profile)?.installs
    .filter(row => row.status === 'active' && !builtinNames.has(row.name)) ?? [];
  // A local lane named like an installed one is shadowed by the install.
  const locals = lanes.value?.local.filter(row => !installs.some(item => item.name === row.name)) ?? [];
  const local = locals.some(row => row.name === lane);
  const suggest = lane === suggestOption;
  const valid = pair?.project !== undefined && goal.trim() !== '' && !/[\r\n]/.test(goal) && [...goal.trim()].length <= 500 && content.trim() !== '';
  const locked = Boolean(state.sending || state.unknown);
  const close = () => onClose(Boolean(state.unknown));
  const [chat, setChat] = useState<{ reading?: true; choices?: Workspace[]; note?: string }>({});

  /** The new session's message box: the project, how the session files the work item, and what the form holds so far. */
  const opening = (project: string, profile: string) => `我要在项目 ${project}（AIHub ${profile}）下建一张工单。请按 polyforge 技能的建票流程，`
    + `先问清楚范围和验收，再用 pf file create 建票；建好后给出票号（${project}#编号）。\n\n想做的事：${[goal.trim(), content.trim()].filter(Boolean).join('\n')}`;
  const openChat = (path: string) => {
    if (!pair?.project || !onFileInSession) return;
    onFileInSession(path, opening(pair.project, pair.profile));
    onClose(false);
  };
  /**
   * The workspaces of this host that map the chosen AIHub·项目, read now (a binding may have changed since the page
   * read them): none says so and opens nothing, one opens at once, several are offered.
   */
  async function fileInSession() {
    if (!pair?.project) return;
    const { profile, project } = pair;
    setChat({ reading: true });
    let found: Workspace[];
    try {
      found = (await readIndex(new AbortController().signal)).workspaces
        .filter(row => row.bindings.some(binding => binding.profile === profile && binding.projects.includes(project)));
    } catch (error) {
      if (!closed.current) setChat({ note: `无法读取这台主机的工作空间：${errorText(error)}` });
      return;
    }
    if (closed.current) return;
    if (!found.length) setChat({ note: `项目 ${project} 还没有绑定到这台主机的工作空间，请先在「设置 › 工作空间」里绑定，再在会话里建。` });
    else if (found.length === 1) openChat(found[0].path);
    else setChat({ choices: found });
  }
  const unknownText = '无法确认工单是否已创建，请核对列表，勿重复创建。';

  async function create() {
    if (!pair?.project) return;
    setState({ sending: true });
    let data: Record<string, unknown>;
    try {
      data = await request(`${api}/work-items`, { body: {
        workspace, profile: pair.profile, project: pair.project, goal: goal.trim(), content, ...(suggest ? { suggest: true } : lane ? { bundle: lane } : {}),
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
    let item: Row;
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
    {onFileInSession && <Button className="work-create-chat" disabled={pair?.project === undefined || locked || Boolean(chat.reading)}
      onClick={() => void fileInSession()}>{chat.reading ? '正在查找工作空间…' : '在会话里建'}</Button>}
    <Button kind="primary" type="submit" disabled={!valid || locked}>{state.sending ? '正在创建…' : suggest ? '建票并分析' : lane ? '加入队列' : '登记'}</Button>
  </>}>
    <Field label="AIHub · 项目"><select value={pairKey} disabled={locked || pairs.length < 2} aria-label="AIHub · 项目"
      onChange={event => { setPairKey(event.target.value); setChat({}); }}>
      {pairs.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></Field>
    <Field label="标题"><input aria-label="标题" required maxLength={500} value={goal} readOnly={locked}
      placeholder="例如 检查发布说明" onChange={event => setGoal(event.target.value.replace(/[\r\n]+/g, ' '))} /></Field>
    <Field label="目标"><textarea ref={continueMarkdownLists} aria-label="目标" required rows={5} value={content} readOnly={locked}
      placeholder="要交付什么？如何验收？" onChange={event => setContent(event.target.value)} /></Field>
    <Field label="工作流" hint={local ? '本地工作流仅本主机可执行：工单被别的主机认领时找不到它，会卡在队列里。' : undefined}>
      <select aria-label="工作流" value={lane} disabled={locked} onChange={event => setLane(event.target.value)}>
        <option value="">不执行，只登记</option>
        <option value={suggestOption}>由分析建议</option>
        {lanes.value && lanes.value.builtin.length > 0 && <optgroup label="内置">
          {lanes.value.builtin.map(row => <option key={row.name} value={row.name}>{row.name}</option>)}</optgroup>}
        {installs.length + locals.length > 0 && <optgroup label="已安装">
          {installs.map(row => <option key={row.name} value={row.name}>{`${row.name} · v${row.version}${row.latest > row.version ? `（有新版本 v${row.latest}）` : ''}`}</option>)}
          {locals.map(row => <option key={row.name} value={row.name}>{`${row.name} · 本地`}</option>)}</optgroup>}
      </select></Field>
    {suggest && <p className="desktop-field-hint">分析会按每个工作流声明的适用范围建议一个，你一键确认后才绑定并加入队列。</p>}
    {!lanes.value && !lanes.error && <p className="desktop-field-hint" role="status">正在读取工作流…</p>}
    {lanes.error && <ErrorDetail detail={lanes.error}>无法读取工作流，现在只能登记。</ErrorDetail>}
    {lanes.error && <Button size="small" className="work-create-lanes-retry" onClick={() => setLanesRead(value => value + 1)}>重新读取工作流</Button>}
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {chat.note && <p className="work-create-chat-note" role="alert">{chat.note}</p>}
    {chat.choices && <div className="work-create-chat-choices" role="group" aria-label="选择在哪个工作空间开会话">
      <p>项目 {pair?.project} 绑定在这台主机的多个工作空间，选一个开会话：</p>
      {chat.choices.map(row => <Button key={row.path} size="small" title={row.path} onClick={() => openChat(row.path)}>{row.name}</Button>)}
    </div>}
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

function WorkSection({ section, onOpenRunning, range, filter, onFilter, type, onType, answers, models, focus, onFocused, actions, onFileInSession }: {
  section: Section; onOpenRunning?: Props['onOpenRunning']; range: Scope; onFileInSession?: Props['onFileInSession'];
  /** The title row's end, where 建工单 goes (the page's 「工单｜任务」 row is its title, UI-COPY R2). */
  actions: HTMLElement | null;
  /** The status labels shown (statusChoices'), all of them by default. */
  filter: readonly string[]; onFilter: (value: readonly string[]) => void;
  /** The work-item type shown ('' every type; workType's labels). */
  type: string; onType: (value: string) => void;
  answers: ReturnType<typeof useShellJobAnswers>; models?: DispatchModels;
  focus?: WorkItemFocus; onFocused: () => void;
}) {
  const phone = usePhone();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  /** A work item a link named that the loaded pages do not list, read on its own. */
  const [linked, setLinked] = useState<Row>();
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
  const rows = paged.rows;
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
  const visible = rows.filter(row => (task || every || filter.includes(statusLabel(rowStatus(row)))) &&
    (task || !type || workType(row) === type) &&
    [row.id, row.slug, row.goal, row.project].some(value => value?.toLocaleLowerCase().includes(search)));
  // The types to pick: the known ones, then any other lane the rows read so far run (a workspace's own lane).
  const typeOptions = [...types, ...[...new Set(rows.map(workType))].filter(value => !types.includes(value)).sort((a, b) => a.localeCompare(b))];
  const selection = visible.find(row => row.id === selected) ?? (linked && linked.id === selected ? linked : undefined);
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
    // Team messages may name a work item by its slug (polyforge#286) instead of its wi_ ID.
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
    {/* A phone's is the title row's 「＋」 (polyforge#318 W-B1), named 建工单 as the desktop's button reads. */}
    {actions && !task && listing && workspace && pairs.length > 0 && createPortal(phone
      ? <Button kind="icon" className="work-create-open" aria-label="建工单" title="建工单" icon={<Icon name="plus" />}
        onClick={() => { setNotice(undefined); setCreating(range.option?.key ?? pairs[0].key); }} />
      : <Button kind="primary" className="work-create-open"
        icon={<Icon name="plus" />} onClick={() => { setNotice(undefined); setCreating(range.option?.key ?? pairs[0].key); }}>建工单</Button>, actions)}
    {/* A phone files by the form only (it keeps the main things). */}
    {creating && workspace && <CreateWorkItem workspace={workspace} pairs={pairs} initial={creating} onFileInSession={phone ? undefined : onFileInSession}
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
              onClick={() => setSelected(row.id)}>
              {task ? <span className="work-row-icon"><Icon name="terminal" /></span>
                : <span className="work-ref" title={row.slug}>{displayRef(row)}</span>}
              <span className="work-row-text"><strong className="work-row-title" title={titleOf(row)}>{!task && <TypeTag row={row} />}{titleOf(row)}</strong>
                <small>{rowMeta(row, task).filter(Boolean).join(' · ')}</small></span>
              <WorkStatus value={rowStatus(row)} />
            </button>
          </li>)}</ul> : read?.error ? <Note kind="error" retry={retry}>{read.error}</Note> : !listing ? <Note kind="loading">正在读取{label}…</Note>
            : <Note>{query || range.option || (!task && (!every || type)) ? `没有匹配的${label}`
              // The page's description, its title row now only 「工单｜任务」, lives in an empty list's note (UI-COPY A9).
              : <>暂无{label}<small className="work-note-hint">{task ? '这里显示一次性任务的状态与报告。' : '这里显示工单的进度、交付与待答问题。'}</small></>}</Note>}
          {/* Rows filtered out by the search still page on: the end stays in view and reads on until a match or the end. */}
          {listing && (rows.length > 0 || paged.end !== 'done') &&
            <ListEnd state={paged.end} error={paged.error} onLoad={paged.more} noun={label} count={rows.length} read={read} />}
        </section>
      </div>
      <section className="work-detail" ref={detailRef} aria-label={`${label}详情`}>
        {selection ? <WorkRefs.Provider value={refs}><ItemDetail key={selection.id} row={selection} section={section} workspace={workspace}
          onOpenRunning={onOpenRunning} answers={answers} models={models}
          onList={() => { returnFocus.current = selection.id; setSelected(undefined); }} /></WorkRefs.Provider>
          : <div className="work-card work-detail-empty"><Note>{task ? '从左侧选择一项任务。' : '从左侧选择一张工单。'}</Note></div>}
      </section>
    </div>}
  </>;
}

export function WorkItemsView({ onOpenRunning, blocked, connectionAction, onAddWorkspace, focusRequest, onFocusDone, scope,
  workspaceRevision, onFileInSession }: Props) {
  const [section, setSection] = useState<Section>('work-items');
  const range = useScope(scope, 'filter', !blocked, workspaceRevision);
  const { status } = range;
  const [filter, setFilter] = useState<readonly string[]>(statusLabels);
  const [type, setType] = useState('');
  const [element, setElement] = useState<HTMLElement | null>(null);
  const answers = useShellJobAnswers(element);
  // This page reads its own workstation, so the dispatch settings offer that workstation's connected models.
  const models = useDispatchModels(blocked ? undefined : 'page');
  const page = useRef<HTMLElement | null>(null);
  const attach = useCallback((node: HTMLElement | null) => { page.current = node; setElement(node); }, []);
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
          filter={filter} onFilter={setFilter} type={type} onType={setType} answers={answers} models={models}
          focus={focusRequest} onFocused={() => onFocusDone?.()} actions={actions} onFileInSession={onFileInSession} />}
    </div>
  </main>;
}
