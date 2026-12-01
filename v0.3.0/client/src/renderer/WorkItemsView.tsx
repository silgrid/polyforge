import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, WriteRefused } from '../shared/contract.ts';
import type { JobDetail, ListFailure } from '../shared/contract.ts';
import { jobDetail, jobDispatchResult, jobDispatchView, jobTranscript, listFailure, validProfile, validWorkItem, workflowSteps } from '../shared/jobs-wire.ts';
import { record } from '../shared/wire.ts';
import { JobAnswerForm, JobAnswerHistory, useShellJobAnswers } from './JobAnswer.tsx';
import { ListEnd, usePagedRead } from './PagedList.tsx';
import { FailureReason } from './ReadFailure.tsx';
import { ScopePicker, ScopeState, useScope } from './ScopePicker.tsx';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast } from './ui/index.ts';
import type { DataScope, Scope, ScopeOption } from './ScopePicker.tsx';
import type { TranscriptSource } from './StepTranscript.tsx';
import { candidateLabel, dateTime, durationLabel, relativeTime, stepLabel, StepProgress, useDispatchModels } from './WorkStepPreview.tsx';
import type { DispatchClient, DispatchModels } from './WorkStepPreview.tsx';
import './work-items-view.css';

type ConnectionAction = { label: string; run: () => void };
type Props = {
  onBack: () => void; onOpenRunning?: (wi: string) => void; blocked?: string; connectionAction?: ConnectionAction;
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
};
type Section = 'work-items' | 'tasks';
export type WorkItemFocus = { wi: string } | { task: string; profile: string };
type Row = {
  id: string; project: string; goal: string; status: string; profile: string; slug?: string; bundle_name?: string; summary?: string;
  content?: string; updatedAt?: string; currentStep?: string; model?: string; startedAt?: string; endedAt?: string; wallMs?: number;
  /** A work item whose job on this host waits for the owner's answer. */
  awaiting?: true;
};
/**
 * One page of a list. `unavailable` names the pairs (or Cells) that could not be read, `failure` the host's reason; the
 * rows of the others are listed. `next`: the cursor of the page after it (work items only; none at the end).
 */
type Listing = { rows: Row[]; next?: string; unavailable?: string; failure?: ListFailure };
type Watch = JobDetail & { profile?: string; reportedSlug?: string };
type Read<T> = { value: T; error?: never } | { error: string; value?: never };
/** A page alert the owner acts on; receipts are toasts. */
type Notice = { text: string; refresh?: true };
const api = '/api/polyforge';

const statusGroups = [
  { label: '运行中', values: ['running', 'in_progress'] },
  { label: '等待答复', values: ['needs_input', 'awaiting_owner'] },
  { label: '排队中', values: ['queued'] },
  { label: '已完成', values: ['done', 'completed', 'wrapped'] },
] as const;
const statuses = new Map<string, string>([
  ...statusGroups.flatMap(({ label, values }) => values.map(value => [value, label] as const)),
  ['pending', '待处理'], ['blocked', '已阻塞'], ['paused', '已暂停'], ['failed', '失败'],
  ['failed_gate', '门禁失败'], ['skipped', '已跳过'], ['canceled', '已取消'], ['cancelled', '已取消'],
]);
const statusLabel = (value: string) => statuses.get(value) ?? value;
const activeStatus = (value: string) => statusGroups.slice(0, 2).some(group => group.values.some(status => status === value));
/**
 * The status segments, each its own paged list on the host, the latest by creation first: 进行中 ('', the default) the
 * unfinished work items, 运行中 / 排队中 / 已完成 one AIHub status, 等待答复 the jobs on this host waiting for the owner's
 * answer (no AIHub status says so), 全部 every status.
 */
