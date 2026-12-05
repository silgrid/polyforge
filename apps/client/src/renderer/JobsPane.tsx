import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../shared/contract.ts';
import type { JobDetail, JobRow, ListFailure, TaskRow, Transport } from '../shared/contract.ts';
import { workflowSteps } from '../shared/jobs-wire.ts';
import { createJobAnswers, JobAnswerForm, JobAnswerHistory, mountJobAnswers } from './JobAnswer.tsx';
import { FailureReason } from './ReadFailure.tsx';
import { call } from './transport.ts';
import { SidePanelTabs, sidePanelTabId } from './SidePanelTabs.tsx';
import { candidateLabel, dateTime, durationLabel, statusLabel, stepLabel, StepProgress, useDispatchModels } from './WorkStepPreview.tsx';
import type { DispatchClient } from './WorkStepPreview.tsx';

type Read<T> = { revision: number } & ({ value: T; error?: never } | { value?: never; error: string });
/**
 * A list read; `unconfigured`: no workspace links an AIHub · 项目, so there is nothing to read. `failure`: the host's
 * reason (and its detail to copy) for what it could not read, shown under the pane's sentence.
 */
type ListRead<Row> = Read<{ rows: Row[]; reason?: string; unconfigured?: true }> & { failure?: ListFailure };

type Props = {
  connectionKey?: string;
  transport: Transport;
  open: boolean;
  onClose: () => void;
  /** Select this work item once the list is read; `onFocusDone` then, also when the list does not hold it once. */
  focusRequest?: { wi: string };
  onFocusDone?: () => void;
  /** Opens the work item on the work page; the 「完整工单」 action is hidden without it. */
  onOpenWorkItem?: (wi: string) => void;
  /** Opens the task on the work page's 任务 section; the 「在任务页查看」 action is hidden without it. */
  onOpenTask?: (task: TaskRow) => void;
  /** The page's own workstation, whose model catalog the dispatch settings offer; unset for any other workstation. */
  modelScope?: string;
  icon: ReactNode;
  closeIcon: ReactNode;
  /** The shell's workspace signal: the list is read again when it changes (the panel itself stays). */
  workspaceRevision?: number;
  /** Opens Settings → AIHub, from the empty state shown while no workspace links an AIHub · 项目; no button without it. */
  onOpenAIHubSettings?: () => void;
};

const jobKey = ({ wi, profile }: JobRow) => JSON.stringify([wi, profile]);

