import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../shared/contract.ts';
import type { JobDetail, JobRow, ListFailure, TaskRow, Transport } from '../shared/contract.ts';
import { runningTask, taskElapsed, workflowSteps } from '../shared/jobs-wire.ts';
import { dateMinute, formatDuration } from './format.ts';
import { createJobAnswers, JobAnswerForm, JobAnswerHistory, mountJobAnswers } from './JobAnswer.tsx';
import { ListNote } from './ReadFailure.tsx';
import type { ListNoteProps } from './ReadFailure.tsx';
import { BackIcon, NextIcon } from './ui/icons.tsx';
import { usePhone } from './mobile-shell.ts';
import { call } from './transport.ts';
import { useAfterOutage } from './after-outage.ts';
import { connectionLost } from './host-login.ts';
import { SidePanelTabs, sidePanelTabId } from './SidePanelTabs.tsx';
import { noteKey, RunNotesList } from './RunNotes.tsx';
import type { NotesRead } from './RunNotes.tsx';
import { candidateLabel, statusLabel, stepLabel, StepProgress, stepsDoneText, useDispatchModels, WorkStatus } from './WorkStepPreview.tsx';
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
  /** A run note was concluded here: the top bar reads its count again. */
  onNotesResolved?: () => void;
};

const jobKey = ({ wi, profile }: JobRow) => JSON.stringify([wi, profile]);

type PaneTab = 'jobs' | 'tasks' | 'notes';
/** The panel lists only what is running, so its tabs need not say so (UI-COPY R2). */
const tabLabels: Record<PaneTab, string> = { jobs: '工单', tasks: '任务', notes: '待确认' };
const paneTabs: readonly PaneTab[] = ['jobs', 'tasks', 'notes'];
/** How often the shown tab is read again while the pane is in view and a job or task runs. */
const pollMs = 15_000;
const taskTitle = (task: TaskRow) => task.goal.split('\n').map(line => line.trim()).find(Boolean) ?? task.id;
const displayRef = (slug: string) => slug.match(/#\d+$/)?.[0] ?? slug;
const titleOf = (row: Pick<JobRow, 'slug' | 'goal'>) => row.goal ? `${displayRef(row.slug)} ${row.goal}` : row.slug;
const projectOf = (slug: string) => slug.match(/^(.+)#\d+$/)?.[1];


/** Whether the page is in view: a page in the background reads nothing on a timer. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

function PaneIcon({ name }: { name: 'refresh' | 'task' }) {
  const paths = {
    refresh: 'M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10',
    task: 'M1.5 3h13v10h-13zM4 5.5 6.5 8 4 10.5M8.5 10.5h3',
  };
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

const PaneNote = (props: Omit<ListNoteProps, 'className'>) => <ListNote className="jobs-note" {...props} />;

/** Nothing to list because no workspace links an AIHub · 项目 yet: an empty state that says where one is added. */
function Unconfigured({ what, onOpenSettings }: { what: string; onOpenSettings?: () => void }) {
  return <div className="jobs-note">
    <p>尚未关联 AIHub · 项目</p>
    <p>在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的{what}。</p>
    {onOpenSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenSettings}>
      打开 设置 → AIHub
    </button>}
  </div>;
}

/**
 * The 任务 tab: running tasks of every registered workspace, a row opening its report tail in place. `read` is the
 * last read: a refresh keeps it (and an open detail) until the next one lands.
 */
function TaskList({ read, onOpenTask, onOpenSettings }: {
  read?: ListRead<TaskRow>; onOpenTask?: (task: TaskRow) => void; onOpenSettings?: () => void;
}) {
  const [selected, setSelected] = useState<string>();
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const returnFocus = useRef<string>(undefined);
  const rows = read?.value?.rows.filter(row => runningTask(row.status)) ?? [];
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
      }}><BackIcon />返回列表</button>
      <h3>{taskTitle(task)}</h3>
      <div className="jobs-detail-meta">
        <WorkStatus value={task.status} />
        {onOpenTask && <button type="button" className="shell-button jobs-link" onClick={() => onOpenTask(task)}>
          <NextIcon />在任务页查看
        </button>}
      </div>
      <dl className="jobs-fields">
        <dt>任务</dt><dd>{task.id}</dd>
        <dt>项目</dt><dd>{task.project}</dd>
        <dt>AIHub</dt><dd>{task.profile}</dd>
        {task.model && <><dt>模型</dt><dd title={task.model}>{candidateLabel(task.model)}</dd></>}
        {task.startedAt && <><dt>开始时间</dt><dd>{dateMinute(task.startedAt)}</dd></>}
        {elapsed !== undefined && <><dt>已运行</dt><dd>{formatDuration(elapsed)}</dd></>}
      </dl>
      <section className="jobs-task-report" aria-label="报告摘要">
        <h4>报告摘要</h4>
        {task.summary ? <pre tabIndex={0}>{task.summary}</pre> : <p>暂无报告输出</p>}
      </section>
    </div></div>;
  }
  return <div className="jobs-body">
    {!read ? <PaneNote kind="loading">正在读取任务列表…</PaneNote>
      : read.error !== undefined ? <PaneNote kind="error" failure={read.failure}>{read.error || '无法读取任务列表。'}</PaneNote>
      : read.value.unconfigured ? <Unconfigured what="任务" onOpenSettings={onOpenSettings} />
      : <>
        {read.value.reason && <PaneNote kind="loading" failure={read.failure}>{read.value.reason}</PaneNote>}
        {rows.length === 0 ? <PaneNote>暂无进行中的任务</PaneNote>
          : <ul ref={list} className="jobs-list">{rows.map(row => {
            const elapsed = taskElapsed(row);
            const key = `${row.profile}/${row.id}`;
            return <li key={key}>
              <button type="button" className="jobs-row" data-task-key={key} onClick={() => setSelected(key)}>
                <span className="jobs-row-icon" data-status={row.status}><PaneIcon name="task" /></span>
                <span className="jobs-row-title"><span>{taskTitle(row)}</span>
                  <small>{[row.project, row.model && candidateLabel(row.model), elapsed !== undefined && `已运行 ${formatDuration(elapsed)}`]
                    .filter(Boolean).join(' · ')}</small>
                </span>
                <WorkStatus value={row.status} />
              </button>
            </li>;
          })}</ul>}
      </>}
  </div>;
}