const allStatuses = '全部';
const segments = ['', ...statusGroups.map(group => group.label), allStatuses];
const hostViews: Readonly<Record<string, string>> = { 运行中: 'running', 等待答复: 'awaiting', 排队中: 'queued', 已完成: 'wrapped', [allStatuses]: 'all' };
const hostView = (filter: string) => Object.hasOwn(hostViews, filter) ? hostViews[filter] : undefined;
const finishedStatus = (status: string) => ['wrapped', 'completed', 'done', 'canceled', 'cancelled', 'failed'].includes(status);
/** The status a list row shows: 等待答复 for a job waiting for the owner's answer, else the AIHub's. */
const rowStatus = (row: Row) => row.awaiting && !finishedStatus(row.status) ? 'awaiting_owner' : row.status;

const isoTime = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));

/**
 * One request to the workstation's work-item API: a GET, or a POST of `body`. A refusal's own text (pf's wording included)
 * is what the owner acts on. A write the workstation marks `outcome: 'refused'` wrote nothing and throws WriteRefused;
 * any other failed write may have taken effect.
 */
async function request(path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) {
  const write = body !== undefined;
  let response: Response;
  try {
    response = await fetch(path, {
      method: write ? 'POST' : 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      ...(write ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(write ? '主机请求未收到响应，请刷新核对结果。' : '无法连接主机，请稍后重试。', { cause: error });
  }
  const data = record(await response.json().catch(() => null));
  if (response.ok) return data;
  const message = response.status === 401 ? '主机登录已失效，请重新登录。'
    : typeof data.error === 'string' && data.error.trim() ? data.error.slice(0, 2000) : `主机请求失败（HTTP ${response.status}）。`;
  throw write && data.outcome === 'refused' ? new WriteRefused(message) : new Error(message);
}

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

const optionalText = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

function parseRow(value: unknown, task: boolean): Row {
  const { id, project, goal, status, profile, slug, bundle_name, summary, content, updatedAt, currentStep, model, startedAt, endedAt, wallMs,
    awaiting } = record(value);
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || typeof project !== 'string' || !project.trim() ||
      !validProfile(profile) || typeof goal !== 'string' || typeof status !== 'string' || !status.trim() ||
      (!task && (typeof slug !== 'string' || !slug.trim()))) throw new Error('主机返回了无效的记录。');
  return {
    id, project, goal, status, profile,
    slug: !task && typeof slug === 'string' ? slug : undefined,
    bundle_name: !task && typeof bundle_name === 'string' ? bundle_name : undefined,
    summary: task && typeof summary === 'string' ? summary : undefined,
    content: typeof content === 'string' ? content : undefined,
    updatedAt: isoTime(updatedAt) ? updatedAt : undefined,
    currentStep: !task ? optionalText(currentStep) : undefined,
    model: task ? optionalText(model) : undefined,
    startedAt: task && isoTime(startedAt) ? startedAt : undefined,
    endedAt: task && isoTime(endedAt) ? endedAt : undefined,
    wallMs: task && typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs > 0 ? wallMs : undefined,
    ...(!task && awaiting === true ? { awaiting: true as const } : {}),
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
  const task = sectionOf(path) === 'tasks';
  const { unavailable, nextCursor } = data;
  const values = task ? data.tasks : data.items;
  if (!Array.isArray(values) || (unavailable !== undefined && typeof unavailable !== 'string') ||
      (nextCursor !== undefined && (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor))) {
    throw new Error('主机返回了无效的列表。');
  }
  const rows = values.map(value => parseRow(value, task));
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('主机返回了重复的记录标识。');
  const failure = unavailable !== undefined ? listFailure(data) : undefined;
  if (cursor && unavailable !== undefined && !rows.length) throw new Error(failure?.reason ?? (unavailable || '无法读取更多工单。'));
  return { rows, ...(typeof nextCursor === 'string' ? { next: nextCursor } : {}), ...(unavailable !== undefined ? { unavailable } : {}),
    ...(failure ? { failure } : {}) };
}
const rowKey = (row: Row) => JSON.stringify([row.profile, row.id]);

async function readDetail(path: string, signal: AbortSignal): Promise<Row> {
  const data = await request(path, { signal });
  const task = sectionOf(path).startsWith('tasks/');
  if (data.error !== undefined) throw new Error(`无法读取${task ? '任务' : '工单'}详情。`);
  const row = parseRow(task ? data.task : data.item, task);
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
    const response = await fetch(path, { method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal })
      .catch(error => { throw signal.aborted ? error : new Error('无法连接主机，请稍后重试。', { cause: error }); });
    // Not in this Cell, or in a project of it outside the scope: try the next one.
    if (response.status === 404 || response.status === 403) continue;
    const data = record(await response.json().catch(() => null));
    if (!response.ok) {
      throw new Error(response.status === 401 ? '主机登录已失效，请重新登录。'
        : typeof data.error === 'string' && data.error.trim() ? data.error.slice(0, 2000) : `主机请求失败（HTTP ${response.status}）。`);
    }
    const row = parseRow(data.item, false);
    if ((row.id !== ref && row.slug !== ref) || row.profile !== profile) throw new Error('主机返回的详情与所选记录不符。');
    return row;
  }
}

async function readExecution(path: string, signal: AbortSignal): Promise<Watch | null> {
  const data = await request(path, { signal });
  if (data.error !== undefined || data.unavailable !== undefined) {
    throw new Error('无法读取执行步骤。');
  }
  if (data.status === null) return null;
  const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
  const status = record(data.status);
  const wi = params.get('wi');
  const profile = params.get('profile') ?? status.profile ?? '';
  // The queue already provides the identity shown on this page. The watch only needs to prove the wi and execution state.
  const detail = wi && typeof profile === 'string' && jobDetail({ status: { ...status, slug: status.slug ?? wi } }, wi, profile);
  if (!detail) throw new Error('主机返回了无效的执行步骤。');
  return { ...detail, profile: validProfile(profile) ? profile : undefined,
    reportedSlug: typeof status.slug === 'string' ? status.slug : undefined };
}

/** One read of `path`, again on retry and whenever `basis` (e.g. the scope's params) is a new object. */
function useRead<T>(path: string | undefined, load: (path: string, signal: AbortSignal) => Promise<T>, basis?: object) {
  const [version, setVersion] = useState(0);
  const versionRef = useRef(0);
  const [result, setResult] = useState<{ path: string; version: number; startedAt: number; read: Read<T> }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const startedAt = performance.now();
    const finish = (read: Read<T>) => {
      if (!controller.signal.aborted) setResult({ path, version, startedAt, read });
    };
    void load(path, controller.signal).then(value => finish({ value }), error => finish({ error: errorText(error) }));
    return () => controller.abort();
  }, [load, path, version, basis]);
  const current = result && result.path === path && result.version === version ? result : undefined;
  return {
    read: current?.read,
    startedAt: current?.startedAt,
    version,
    isCurrent: () => version === versionRef.current,
    retry: () => setVersion(++versionRef.current),
  };
}