type PaneTab = 'jobs' | 'tasks';
const tabLabels: Record<PaneTab, string> = { jobs: '进行中的工单', tasks: '进行中的任务' };
const taskTitle = (task: TaskRow) => task.goal.split('\n').map(line => line.trim()).find(Boolean) ?? task.id;
/** pf's only non-terminal task state is running (internal/polyforge/task/task.go). */
const runningTask = (task: TaskRow) => task.status === 'running';
function taskElapsed(task: TaskRow, now = Date.now()) {
  if (task.wallMs) return task.wallMs;
  return task.startedAt ? now - Date.parse(task.startedAt) : undefined;
}
const displayRef = (slug: string) => slug.match(/#\d+$/)?.[0] ?? slug;
const titleOf = (row: Pick<JobRow, 'slug' | 'goal'>) => row.goal ? `${displayRef(row.slug)} ${row.goal}` : row.slug;
const projectOf = (slug: string) => slug.match(/^(.+)#\d+$/)?.[1];

function Status({ status }: { status: string }) {
  return <span className="jobs-status" data-status={status}>{statusLabel(status)}</span>;
}

function PaneIcon({ name }: { name: 'back' | 'next' | 'refresh' | 'task' }) {
  const paths = {
    back: 'M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5',
    next: 'M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5',
    refresh: 'M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10',
    task: 'M1.5 3h13v10h-13zM4 5.5 6.5 8 4 10.5M8.5 10.5h3',
  };
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function PaneNote({ children, kind }: { children: ReactNode; kind?: 'error' | 'loading' }) {
  return <div className="jobs-note" role={kind === 'error' ? 'alert' : kind === 'loading' ? 'status' : undefined}
    data-kind={kind}>{children}</div>;
}

/** Nothing to list because no workspace links an AIHub · 项目 yet: an empty state that says where one is added. */
function Unconfigured({ what, onOpenSettings }: { what: string; onOpenSettings?: () => void }) {
  return <PaneNote>
    <p>尚未关联 AIHub 项目</p>
    <p>在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的{what}。</p>
    {onOpenSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenSettings}>
      打开 设置 → AIHub
    </button>}
  </PaneNote>;
}

/**
 * The 进行中的任务 tab: running tasks of every registered workspace, a row opening its report tail in place. `read` is the
 * last read: a refresh keeps it (and an open detail) until the next one lands.
 */
function TaskList({ read, onOpenTask, onOpenSettings }: {
  read?: ListRead<TaskRow>; onOpenTask?: (task: TaskRow) => void; onOpenSettings?: () => void;
}) {
  const [selected, setSelected] = useState<string>();
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const returnFocus = useRef<string>(undefined);
  const rows = read?.value?.rows.filter(runningTask) ?? [];
  const task = rows.find(row => `${row.profile}/${row.id}` === selected);
  const shown = task && selected;
  useLayoutEffect(() => {
    if (shown) back.current?.focus();
    else if (returnFocus.current) {
      Array.from(list.current?.querySelectorAll('button') ?? []).find(button => button.dataset.taskKey === returnFocus.current)?.focus();
      returnFocus.current = undefined;
    }
  }, [shown]);
  if (task) {
    const elapsed = taskElapsed(task);
    return <div className="jobs-body"><div className="jobs-detail">
      <button type="button" ref={back} className="shell-button jobs-link jobs-back" onClick={() => {
        returnFocus.current = selected;
        setSelected(undefined);
      }}><PaneIcon name="back" />返回列表</button>
      <h3>{taskTitle(task)}</h3>
      <div className="jobs-detail-meta">
        <Status status={task.status} />
        {onOpenTask && <button type="button" className="shell-button jobs-link" onClick={() => onOpenTask(task)}>
          <PaneIcon name="next" />在任务页查看
        </button>}
      </div>
      <dl className="jobs-fields">
        <dt>任务</dt><dd>{task.id}</dd>
        <dt>项目</dt><dd>{task.project}</dd>
        <dt>AIHub</dt><dd>{task.profile}</dd>
        {task.model && <><dt>模型</dt><dd>{candidateLabel(task.model)}</dd></>}
        {task.startedAt && <><dt>开始时间</dt><dd>{dateTime.format(new Date(task.startedAt))}</dd></>}
        {elapsed !== undefined && <><dt>已运行</dt><dd>{durationLabel(elapsed)}</dd></>}
      </dl>
      <section className="jobs-task-report" aria-label="报告摘要">
        <h4>报告摘要</h4>
        {task.summary ? <pre tabIndex={0}>{task.summary}</pre> : <p>暂无报告输出</p>}
      </section>
    </div></div>;
  }
  return <div className="jobs-body">
    {!read ? <PaneNote kind="loading">正在读取任务列表…</PaneNote>
      : read.error !== undefined ? <PaneNote kind="error">
        <p>无法读取任务列表</p>{read.error && <p>{read.error}</p>}<FailureReason failure={read.failure} />
      </PaneNote>
      : read.value.unconfigured ? <Unconfigured what="任务" onOpenSettings={onOpenSettings} />
      : <>
        {read.value.reason && <PaneNote kind="loading">{read.value.reason}<FailureReason failure={read.failure} /></PaneNote>}
        {rows.length === 0 ? <PaneNote>暂无进行中的任务</PaneNote>
          : <ul ref={list} className="jobs-list">{rows.map(row => {
            const elapsed = taskElapsed(row);
            const key = `${row.profile}/${row.id}`;
            return <li key={key}>
              <button type="button" className="jobs-row" data-task-key={key} onClick={() => setSelected(key)}>
                <span className="jobs-row-icon" data-status={row.status}><PaneIcon name="task" /></span>
                <span className="jobs-row-title"><span>{taskTitle(row)}</span>
                  <small>{[row.project, row.model && candidateLabel(row.model), elapsed !== undefined && `已运行 ${durationLabel(elapsed)}`]
                    .filter(Boolean).join(' · ')}</small>
                </span>
                <Status status={row.status} />
              </button>
            </li>;
          })}</ul>}
      </>}
  </div>;
}

export function JobsPane({ connectionKey, transport, open, onClose, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, modelScope, icon,
  closeIcon, workspaceRevision, onOpenAIHubSettings }: Props) {
  const [tab, setTab] = useState<PaneTab>('jobs');
  const panelId = useId();
  const [taskRevision, setTaskRevision] = useState(0);
  const [taskRead, setTaskRead] = useState<ListRead<TaskRow>>();
  const [opened, setOpened] = useState(open);
  // Reopening the pane reads the dispatch settings again: they may have changed while it was closed.
  const [openings, setOpenings] = useState(0);
  const models = useDispatchModels(modelScope);
  const [revision, setRevision] = useState(0);
  const revisionRef = useRef(0);
  const [listRead, setListRead] = useState<ListRead<JobRow>>();
  const [selected, setSelected] = useState<JobRow>();
  const [stepName, setStepName] = useState<string>();
  const [detailRead, setDetailRead] = useState<Read<JobDetail> & { row: JobRow; startedAt: number }>();
  const pane = useRef<HTMLElement>(null);
  const answers = useMemo(() => connectionKey ? createJobAnswers(transport, connectionKey) : undefined, [connectionKey, transport]);
  useLayoutEffect(() => { if (answers) return mountJobAnswers(pane.current, answers); }, [answers]);
  const backButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const listElement = useRef<HTMLUListElement>(null);
  const returnFocus = useRef<string | undefined>(undefined);
  const consumedFocus = useRef<Props['focusRequest']>(undefined);
  const shouldRead = open || opened;

  useEffect(() => {
    if (!open) return;
    setOpened(true);
    setOpenings(value => value + 1);
  }, [open]);

  useEffect(() => {
    if (!connectionKey || !shouldRead) return;
    let active = true;
    void call(transport, 'jobs', { key: connectionKey }).then(
      result => {
        if (!active) return;
        setListRead(result.jobs === null
          ? { revision, error: result.reason ?? '', failure: result.failure }
          : { revision, value: { rows: result.jobs, reason: result.reason, unconfigured: result.unconfigured }, failure: result.failure });
      },
      error => { if (active) setListRead({ revision, error: errorText(error) }); },
    );
    return () => { active = false; };
  }, [connectionKey, revision, shouldRead, transport, workspaceRevision]);

  // Both tabs' counts are read once when the panel opens; the refresh button reads the shown tab again.
  useEffect(() => {
    if (!connectionKey || !shouldRead) return;
    let active = true;
    void call(transport, 'tasks', { key: connectionKey }).then(
      result => {
        if (!active) return;
        setTaskRead(result.tasks === null
          ? { revision: taskRevision, error: result.reason ?? '', failure: result.failure }
          : { revision: taskRevision, value: { rows: result.tasks, reason: result.reason, unconfigured: result.unconfigured },
            failure: result.failure });
      },
      error => { if (active) setTaskRead({ revision: taskRevision, error: errorText(error) }); },
    );
    return () => { active = false; };
  }, [connectionKey, taskRevision, shouldRead, transport, workspaceRevision]);

  useEffect(() => {
    if (!connectionKey || !selected) return;
    let active = true;
    const { wi, profile } = selected;
    const startedAt = performance.now();
    void call(transport, 'jobDetail', { key: connectionKey, wi, profile }).then(
      value => {
        if (!active) return;
        setDetailRead(value?.wi === wi
          ? { row: selected, revision, startedAt, value }
          : { row: selected, revision, startedAt, error: '' });
      },
      error => { if (active) setDetailRead({ row: selected, revision, startedAt, error: errorText(error) }); },
    );
    return () => { active = false; };
  }, [connectionKey, revision, selected, transport]);

  const list = listRead?.revision === revision ? listRead : undefined;
  const detail = detailRead?.revision === revision && detailRead.row === selected ? detailRead : undefined;
  const value = detail?.value;
  const question = value?.question;
  const steps = value ? workflowSteps(value) : [];
  const step = steps.find(item => item.name === (stepName ?? value?.currentStep)) ??
    steps.find(item => item.name === value?.currentStep) ?? steps[0];
  const questionStep = question?.step ?? value?.currentStep;
  const hiddenQuestionStep = question && step && step.name !== questionStep &&
    steps.some(item => item.name === questionStep) ? questionStep : undefined;
  const showQuestion = Boolean(question && !hiddenQuestionStep);
  const job = selected && jobKey(selected);
  const row = list?.value?.rows.find(item => jobKey(item) === job) ?? selected;
  /** The detail's status: the row's 等待答复 while its question waits on a running workflow, else the workflow's. */
  const detailStatus = (shown: JobRow) => question && (shown.status === 'needs_input' || shown.status === 'awaiting_owner') &&
    value?.status === 'running' ? shown.status : value?.status ?? shown.status;
  const refreshing = Boolean(connectionKey && (!list || (selected && !detail)));
  const dispatch = useMemo<DispatchClient | undefined>(() => {
    if (!connectionKey || !selected) return;
    const { wi, profile } = selected;
    return {
      key: JSON.stringify([connectionKey, wi, profile]),
      view: () => call(transport, 'jobDispatch', { key: connectionKey, wi, profile }),
      save: (step, change) => call(transport, 'jobOverride', { key: connectionKey, wi, profile, step, change }),
    };
  }, [connectionKey, selected, transport]);

  // A request is used once: a reconnect (a new pane) or a later read does not select it again.
  useEffect(() => {
    if (!open || !focusRequest || focusRequest === consumedFocus.current || !list?.value) return;
    consumedFocus.current = focusRequest;
    onFocusDone?.();
    const rows = list.value.rows.filter(row => row.wi === focusRequest.wi);
    if (rows.length !== 1) return;
    setTab('jobs');
    returnFocus.current = jobKey(rows[0]);
    setDetailRead(undefined);
    setStepName(undefined);
    setSelected(rows[0]);
  }, [open, focusRequest, list]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (selected) {
      backButton.current?.focus();
    } else if (returnFocus.current) {
      const row = Array.from(listElement.current?.querySelectorAll('button') ?? [])
        .find(button => button.dataset.jobKey === returnFocus.current);
      (row ?? refreshButton.current)?.focus();
      returnFocus.current = undefined;
    }
  }, [selected]);

  function refresh() { setRevision(++revisionRef.current); }
  const tasksRefreshing = taskRead?.revision !== taskRevision;
  const taskCount = taskRead?.value?.rows.filter(runningTask).length;
  const tabs = (['jobs', 'tasks'] as const).map(id => {
    const count = id === 'jobs' ? list?.value?.rows.length : taskCount;
    return { id, label: tabLabels[id], badge: count !== undefined ? <span className="side-tab-count">{count}</span> : undefined };
  });

  function select(row: JobRow | undefined) {
    if (row) returnFocus.current = jobKey(row);
    setDetailRead(undefined);
    setStepName(undefined);
    setSelected(row);
  }

  return <aside ref={pane} className="shell-sidepanel jobs-pane" aria-label="工单" hidden={!open}>
    <SidePanelTabs label="工单" tabs={tabs} active={tab} panelId={panelId} onSelect={id => setTab(id as PaneTab)}
      closeIcon={closeIcon} collapseLabel="关闭工单栏" onCollapse={onClose}
      // A refresh in flight only marks its button: a disabled one would drop the focus to the page.
      actions={tab === 'jobs'
        ? <button type="button" ref={refreshButton} className="shell-button shell-icon-button jobs-refresh" aria-label="刷新工单" title="刷新工单"
          aria-disabled={refreshing || undefined} onClick={() => { if (!refreshing) refresh(); }} disabled={!connectionKey}><PaneIcon name="refresh" /></button>
        : <button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新任务" title="刷新任务"
          aria-disabled={tasksRefreshing || undefined} onClick={() => { if (!tasksRefreshing) setTaskRevision(value => value + 1); }}
          disabled={!connectionKey}><PaneIcon name="refresh" /></button>} />
    <div id={panelId} className="jobs-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, tab === 'jobs' ? 0 : 1)}>
    {!connectionKey ? <PaneNote>未连接主机</PaneNote> : tab === 'tasks'
      ? <TaskList read={taskRead} onOpenTask={onOpenTask} onOpenSettings={onOpenAIHubSettings} /> : selected ? <>
      <div className="jobs-body">
        <div className="jobs-detail">
          <button type="button" ref={backButton} className="shell-button jobs-link jobs-back" onClick={() => select(undefined)}>
            <PaneIcon name="back" />返回列表
          </button>
          <h3>{titleOf({ slug: value?.slug ?? selected.slug, goal: row?.goal })}</h3>
          <div className="jobs-detail-meta">
            <Status status={detailStatus(row ?? selected)} />
            {onOpenWorkItem && <button type="button" className="shell-button jobs-link" onClick={() => onOpenWorkItem(selected.wi)}>
              <PaneIcon name="next" />完整工单
            </button>}
          </div>
          {!detail ? <PaneNote kind="loading">正在读取工单详情…</PaneNote>
            : detail.error !== undefined ? <PaneNote kind="error">
              <p>无法读取工单详情</p>{detail.error && <p>{detail.error}</p>}
            </PaneNote> : steps.length ? <StepProgress detail={detail.value} selected={step?.name} onSelect={setStepName}
              hiddenQuestionStep={hiddenQuestionStep} dispatch={dispatch} models={models} refresh={revision + openings} variant="pane" />
              : <PaneNote>暂无步骤记录</PaneNote>}
          <details className="jobs-meta">
            <summary>工单信息</summary>
            <dl className="jobs-fields">
              <dt>工单</dt><dd>{value?.slug ?? selected.slug}</dd>
              <dt>AIHub</dt><dd>{selected.profile}</dd>
              {value?.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(value.currentStep)}</dd></>}
              {row?.model && <><dt>当前派发</dt><dd>{candidateLabel(row.model)}</dd></>}
              {value && value.status !== detailStatus(row ?? selected) && <><dt>工作流状态</dt><dd>{statusLabel(value.status)}</dd></>}
              {row?.goal && <><dt>目标</dt><dd>{row.goal}</dd></>}
            </dl>
          </details>
          <JobAnswerHistory answers={answers} target={selected} question={question} />
        </div>
      </div>
      {showQuestion && question && detail && answers && <JobAnswerForm answers={answers} target={selected} question={question}
        readStartedAt={detail.startedAt} enabled={open} canSubmit={() => revision === revisionRef.current}
        onResult={result => { if (result.kind === 'changed' || result.kind === 'ack') refresh(); }} />}
    </> : <div className="jobs-body">
      {!list ? <PaneNote kind="loading">正在读取工单列表…</PaneNote>
        : list.error !== undefined ? <PaneNote kind="error">
          <p>无法读取工单列表</p>{list.error && <p>{list.error}</p>}<FailureReason failure={list.failure} />
        </PaneNote> : list.value.unconfigured ? <Unconfigured what="工单" onOpenSettings={onOpenAIHubSettings} />
        : list.value.rows.length === 0 ? <PaneNote>暂无活动工单</PaneNote>
          : <>
            {list.value.reason && <PaneNote kind="loading">{list.value.reason}<FailureReason failure={list.failure} /></PaneNote>}
            <ul ref={listElement} className="jobs-list">{list.value.rows.map(row => <li key={jobKey(row)}>
              <button type="button" className="jobs-row" data-job-key={jobKey(row)} aria-label={`${row.slug} ${row.goal ?? ''}`.trim()}
                onClick={() => select(row)}>
                <span className="jobs-row-icon" data-status={row.status} data-question={row.question ? 'true' : undefined}>{icon}</span>
                <span className="jobs-row-title"><span>{titleOf(row)}</span>
                  <small>{[row.project ?? projectOf(row.slug), row.currentStep && stepLabel(row.currentStep), row.question].filter(Boolean).join(' · ')}</small>
                </span>
                <Status status={row.status} />
              </button>
            </li>)}</ul>
          </>}
    </div>}
    </div>
  </aside>;
}