export function JobsPane({ connectionKey, transport, open, onClose, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, modelScope, icon,
  closeIcon, workspaceRevision, onOpenAIHubSettings, onNotesResolved }: Props) {
  const [tab, setTab] = useState<PaneTab>('jobs');
  const panelId = useId();
  const [taskRevision, setTaskRevision] = useState(0);
  const [taskRead, setTaskRead] = useState<ListRead<TaskRow>>();
  const [notesRevision, setNotesRevision] = useState(0);
  const [notesRead, setNotesRead] = useState<NotesRead>();
  /** The notes concluded since the list was read: their cards stay, the counts leave them out. */
  const [concluded, setConcluded] = useState<ReadonlySet<string>>(new Set());
  // Each opening reads every tab and the dispatch settings again: they may have changed while the pane was closed.
  const [openings, setOpenings] = useState(0);
  /** Reads of one tab that keep its last answer on screen (showing the tab, the timer), apart from its 刷新. */
  const [polls, setPolls] = useState<Readonly<Record<PaneTab, number>>>({ jobs: 0, tasks: 0, notes: 0 });
  const readAgain = useCallback((id: PaneTab) => setPolls(value => ({ ...value, [id]: value[id] + 1 })), []);
  const pageVisible = usePageVisible();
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
  const shouldRead = openings > 0;
  // A read that got no answer leaves what the pane shows; it reads again once the connection is back.
  const outage = useAfterOutage();

  useEffect(() => {
    if (!open) return;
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
      error => {
        if (!active) return;
        if (connectionLost(error)) outage.lost();
        else setListRead({ revision, error: errorText(error) });
      },
    );
    return () => { active = false; };
  }, [connectionKey, revision, shouldRead, transport, workspaceRevision, outage.again, openings, polls.jobs]);

  // Every tab is read when the pane opens, a tab again when it is shown, by its 刷新 and on the timer.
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
      error => {
        if (!active) return;
        if (connectionLost(error)) outage.lost();
        else setTaskRead({ revision: taskRevision, error: errorText(error) });
      },
    );
    return () => { active = false; };
  }, [connectionKey, taskRevision, shouldRead, transport, workspaceRevision, outage.again, openings, polls.tasks]);

  useEffect(() => {
    if (!connectionKey || !shouldRead) return;
    let active = true;
    void call(transport, 'notes', { key: connectionKey }).then(
      result => {
        if (!active) return;
        setConcluded(new Set());
        setNotesRead(result.notes === null
          ? { revision: notesRevision, error: result.reason ?? '', failure: result.failure }
          : { revision: notesRevision, value: { rows: result.notes, reason: result.reason, unconfigured: result.unconfigured }, failure: result.failure });
      },
      error => { if (active) setNotesRead({ revision: notesRevision, error: errorText(error) }); },
    );
    return () => { active = false; };
  }, [connectionKey, notesRevision, shouldRead, transport, workspaceRevision, openings, polls.notes]);

  const busy = Boolean(listRead?.value?.rows.length || taskRead?.value?.rows.some(row => runningTask(row.status)));
  useEffect(() => {
    if (!connectionKey || !open || !pageVisible || !busy) return;
    const timer = setInterval(() => readAgain(tab), pollMs);
    return () => clearInterval(timer);
  }, [connectionKey, open, pageVisible, busy, tab, readAgain]);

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
      error => {
        if (!active) return;
        if (connectionLost(error)) outage.lost();
        else setDetailRead({ row: selected, revision, startedAt, error: errorText(error) });
      },
    );
    return () => { active = false; };
  }, [connectionKey, revision, selected, transport, outage.again]);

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
  // A phone answers (polyforge#318 J-B1): the question right under the title, and 「下次派发设置」 is a desktop's.
  const phone = usePhone();
  const dispatch = useMemo<DispatchClient | undefined>(() => {
    if (!connectionKey || !selected || phone) return;
    const { wi, profile } = selected;
    return {
      key: JSON.stringify([connectionKey, wi, profile]),
      view: () => call(transport, 'jobDispatch', { key: connectionKey, wi, profile }),
      save: (step, change) => call(transport, 'jobOverride', { key: connectionKey, wi, profile, step, change }),
    };
  }, [connectionKey, selected, transport, phone]);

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
  const taskCount = taskRead?.value?.rows.filter(row => runningTask(row.status)).length;
  const notesRefreshing = notesRead?.revision !== notesRevision;
  const notesCount = notesRead?.value?.rows.filter(row => !concluded.has(noteKey(row))).length;
  const tabs = paneTabs.map(id => {
    const count = id === 'jobs' ? list?.value?.rows.length : id === 'tasks' ? taskCount : notesCount;
    return { id, label: tabLabels[id], ...(id === 'notes' && notesCount ? { title: `${notesCount} 条待确认` } : {}),
      badge: count === undefined ? undefined : <>
        {id === 'notes' && count > 0 && <span className="notes-attention" aria-hidden="true" />}
        <span className="side-tab-count">{count}</span>
      </> };
  });

  function select(row: JobRow | undefined) {
    if (row) returnFocus.current = jobKey(row);
    setDetailRead(undefined);
    setStepName(undefined);
    setSelected(row);
  }

  const answerForm = selected && showQuestion && question && detail && answers && <JobAnswerForm answers={answers} target={selected}
    question={question} readStartedAt={detail.startedAt} enabled={open} canSubmit={() => revision === revisionRef.current}
    onResult={result => { if (result.kind === 'changed' || result.kind === 'ack') refresh(); }} />;
  return <aside ref={pane} className="shell-sidepanel jobs-pane" aria-label="工单" hidden={!open} data-phone={phone || undefined}>
    <SidePanelTabs label="工单" tabs={tabs} active={tab} panelId={panelId} onSelect={id => {
      setTab(id as PaneTab);
      readAgain(id as PaneTab);
    }}
      closeIcon={closeIcon} collapseLabel="关闭工单栏" onCollapse={onClose}
      // A refresh in flight only marks its button: a disabled one would drop the focus to the page.
      actions={tab === 'jobs'
        ? <button type="button" ref={refreshButton} className="shell-button shell-icon-button jobs-refresh" aria-label="刷新工单" title="刷新工单"
          aria-disabled={refreshing || undefined} onClick={() => { if (!refreshing) refresh(); }} disabled={!connectionKey}><PaneIcon name="refresh" /></button>
        : tab === 'notes'
        ? <button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新待确认" title="刷新待确认"
          aria-disabled={notesRefreshing || undefined} onClick={() => { if (!notesRefreshing) setNotesRevision(value => value + 1); }}
          disabled={!connectionKey}><PaneIcon name="refresh" /></button>
        : <button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新任务" title="刷新任务"
          aria-disabled={tasksRefreshing || undefined} onClick={() => { if (!tasksRefreshing) setTaskRevision(value => value + 1); }}
          disabled={!connectionKey}><PaneIcon name="refresh" /></button>} />
    <div id={panelId} className="jobs-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, paneTabs.indexOf(tab))}>
    {!connectionKey ? <PaneNote>未连接主机</PaneNote> : tab === 'notes'
      ? <RunNotesList read={notesRead} transport={transport} connectionKey={connectionKey} onOpenWorkItem={onOpenWorkItem}
        onOpenSettings={onOpenAIHubSettings} onResolved={key => {
          setConcluded(keys => new Set([...keys, key]));
          onNotesResolved?.();
        }} />
      : tab === 'tasks'
      ? <TaskList read={taskRead} onOpenTask={onOpenTask} onOpenSettings={onOpenAIHubSettings} /> : selected ? <>
      <div className="jobs-body">
        <div className="jobs-detail">
          <div className="jobs-detail-title">
            <button type="button" ref={backButton} className="shell-button jobs-link jobs-back" aria-label={phone ? '返回列表' : undefined}
              title={phone ? '返回列表' : undefined} onClick={() => select(undefined)}>
              <BackIcon />{!phone && '返回列表'}
            </button>
            <h3>{titleOf({ slug: value?.slug ?? selected.slug, goal: row?.goal })}</h3>
          </div>
          <div className="jobs-detail-meta">
            <WorkStatus value={detailStatus(row ?? selected)} />
            {/* A phone says the steps beside the status, one row (UI audit J-B1). */}
            {phone && value && steps.length > 0 && <small className="jobs-detail-steps">{stepsDoneText(value)}</small>}
            {onOpenWorkItem && <button type="button" className="shell-button jobs-link" onClick={() => onOpenWorkItem(selected.wi)}>
              <NextIcon />完整工单
            </button>}
          </div>
          {phone && answerForm}
          {!detail ? <PaneNote kind="loading">正在读取工单详情…</PaneNote>
            : detail.error !== undefined ? <PaneNote kind="error">{detail.error || '无法读取工单详情。'}</PaneNote> : steps.length ? <StepProgress detail={detail.value} selected={step?.name} onSelect={setStepName}
              hiddenQuestionStep={hiddenQuestionStep} dispatch={dispatch} models={models} refresh={revision + openings} variant="pane"
              shownStatus={detailStatus(row ?? selected)} progressAbove={phone} />
              : <PaneNote>暂无步骤记录</PaneNote>}
          <details className="jobs-meta">
            <summary>工单信息</summary>
            <dl className="jobs-fields">
              <dt>工单</dt><dd>{value?.slug ?? selected.slug}</dd>
              <dt>AIHub</dt><dd>{selected.profile}</dd>
              {value?.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(value.currentStep)}</dd></>}
              {row?.model && <><dt>当前派发</dt><dd title={row.model}>{candidateLabel(row.model, models?.catalogs)}</dd></>}
              {value && value.status !== detailStatus(row ?? selected) && <><dt>工作流状态</dt><dd>{statusLabel(value.status)}</dd></>}
              {row?.goal && <><dt>目标</dt><dd>{row.goal}</dd></>}
            </dl>
          </details>
          <JobAnswerHistory answers={answers} target={selected} question={question} />
        </div>
      </div>
      {!phone && answerForm}
    </> : <div className="jobs-body">
      {!list ? <PaneNote kind="loading">正在读取工单列表…</PaneNote>
        : list.error !== undefined ? <PaneNote kind="error" failure={list.failure}>{list.error || '无法读取工单列表。'}</PaneNote> : list.value.unconfigured ? <Unconfigured what="工单" onOpenSettings={onOpenAIHubSettings} />
        : list.value.rows.length === 0 ? <PaneNote>暂无活动工单</PaneNote>
          : <>
            {list.value.reason && <PaneNote kind="loading" failure={list.failure}>{list.value.reason}</PaneNote>}
            <ul ref={listElement} className="jobs-list">{list.value.rows.map(row => <li key={jobKey(row)}>
              <button type="button" className="jobs-row" data-job-key={jobKey(row)} aria-label={`${row.slug} ${row.goal ?? ''}`.trim()}
                onClick={() => select(row)}>
                <span className="jobs-row-icon" data-status={row.status} data-question={row.question ? 'true' : undefined}>{icon}</span>
                <span className="jobs-row-title"><span>{titleOf(row)}</span>
                  <small>{[row.project ?? projectOf(row.slug), row.currentStep && stepLabel(row.currentStep), row.question].filter(Boolean).join(' · ')}</small>
                </span>
                <WorkStatus value={row.status} />
              </button>
            </li>)}</ul>
          </>}
    </div>}
    </div>
  </aside>;
}