function Icon({ name }: { name: 'back' | 'arrow' | 'search' | 'terminal' | 'plus' }) {
  const paths = {
    plus: 'M8 3v10M3 8h10',
    back: 'M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5',
    arrow: 'M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5',
    search: 'M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z',
    terminal: 'M1.6 2.7h12.8v10.6H1.6zM4.3 5.7 6.6 8l-2.3 2.3M8.3 10.3h3.3',
  };
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function Status({ value, label = statusLabel(value) }: { value: string; label?: string }) {
  return <span className="work-status" data-status={value}>{label}</span>;
}

function Note({ children, retry, loading }: { children: ReactNode; retry?: () => void; loading?: boolean }) {
  return <div className="work-note">
    <p role={retry ? 'alert' : loading ? 'status' : undefined}>{children}</p>
    {retry && <Button onClick={retry}>重试</Button>}
  </div>;
}

const displayRef = (row: Row) => row.slug?.match(/#\d+$/)?.[0] ?? row.slug ?? row.id;
const titleOf = (row: Row) => row.goal || row.slug || row.id;

function WorkBody({ content }: { content: string }) {
  if (content.trim().length <= 120 && !content.trim().includes('\n')) return <p className="work-prose">{content}</p>;
  return <details className="work-body">
    <summary>工单正文</summary>
    <p className="work-prose">{content}</p>
  </details>;
}

function taskElapsed(row: Row, now = Date.now()) {
  if (row.wallMs) return row.wallMs;
  if (!row.startedAt) return;
  const end = row.endedAt ? Date.parse(row.endedAt) : activeTask(row.status) ? now : undefined;
  return end === undefined ? undefined : end - Date.parse(row.startedAt);
}
const activeTask = (status: string) => statusGroups[0].values.some(value => value === status);

function rowMeta(row: Row, task: boolean) {
  if (task) {
    const elapsed = taskElapsed(row);
    return [row.project, row.profile, elapsed !== undefined ? durationLabel(elapsed) : undefined];
  }
  return [row.project, row.currentStep && stepLabel(row.currentStep), row.updatedAt && relativeTime(row.updatedAt)];
}

function ItemDetail({ section, row, workspace, onList, onOpenRunning, answers, models }: {
  section: Section; row: Row; workspace?: string; onList: () => void; onOpenRunning?: Props['onOpenRunning'];
  answers: ReturnType<typeof useShellJobAnswers>; models?: DispatchModels;
}) {
  const [selectedStep, setSelectedStep] = useState<string>();
  const path = `${api}/${section}/${encodeURIComponent(row.id)}?${new URLSearchParams({ profile: row.profile, ...(workspace ? { workspace } : {}) })}`;
  const { read, retry } = useRead(path, readDetail);
  const item = read?.value ?? row;
  const profile = row.profile;
  const task = section === 'tasks';
  const watchable = !task && validWorkItem(item.id);
  // Read the detail before any watch read: it proves the work item is in the selected scope.
  const execution = useRead(watchable && read?.value ? `${api}/watch?${new URLSearchParams(cellQuery(item.id, profile, workspace))}` : undefined,
    readExecution);
  const progress = execution.read?.value;
  const steps = progress ? workflowSteps(progress) : [];
  const currentStep = steps.find(item => item.name === progress?.currentStep)?.name;
  const confirmedCurrentStep = progress?.steps.find(item => item.name === progress.currentStep)?.name;
  const step = steps.find(item => item.name === selectedStep)?.name ?? currentStep ?? steps[0]?.name;
  const question = progress?.question;
  const questionStep = question?.step ?? progress?.currentStep;
  const hiddenQuestionStep = question && questionStep !== step && steps.some(item => item.name === questionStep) ? questionStep : undefined;
  const showQuestion = question && !hiddenQuestionStep;
  const answerProfile = profile ?? progress?.profile;
  const target = watchable && answerProfile ? { wi: item.id, profile: answerProfile } : undefined;
  const canAnswer = answers && target && question && progress.status === 'running' && progress.reportedSlug === item.slug &&
    confirmedCurrentStep && questionStep === confirmedCurrentStep;
  const status = question && !['wrapped', 'completed', 'done', 'canceled', 'failed'].includes(item.status)
    ? 'awaiting_owner' : item.status;
  const canOpen = onOpenRunning && watchable && progress && (activeStatus(progress.status) || status === 'awaiting_owner');
  const report = task ? item.content || item.summary || row.summary : undefined;
  // pf keeps an overlay only for a work item that runs again.
  const runsAgain = !['wrapped', 'completed', 'done', 'canceled', 'cancelled', 'failed'].includes(item.status);
  const dispatch = useMemo(() => watchable && runsAgain && read?.value ? dispatchClient(item.id, profile, workspace) : undefined,
    [watchable, runsAgain, Boolean(read?.value), item.id, profile, workspace]); // eslint-disable-line react-hooks/exhaustive-deps
  const transcript = useMemo(() => watchable && read?.value ? transcriptSource(item.id, profile, workspace) : undefined,
    [watchable, Boolean(read?.value), item.id, profile, workspace]); // eslint-disable-line react-hooks/exhaustive-deps
  const updatedAt = progress?.updatedAt ?? item.updatedAt ?? row.updatedAt;
  const elapsed = task ? taskElapsed(item) : undefined;
  return <>
    <div className="work-card work-detail-summary">
      <button type="button" className="shell-button work-link work-detail-back" onClick={onList}><Icon name="back" />返回列表</button>
      <div className="work-detail-title"><h2 tabIndex={-1}>{task || !item.goal ? titleOf(item) : `${displayRef(item)} ${item.goal}`}</h2>
        <Status value={status} /></div>
      {!task && item.content?.trim() && <WorkBody content={item.content} />}
      <dl className="work-fields">
        <dt>项目</dt><dd>{item.project || '未指定'}</dd>
        {profile && <><dt>AIHub</dt><dd>{profile}</dd></>}
        {!task && item.bundle_name && <><dt>执行方案</dt><dd>{item.bundle_name}</dd></>}
        {!task && progress?.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(progress.currentStep)}</dd></>}
        {!task && progress?.context?.model && <><dt>当前模型</dt><dd>{progress.context.model}</dd></>}
        {task && item.model && <><dt>模型</dt><dd>{candidateLabel(item.model)}</dd></>}
        {task && elapsed !== undefined && <><dt>用时</dt><dd>{durationLabel(elapsed)}{activeTask(item.status) && '（运行中）'}</dd></>}
        {!task && updatedAt && <><dt>最近更新</dt><dd>
          <time dateTime={updatedAt} title={dateTime.format(new Date(updatedAt))}>{relativeTime(updatedAt)}</time>
        </dd></>}
      </dl>
      {report && <p className="work-callout work-prose">{report}</p>}
      {!read ? <Note loading>正在读取{task ? '任务' : '工单'}详情…</Note> : read.error
        ? <Note retry={retry}>{read.error}</Note> : task && !report ? <p className="work-callout">
          {activeTask(status) ? '任务仍在运行，完成后可查看报告。' : '暂无任务报告。'}
        </p> : null}
    </div>
    {!task && <section className="work-card work-execution" aria-label="执行步骤">
      <header><h2>执行步骤</h2>
        <div className="work-execution-actions">
          {watchable && read?.value && <button type="button" className="shell-button work-link" onClick={execution.retry}
            disabled={!execution.read}>刷新执行步骤</button>}
          {canOpen && <button type="button" className="shell-button work-link" onClick={() => onOpenRunning(item.id)}>
            <Icon name="arrow" />打开运行工单
          </button>}
        </div>
      </header>
      {!watchable ? <Note>暂无执行步骤</Note>
        : read?.error ? <Note>读取工单详情后才能查看执行步骤。</Note>
          : !execution.read ? <Note loading>正在读取执行步骤…</Note>
            : execution.read.error ? <Note retry={execution.retry}>{execution.read.error}</Note>
              : progress && steps.length ? <div className="work-execution-body">
                <StepProgress detail={progress} selected={step} onSelect={setSelectedStep} hiddenQuestionStep={hiddenQuestionStep}
                  dispatch={dispatch} models={models} transcript={transcript} refresh={execution.version} variant="page" />
              </div> : <Note>暂无执行步骤</Note>}
    </section>}
    {!task && <footer className="work-job-answer" id="work-job-reply">
      <JobAnswerHistory answers={answers} target={target} question={question} />
      {showQuestion && question && (canAnswer && execution.startedAt !== undefined
        ? <JobAnswerForm answers={answers} target={target} question={question} readStartedAt={execution.startedAt} enabled
          canSubmit={execution.isCurrent} onResult={result => { if (result.kind === 'changed' || result.kind === 'ack') execution.retry(); }} />
        : <div className="work-callout"><strong>待答问题</strong><p>{question.question}</p>
          <small>无法确认答复目标，请刷新执行步骤。</small></div>)}
    </footer>}
  </>;
}

/**
 * The design's 建工单: the Cell·项目 of the workspace, title and goal, both required. The title is pf's one-line --goal
 * and the goal text the ticket body (what to deliver and how to accept it). The lane stays: without one, pf files a
 * registration ticket the daemon never claims, so 「加入队列」 would queue nothing.
 */
function CreateWorkItem({ workspace, pairs, initial, lanes, onClose, onCreated }: {
  workspace: string; pairs: readonly ScopeOption[]; initial: string; lanes: string[];
  onClose: (unknown: boolean) => void; onCreated: (item: Row) => void;
}) {
  const id = useId();
  const [pairKey, setPairKey] = useState(initial);
  const pair = pairs.find(row => row.key === pairKey);
  const [goal, setGoal] = useState('');
  const [content, setContent] = useState('');
  const [bundle, setBundle] = useState(lanes[0] ?? '');
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; unknown?: true }>({});
  const lane = bundle.trim();
  const valid = pair?.project !== undefined && goal.trim() !== '' && !/[\r\n]/.test(goal) && [...goal.trim()].length <= 500 && content.trim() !== '' &&
    (!lane || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(lane));
  const locked = Boolean(state.sending || state.unknown);
  const close = () => { if (!state.sending) onClose(Boolean(state.unknown)); };

  async function create() {
    if (!pair?.project) return;
    setState({ sending: true });
    let data: Record<string, unknown>;
    try {
      data = await request(`${api}/work-items`, { body: {
        workspace, profile: pair.profile, project: pair.project, goal: goal.trim(), content, ...(lane ? { bundle: lane } : {}),
      } });
    } catch (error) {
      setState(error instanceof WriteRefused ? { error: '主机拒绝创建工单。', detail: error.message } : { error: errorText(error), unknown: true });
      return;
    }
    let item: Row;
    try { item = parseRow(data.item, false); }
    catch {
      // pf answered with a record this page cannot read: the work item may exist all the same.
      setState({ error: '无法确认工单是否已创建，请刷新核对，勿重复提交。', unknown: true });
      return;
    }
    onCreated(item);
  }

  return <Dialog title="建工单" onClose={close} onSubmit={() => { if (valid && !locked) void create(); }} footer={<>
    <Button disabled={Boolean(state.sending)} onClick={close}>{state.unknown ? '关闭并刷新列表' : '取消'}</Button>
    <Button kind="primary" type="submit" disabled={!valid || locked}>{state.sending ? '正在创建…' : '加入队列'}</Button>
  </>}>
    <Field label="AIHub · 项目"><select value={pairKey} disabled={locked || pairs.length < 2} aria-label="AIHub · 项目"
      onChange={event => setPairKey(event.target.value)}>
      {pairs.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></Field>
    <Field label="标题"><input aria-label="标题" required maxLength={500} value={goal} readOnly={locked}
      placeholder="例如 检查发布说明" onChange={event => setGoal(event.target.value.replace(/[\r\n]+/g, ' '))} /></Field>
    <Field label="目标"><textarea aria-label="目标" required rows={5} value={content} readOnly={locked}
      placeholder="要交付什么？如何验收？" onChange={event => setContent(event.target.value)} /></Field>
    <Field label="执行方案"><input aria-label="执行方案" list={`${id}-lanes`} value={bundle} readOnly={locked}
      placeholder="留空则只登记，不执行" spellCheck={false} onChange={event => setBundle(event.target.value)} /></Field>
    <datalist id={`${id}-lanes`}>{lanes.map(name => <option key={name} value={name} />)}</datalist>
    {state.error && <ErrorDetail className="desktop-form-error" detail={state.detail}>{state.error}</ErrorDetail>}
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

function WorkSection({ section, onOpenRunning, range, filter, onFilter, answers, models, focus, onFocused }: {
  section: Section; onOpenRunning?: Props['onOpenRunning']; range: Scope;
  filter: string; onFilter: (value: string) => void; answers: ReturnType<typeof useShellJobAnswers>; models?: DispatchModels;
  focus?: WorkItemFocus; onFocused: () => void;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  /** A work item a link named that the loaded pages do not list, read on its own. */
  const [linked, setLinked] = useState<Row>();
  const [creating, setCreating] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const task = section === 'tasks';
  const label = task ? '任务' : '工单';
  const prompt = task ? '搜索任务或项目' : '搜索工单、项目或编号';
  const params = new URLSearchParams(range.params);
  const view = task ? undefined : hostView(filter);
  if (view) params.set('status', view);
  const path = `${api}/${section}${params.size ? `?${params}` : ''}`;
  const paged = usePagedRead(path, readListing, rowKey, range.params);
  const read = paged.first;
  const listing = read?.value;
  const rows = paged.rows;
  const partials = paged.partials;
  const retry = paged.retry;
  const search = query.trim().toLocaleLowerCase();
  const visible = rows.filter(row => (task || !filter || filter === allStatuses || statusLabel(rowStatus(row)) === filter) &&
    [row.id, row.slug, row.goal, row.project].some(value => value?.toLocaleLowerCase().includes(search)));
  const selection = visible.find(row => row.id === selected) ?? (linked && linked.id === selected ? linked : undefined);
  const detailRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listPane = useRef<HTMLElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const workspace = range.workspace?.path;
  const pairs = range.options.filter(option => option.project !== undefined);
  const lanes = [...new Set(rows.flatMap(row => row.bundle_name ? [row.bundle_name] : []))].sort((a, b) => a.localeCompare(b));
  // The list and the detail scroll on their own: another list starts at its top, another selection at the detail's top.
  useLayoutEffect(() => { if (listPane.current) listPane.current.scrollTop = 0; }, [path]);
  useLayoutEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
    if (selection) detailRef.current?.querySelector('h2')?.focus();
    else if (returnFocus.current) {
      const row = Array.from(listRef.current?.querySelectorAll('button') ?? []).find(button => button.dataset.id === returnFocus.current);
      row?.focus();
      returnFocus.current = undefined;
    }
  }, [selection?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!focus || task !== 'task' in focus || !listing) return;
    // Team messages may name a work item by its slug (polyforge#286) instead of its wi_ ID.
    const found = 'task' in focus ? rows.find(row => row.id === focus.task && row.profile === focus.profile)
      : rows.find(row => row.id === focus.wi || row.slug === focus.wi);
    if (found) {
      setNotice(undefined);
      setQuery('');
      onFilter('');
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
  }, [focus, listing]); // eslint-disable-line react-hooks/exhaustive-deps

  return <>
    <header className="work-page-head">
      <div>
        <h1>{task ? '任务' : '工单队列'}</h1>
        <p>{task ? '一次性任务的状态与报告。' : '工单的进度、交付与待答问题。'}</p>
      </div>
      {!task && listing && workspace && pairs.length > 0 && <Button kind="primary" className="work-create-open" icon={<Icon name="plus" />}
        onClick={() => { setNotice(undefined); setCreating(range.option?.key ?? pairs[0].key); }}>建工单</Button>}
    </header>
    {creating && workspace && <CreateWorkItem workspace={workspace} pairs={pairs} initial={creating} lanes={lanes} onClose={unknown => {
      setCreating(undefined);
      if (!unknown) return;
      // The work item may exist: read the list again, and keep a way to read it once more.
      setNotice({ text: '无法确认工单是否已创建，请核对列表，勿重复创建。', refresh: true });
      retry();
    }} onCreated={item => {
      setCreating(undefined);
      setNotice(undefined);
      toast(`已创建 ${displayRef(item)}`);
      setQuery('');
      onFilter('');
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
    </> : <div className={`work-columns${selection ? ' has-selection' : ''}`}>
      <div className="work-list-pane">
        {/* The filter row heads the list column only, so the detail column starts level with it (design work.js:141):
            the scope dropdown, search in the remaining width, then the status segments on a row of their own. */}
        <div className="work-toolbar">
          <ScopePicker scope={range} />
          <label className="work-search"><Icon name="search" />
            <input type="search" aria-label={prompt} placeholder={prompt} value={query}
              onChange={event => { setQuery(event.target.value); setSelected(undefined); }} />
          </label>
          {!task && <div className="work-segments work-status-filters" role="group" aria-label="工单状态">
            {segments.map(name => <button type="button" key={name} aria-pressed={filter === name}
              onClick={() => { onFilter(name); setSelected(undefined); }}>{name || '进行中'}</button>)}
          </div>}
        </div>
        <section className="work-card work-list" ref={listPane} aria-label={`${label}列表`}>
          {visible.length > 0 ? <ul ref={listRef}>{visible.map(row => <li key={rowKey(row)}>
            <button className="work-row" type="button" data-id={row.id} aria-pressed={selection?.id === row.id}
              onClick={() => setSelected(row.id)}>
              {task ? <span className="work-row-icon"><Icon name="terminal" /></span>
                : <span className="work-ref" title={row.slug}>{displayRef(row)}</span>}
              <span className="work-row-text"><strong>{titleOf(row)}</strong>
                <small>{rowMeta(row, task).filter(Boolean).join(' · ')}</small></span>
              <Status value={rowStatus(row)} />
            </button>
          </li>)}</ul> : read?.error ? <Note retry={retry}>{read.error}</Note> : !listing ? <Note loading>正在读取{label}…</Note>
            : <Note>{query || range.option || (!task && filter && filter !== allStatuses) ? `没有匹配的${label}` : `暂无${label}`}</Note>}
          {/* Rows filtered out by the search still page on: the end stays in view and reads on until a match or the end. */}
          {listing && (rows.length > 0 || paged.end !== 'done') &&
            <ListEnd state={paged.end} error={paged.error} onLoad={paged.more} noun={label} count={rows.length} />}
        </section>
      </div>
      <section className="work-detail" ref={detailRef} aria-label={`${label}详情`}>
        {selection ? <ItemDetail key={selection.id} row={selection} section={section} workspace={workspace} onOpenRunning={onOpenRunning} answers={answers}
          models={models} onList={() => { returnFocus.current = selection.id; setSelected(undefined); }} />
          : <div className="work-card work-detail-empty"><Note>{task ? '从左侧选择一项任务。' : '从左侧选择一张工单。'}</Note></div>}
      </section>
    </div>}
  </>;
}

export function WorkItemsView({ onBack, onOpenRunning, blocked, connectionAction, onAddWorkspace, focusRequest, onFocusDone, scope,
  workspaceRevision }: Props) {
  const [section, setSection] = useState<Section>('work-items');
  const range = useScope(scope, 'filter', !blocked, workspaceRevision);
  const { status } = range;
  const [filter, setFilter] = useState('');
  const [element, setElement] = useState<HTMLElement | null>(null);
  const answers = useShellJobAnswers(element);
  // This page reads its own workstation, so the dispatch settings offer that workstation's connected models.
  const models = useDispatchModels(blocked ? undefined : 'page');
  const back = useRef<HTMLButtonElement>(null);
  const label = useId();
  useLayoutEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  // The work item list resolves the request; the owner calls it done so it never runs again.
  useEffect(() => { if (focusRequest) setSection('task' in focusRequest ? 'tasks' : 'work-items'); }, [focusRequest]);
  return <main ref={setElement} className="work-workspace" aria-labelledby={label}>
    <div className="work-content">
      <span className="shell-visually-hidden" id={label}>工作</span>
      <div className="work-navigation">
        <button type="button" ref={back} className="shell-button work-link work-back" onClick={onBack}><Icon name="back" />返回会话</button>
        <nav className="work-segments work-section-tabs" aria-label="工作分类">
          <button type="button" aria-pressed={section === 'work-items'} onClick={() => setSection('work-items')}>工单</button>
          <button type="button" aria-pressed={section === 'tasks'} onClick={() => setSection('tasks')}>任务</button>
        </nav>
        {/* Without a list (no Cell·项目 yet, a read error) the picker stays here, so another workspace can still be picked. */}
        {!blocked && status.kind !== 'ready' && <ScopePicker scope={range} />}
      </div>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState> : status.kind !== 'ready' ? <ScopeState scope={range} configure={connectionAction} addWorkspace={onAddWorkspace} />
        : <WorkSection key={section} section={section} onOpenRunning={onOpenRunning} range={range}
          filter={filter} onFilter={setFilter} answers={answers} models={models}
          focus={focusRequest} onFocused={() => onFocusDone?.()} />}
    </div>
  </main>;
}
