import { createContext, Fragment, memo, useContext, useEffect, useId, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { ModelRef, SubagentRun, ToolArgs } from '@polyforge/contract';
import type { History, HistoryNotice, Message } from '@polyforge/contract';
import { CopyButton } from '../kit/CopyButton.tsx';
import { parseCheck } from './check-card.ts';
import type { CheckResult } from './check-card.ts';
import { HistoryImages } from './HistoryImages.tsx';
import { noticeState, noticeTime, parseNotice } from './notice-card.ts';
import { isRecord } from '@polyforge/contract';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { WorkingLine } from './TurnActivity.tsx';
import type { RunningCall, TurnActivity } from './TurnActivity.tsx';
import { CardWorktree } from './SubagentWorktree.tsx';
import { ShowThinking } from './SessionMessage.tsx';
import { RowView, type RowRenderers } from '@polyforge/ui/session';
import { isAnchor, layoutTurns, processLabel, wakeLabel } from './session-turns.ts';
import type { WakeCause } from './session-turns.ts';
import type { ToolRun, ToolRuns } from './tool-runs.ts';
import './session-tools.css';

/** Opens a sub-agent card's detail panel (SessionView): one whose runtime named it (`agent.agentId`) offers 「查看详情」. */
export const AgentDetailContext = createContext<((run: ToolRun) => void) | undefined>(undefined);


/** A tool call's state (a step of a sub-agent's too), and a sub-agent's or background task's. */
export const toolStateLabel = { running: '运行中', success: '已完成', error: '失败', unknown: '结果未知' } as const;
export const agentLabel = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' } as const;
const agentState = { running: 'running', completed: 'success', failed: 'error', stopped: 'unknown' } as const;
const planLabel = { completed: '已完成', in_progress: '进行中', pending: '排队中' };

function argText(args: ToolArgs | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
}

function oneLine(text: string, limit = 120): string {
  const [line] = text.split('\n', 1);
  const clipped = line.length > limit ? `${line.slice(0, limit)}…` : line;
  return clipped.length < text.length && !clipped.endsWith('…') ? `${clipped} …` : clipped;
}

/** A readable action for known Pi and Claude tools; other tools keep their name. */
/** What a known call does: its verb, and the path, command or pattern it does it to (a tool card's head). */
function toolAction(name: string, args?: ToolArgs): { verb: string; subject?: string } | undefined {
  const path = argText(args, 'file_path', 'path', 'notebook_path');
  const action = (verb: string, subject?: string) => subject ? { verb, subject: oneLine(subject) } : undefined;
  switch (name.replace(/^mcp__.+?__/, '').toLowerCase()) {
    case 'read': case 'workspace_read': return action('读取', path);
    case 'write': case 'workspace_write': return action('写入', path);
    case 'edit': case 'multiedit': case 'notebookedit': return action('编辑', path);
    case 'bash': case 'powershell': return action('运行', argText(args, 'description') ?? argText(args, 'command'));
    case 'grep': return action('搜索', argText(args, 'pattern'));
    case 'glob': case 'find': return action('查找', argText(args, 'pattern') ?? path);
    case 'ls': case 'workspace_list': return action('列出', path);
    case 'webfetch': return action('获取', argText(args, 'url'));
    case 'websearch': return action('搜索网页', argText(args, 'query'));
    case 'agent': case 'task': return action('子 Agent ·', argText(args, 'description'));
    case 'todowrite': return { verb: '更新计划任务' };
  }
}

export function toolTitle(name: string, args?: ToolArgs): string {
  const action = toolAction(name, args);
  return action ? [action.verb, action.subject].filter(Boolean).join(' ') : name;
}

type PlanItem = { text: string; status: keyof typeof planLabel };

function planItems(run: ToolRun): PlanItem[] | undefined {
  const todos = run.args?.todos;
  if (run.name !== 'TodoWrite' || run.status === 'error' || !Array.isArray(todos)) return;
  const items = todos.flatMap((item): PlanItem[] => isRecord(item) && typeof item.content === 'string'
    ? [{ text: item.content, status: item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending' }]
    : []);
  return items.length ? items : undefined;
}

function ToolOutput({ output, label }: { output: string; label: string }) {
  const lines = output.split('\n');
  const firstHunk = lines.findIndex(line => /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/.test(line));
  if (firstHunk === -1) return <pre tabIndex={0} aria-label={label}>{output}</pre>;

  return <pre tabIndex={0} className="session-tool-diff" aria-label={label}>{lines.map((line, index) => {
    const change = index > firstHunk && !line.startsWith('+++ ') && !line.startsWith('--- ')
      ? line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : undefined
      : undefined;
    return <span key={index} data-change={change}>{line}{index + 1 < lines.length ? '\n' : ''}</span>;
  })}</pre>;
}

const hunkHeader = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** `headers`: show the file headers; a card that names its one file starts at the first hunk (design session-showcase.js). */
function DiffView({ patch, headers }: { patch: string; headers: boolean }) {
  // Lines left in the current hunk, from its header; outside a hunk lines are file headers, as between the
  // files of a multi-file patch. A bare @@ separates replacements in a patch built from call arguments,
  // which has no line numbers, and lasts until the next @@.
  let before = 0;
  let after = 0;
  return <pre tabIndex={0} className="session-tool-diff session-tool-patch" aria-label="文件变更">{patch.split('\n').map((line, index) => {
    let change: string | undefined;
    if (line.startsWith('@@')) {
      const counts = hunkHeader.exec(line);
      [before, after] = counts ? [Number(counts[1] ?? 1), Number(counts[2] ?? 1)] : [Infinity, Infinity];
      change = 'hunk';
    } else if (before <= 0 && after <= 0) {
      if (!headers) return null;
      change = 'meta';
    } else if (line.startsWith('+')) {
      change = 'add';
      after--;
    } else if (line.startsWith('-')) {
      change = 'remove';
      before--;
    } else if (!line.startsWith('\\')) {
      before--;
      after--;
    }
    return <span key={index} data-change={change}>{line === '@@' ? '⋯' : line}</span>;
  })}</pre>;
}

function ToolArguments({ args, omit = [] }: { args: ToolArgs; omit?: readonly string[] }) {
  const entries = Object.entries(args).filter(([key]) => !omit.includes(key));
  if (!entries.length) return null;
  return <dl className="session-tool-args" aria-label="调用参数">{entries.map(([key, value]) => <div key={key}>
    <dt>{key}</dt>
    <dd>{typeof value === 'string' ? value : JSON.stringify(value, null, 1)}</dd>
  </div>)}</dl>;
}

function ResultBlock({ run }: { run: ToolRun }) {
  const output = run.result ?? run.partial;
  const images = run.images?.length ? <HistoryImages images={run.images} kind="工具结果图片" /> : null;
  if (!output) return <>{!images && <p>{run.result === '' ? '结果为空。' : '暂无输出。'}</p>}{images}</>;
  const label = run.result === undefined ? '最近进度' : '工具结果';
  return <><p>{label}</p><ToolOutput output={output} label={label} />{images}</>;
}

function PlanCard({ run, items, open }: { run: ToolRun; items: PlanItem[]; open: boolean }) {
  const done = items.filter(item => item.status === 'completed').length;
  return <details className="session-tool" data-kind="plan" data-tool-key={run.key} data-state={run.status} open={open}>
    <summary>
      <span className="session-tool-label"><SessionIcon name="tick" /><span>计划任务</span></span>
      <span className="session-tool-count">{done} / {items.length} 已完成</span>
      {run.status !== 'success' && <span className="session-tool-status">{toolStateLabel[run.status]}</span>}
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      <ol className="session-tool-plan">{items.map((item, index) => <li key={index} data-status={item.status}>
        <span>{item.text}</span><span className="session-tool-pill">{planLabel[item.status]}</span>
      </li>)}</ol>
    </div>
  </details>;
}

function AgentCard({ run, settled }: { run: ToolRun; settled: boolean }) {
  const agent = run.agent!;
  const openDetail = useContext(AgentDetailContext);
  const description = argText(run.args, 'description');
  const kind = argText(run.args, 'subagent_type');
  const prompt = argText(run.args, 'prompt');
  // `settled`: the live turn does not report on this call, so a running sub-agent cannot report how it ended.
  const unconfirmed = agent.status === 'running' && (settled || run.status === 'unknown');
  return <details className="session-tool" data-kind="agent" data-tool-key={run.key} data-state={unconfirmed ? 'unknown' : agentState[agent.status]}>
    <summary>
      <span className="session-tool-label"><SessionIcon name="spark" /><span>{description ? oneLine(description) : run.name}</span></span>
      {agent.toolCount > 0 && <span className="session-tool-preview">工具调用 {agent.toolCount} 次</span>}
      <span className="session-tool-status">{unconfirmed ? '结果未知' : agentLabel[agent.status]}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      {agent.agentId && openDetail && <p><button type="button" className="session-tool-detail" onClick={() => openDetail(run)}>
        <SessionIcon name="spark" />查看详情</button></p>}
      {(kind || prompt) && <p>{kind && <code>{kind}</code>}{kind && prompt && ' · '}{prompt && oneLine(prompt, 240)}</p>}
      {agent.tools.length > 0 && <>
        <p>工具调用 {agent.toolCount} 次{agent.toolCount > agent.tools.length ? `，显示最近 ${agent.tools.length} 次` : ''}</p>
        <ol className="session-tool-steps">{agent.tools.map((tool, index) => {
          // A call still running when its agent ended or went silent has no reported outcome.
          const state = tool.status === 'running' && (agent.status !== 'running' || unconfirmed) ? 'unknown' : tool.status;
          return <li key={index} data-state={state}>
            <span title={argText(tool.args, 'command') ?? tool.name}>{toolTitle(tool.name, tool.args)}</span><span className="session-tool-pill">{toolStateLabel[state]}</span>
          </li>;
        })}</ol>
      </>}
      {agent.result && <><p>{agent.status === 'running' ? '最新输出' : '结果摘要'}</p>
        <pre tabIndex={0} aria-label="子 Agent 结果">{agent.result}</pre></>}
      {/* The call's own result repeats the agent's, or is a background launch's receipt; a failure still shows. */}
      {(run.result ?? run.partial) && (run.status === 'error' || (!agent.result && !agent.background)) && <ResultBlock run={run} />}
      {run.worktree && <CardWorktree worktree={run.worktree} running={agent.status === 'running' && !unconfirmed} />}
    </div>
  </details>;
}

const diffArguments = ['old_string', 'new_string', 'edits', 'content', 'text'];

function EditCard({ run }: { run: ToolRun }) {
  const diff = run.diff!;
  const path = argText(run.args, 'file_path', 'path', 'notebook_path');
  // A whole-file write reports no removed count: the content it replaced, if any, is unknown.
  const written = diff.removed === undefined;
  return <details className="session-tool" data-kind="edit" data-tool-key={run.key} data-state={run.status}>
    <summary>
      <span className="session-tool-label"><SessionIcon name="document" /><span>{written ? '写入文件' : '文件编辑'}{path && <> · <span className="session-tool-path">{path}</span></>}</span></span>
      {written ? <span className="session-tool-delta">写入 {diff.added} 行</span>
        : <span className="session-tool-delta" aria-label={`新增 ${diff.added} 行，删除 ${diff.removed} 行`}>
          <span data-change="add">+{diff.added}</span> <span data-change="remove">−{diff.removed}</span>
        </span>}
      <span className="session-tool-status">{toolStateLabel[run.status]}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      <DiffView patch={diff.patch} headers={!path} />
      {run.args && <ToolArguments args={run.args} omit={['file_path', 'path', 'notebook_path', ...diffArguments]} />}
      {/* An applied edit's result only says it was applied. */}
      {run.status !== 'success' && <ResultBlock run={run} />}
    </div>
  </details>;
}

/** A completion the program refused: what is missing and what is there. */
function CheckCard({ check: { missing, present } }: { check: CheckResult }) {
  return <div className="session-check" role="group" aria-label="完成检查没过">
    <p><b>完成检查没过</b>，缺 {missing.length} 项</p>
    <ul>
      {missing.map(item => <li key={item.key} data-missing=""><b>{item.label}</b><span>{item.text}</span></li>)}
      {present.map(item => <li key={item.key}>{item.label}{item.text && `：${item.text}`}</li>)}
    </ul>
  </div>;
}

export const ToolCard = memo(function ToolCard({ run, inline, settled, open }: { run: ToolRun; inline: boolean; settled: boolean; open: boolean }) {
  const plan = planItems(run);
  if (plan) return <PlanCard run={run} items={plan} open={open} />;
  if (run.agent) return <AgentCard run={run} settled={settled} />;
  if (run.diff) return <EditCard run={run} />;
  const check = parseCheck(run.result);
  if (check && !check.other) return <CheckCard check={check} />;
  const output = run.result ?? run.partial;
  const preview = output?.trim().split('\n', 1)[0];
  const action = toolAction(run.name, run.args);
  const title = toolTitle(run.name, run.args);
  // pi-web's card head: what the call does in the card's tone, then what it does it to in the preview's type.
  const plain = <details className="session-tool" data-tool-key={run.key} data-state={run.status} data-inline={inline || undefined}>
    <summary>
      <span className="session-tool-label">
        <span title={run.name}>{action ? <>{action.verb}{action.subject && <> <span className="session-tool-subject">{action.subject}</span></>}</>
          : inline ? run.name : `工具调用 · ${run.name}`}</span>
      </span>
      {preview && <span className="session-tool-preview" aria-hidden="true">{preview}</span>}
      <span className="session-tool-status">{toolStateLabel[run.status]}</span>
      {!inline && <SessionIcon name="down" />}
    </summary>
    <div className="session-tool-body">
      {title !== run.name && <p className="session-tool-name">工具 <code>{run.name}</code></p>}
      {run.args && <ToolArguments args={run.args} />}
      <ResultBlock run={run} />
      {/* A background Agent call's card: its isolated agent's worktree. */}
      {run.worktree && <CardWorktree worktree={run.worktree} running={false} />}
    </div>
  </details>;
  return check ? <><CheckCard check={check} />{plain}</> : plain;
});

const richCard = (run: ToolRun) => Boolean(run.agent || run.diff || planItems(run) || parseCheck(run.result));

// Opened or closed by hand, a fold keeps that across the remount a tab switch causes (as SessionView's reading
// positions do): keyed by connection, session, the turn's anchor and whether the turn was answered — with how many
// replies its process holds and how many wakes it had, which a wake-up's new answer raises and the history's copy of a
// live reply keeps.
const foldStates = new Map<string, boolean>();

/** A finished turn's process, or a wake's, under one line (pi-web ProcessDetailsGroup); folded, its rows are not mounted. */
function ProcessFold({ id, label, wake, defaultOpen, reveal, children, after }: {
  id: string; label: ReactNode; defaultOpen: boolean;
  /** A wake's line: how many rows it hides folded. */
  wake?: number;
  /** A card inside is to be shown (the running list): the fold opens, as pi-web's does for a search hit. */
  reveal: boolean;
  children: ReactNode;
  /** The rows after the fold, which read differently with the process folded. */
  after: (open: boolean) => ReactNode;
}) {
  const [open, setOpen] = useState(() => foldStates.get(id) ?? defaultOpen);
  const bodyId = useId();
  useLayoutEffect(() => {
    if (!reveal) return;
    foldStates.set(id, true);
    setOpen(true);
  }, [reveal, id]);
  // A wake's line keeps its place while earlier rows of it are read, which names it anew.
  useEffect(() => { if (open !== defaultOpen) foldStates.set(id, open); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps -- the name alone changed
  const toggle = <button type="button" className="session-process-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined}
    title={open ? '收起过程' : '展开过程'} onClick={() => {
      foldStates.set(id, !open);
      setOpen(!open);
    }}>
    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true"><polyline points="4 2.5 7.5 6 4 9.5" /></svg>
    <span><span className="session-sr-only">过程详情：</span>{label}</span>
  </button>;
  return <><div className="session-process" data-wake={wake && !open ? wake : wake && ''} data-open={open || undefined}>
    {wake ? <div className="session-wake-line">{toggle}</div> : toggle}
    {open && <div id={bodyId} className="session-process-body">{children}</div>}
  </div>{after(open)}</>;
}

/** A row of the transcript: a message (rendered once its turn says whether it shows its model), a call, or a node. */
type Row = {
  node?: ReactNode; message?: { value: Message; index: number }; run?: ToolRun; notice?: HistoryNotice; role?: Message['role'] | 'notice'; key?: string;
  timestamp?: number; tool?: boolean; model?: ModelRef; compaction?: boolean; error?: boolean; account?: boolean; silent?: boolean; thinking?: boolean;
  pending?: boolean; failed?: boolean;
};

/**
 * A folded turn's answer apart (pi-web getFinalAnswerViews): its text under the fold, its thinking at the end of the
 * fold. Kept per message, so the rows render again only when the message changes (MessageRow is memoized).
 */
const answerViews = new WeakMap<Message, { answer: Message; thought: Message }>();
function answerView(value: Message) {
  let views = answerViews.get(value);
  if (!views) {
    const { thinking, thinkingMs, ...answer } = value;
    // No entry ID: the answer's row keeps it, its key and its reading position.
    const thought: Message = { role: 'assistant', text: '', ...(thinking ? { thinking } : {}), ...(thinkingMs ? { thinkingMs } : {}) };
    answerViews.set(value, views = { answer, thought });
  }
  return views;
}

/**
 * How a reply reads in its turn: `switched` when it shows the model that wrote it, which differs from the one before it;
 * `final` when it is the answer of a turn that ended, which alone keeps its actions row under it.
 */
export type MessageLook = { switched: boolean; final: boolean };

const noticeSource = { background_task: '后台任务', subagent: '子 Agent', compaction: '上下文', wake: '', error: '模型错误', account: '账号' };

/** The card that started background work `id`: the one whose sub-agent has that id, or whose result names it. */
export type NoticeTarget = (id: string) => ToolRun | undefined;

const noticeFailed = ({ source, text }: HistoryNotice) => {
  if (source === 'error') return true;
  const parsed = parseNotice(text);
  return parsed?.kind !== 'compaction' && parsed?.status === 'failed';
};

/** What a notice's work is called: its call's description, else the notice's own words for it; `card`: that call's. */
function noticeTitle(text: string, target?: NoticeTarget): { title: string; label?: string; card?: ToolRun } {
  const parsed = parseNotice(text);
  if (!parsed || parsed.kind === 'compaction') { const title = parsed ? '上下文已压缩' : text.split('\n', 1)[0]!; return { title, label: title }; }
  const card = parsed.id.length >= 4 ? target?.(parsed.id) : undefined;
  const label = argText(card?.args, 'description') ?? parsed.label;
  return { card, label, title: label ?? (parsed.command ? oneLine(parsed.command, 120) : parsed.id) };
}

function NoticeRow({ notice, target, onLocate }: { notice: HistoryNotice; target?: NoticeTarget; onLocate?: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  if (notice.source === 'account') return <p className="session-account-note">{notice.text}</p>;
  const parsed = parseNotice(notice.text);
  const work = parsed && parsed.kind !== 'compaction' ? parsed : undefined;
  const { title, card } = noticeTitle(notice.text, target);
  const raw = !parsed && notice.text.includes('\n');
  const body = work ? Boolean(work.command || work.output || work.more || work.reason || work.signal) : raw;
  const failure = notice.source === 'error';
  const state = failure ? 'failed' : work?.status;
  return <div className="session-notice-row" data-source={notice.source}>
    <div className="session-notice-card" data-state={state} data-open={open || undefined}>
      <div className="session-notice-head">
        <button type="button" className="session-notice-toggle" aria-expanded={body ? open : undefined} disabled={!body}
          title={notice.text.length > 200 ? `${notice.text.slice(0, 200)}…` : notice.text} onClick={() => setOpen(!open)}>
          <SessionIcon name={notice.source === 'subagent' ? 'spark' : notice.source === 'compaction' ? 'flow' : failure ? 'warning' : 'terminal'} />
          <span className="session-notice-title"><span className="session-sr-only">{noticeSource[notice.source]}：</span>{title}</span>
          {work && <span className="session-notice-state">{noticeState(work)}</span>}
          {work && noticeTime(work) && <span className="session-notice-time">{noticeTime(work)}</span>}
          {body && <SessionIcon name="down" />}
        </button>
        {card && onLocate && <button type="button" className="session-notice-locate" title="定位到启动它的卡片"
          onClick={() => onLocate(card.key)}>定位</button>}
      </div>
      {open && body && <div className="session-notice-body">
        {work?.reason && <p>{work.reason}</p>}
        {work?.command && <div className="session-notice-command">
          <pre tabIndex={0} aria-label="命令">{work.command}</pre>
          <CopyButton className="session-plain" title="复制命令" text={work.command} />
        </div>}
        {work?.signal && <p>信号 <code>{work.signal}</code></p>}
        {work?.output && <p>{work.kind === 'agent' ? '记录' : '输出'} <code>{work.output}</code></p>}
        {work?.more && <pre className="session-notice-more" tabIndex={0}>{work.more}</pre>}
        {raw && <pre className="session-notice-more" tabIndex={0}>{failure ? notice.text.slice(notice.text.indexOf('\n') + 1) : notice.text}</pre>}
      </div>}
    </div>
  </div>;
}

// A live call's card made with its saved row, the same object while neither changed (nor the sub-agent it shows): a
// card renders by identity (ToolCard), so an update of one call renders that call's card only.
const overlays = new WeakMap<ToolRun, { saved: ToolRun | undefined; agent: ToolRun['agent']; value: ToolRun }>();
function overlay(run: ToolRun, saved: ToolRun | undefined, agent: ToolRun['agent'], make: () => ToolRun): ToolRun {
  const held = overlays.get(run);
  if (held && held.saved === saved && held.agent === agent) return held.value;
  const value = make();
  overlays.set(run, { saved, agent, value });
  return value;
}

// A card the history keeps as running, with how the notice of its end says it ended.
const noticedRuns = new WeakMap<ToolRun, ToolRun>();
function noticed(run: ToolRun, status: SubagentRun['status']): ToolRun {
  let value = noticedRuns.get(run);
  if (value?.agent?.status !== status) noticedRuns.set(run, value = { ...run, agent: { ...run.agent!, status } });
  return value;
}

/** A call that started work the turn does not wait for. */
const launches = (run: ToolRun) => run.name === 'bg_run' || run.name === 'Monitor' || run.args?.run_in_background === true || run.agent?.background === true
  || /^Command [^\n]*background/.test(run.result ?? ''); // Claude moved a running command there

/** Memoized: it lays out the whole transcript, so it renders only when a prop changes (SessionList keeps them). */
export const SessionTools = memo(function SessionTools({ runs, history, live, arrivals, renderMessage, renderHead, streamed, replying = false, speaking = false, runtimeModel,
  working = false, activity, waitingSince, running = false, interrupted = false, foldKey = '', reveal, background, onLocate }: {
  runs: ToolRuns;
  history: History;
  live: Message[];
  /** Where each live message came among this page's live messages and calls (SessionView's arrival count). */
  arrivals?: WeakMap<Message, number>;
  renderMessage: (message: Message, index: number, look: MessageLook) => ReactNode;
  /** A turn's head: the harness, and the model when one is known; `streaming`: the turn's reply is streaming. */
  renderHead: (model?: ModelRef, streaming?: boolean) => ReactNode;
  /** The reply still streaming. */
  streamed?: ReactNode;
  /** The model writes a reply, shown or not (thinking it hides, a call's arguments): the last turn's head has its rate. */
  replying?: boolean;
  /** The reply still streaming has text, not thinking alone. */
  speaking?: boolean;
  /** The model the runtime runs with: it heads the turn in progress until a reply records its own. */
  runtimeModel?: ModelRef;
  /** The turn in progress has nothing streaming and no call of its own running: a line says it is at work. */
  working?: boolean;
  /** What the turn's reply is at while it shows no text (thinking, a call's arguments): the at-work line names it. */
  activity?: TurnActivity;
  /** When the host took the prompt the model has not answered yet: the at-work line says it is waited for. */
  waitingSince?: number;
  /** The last turn is in progress: it stays unfolded. */
  running?: boolean;
  /** The last turn was stopped or failed in this connection: its process stays open. */
  interrupted?: boolean;
  /** Identifies the session for the folds' remembered state. */
  foldKey?: string;
  /** The key of a tool card to show: the fold that holds it opens. */
  reveal?: string;
  /** The cards of background sub-agents still running as the runtime reports them: they report on after their turn. */
  background?: ReadonlySet<string>;
  /** Shows a tool card (by its key): a notice's 「定位」 to the card that started its work. */
  onLocate?: (key: string) => void;
}) {
  const cards = new Map<string, ToolRun>();
  const positions = new Map(history.entryIds.map((id, index) => [id, index]));
  const firstToolEntry = new Map<string, number>();
  for (const tool of history.tools) {
    const position = positions.get(tool.entryId);
    if (position !== undefined && !firstToolEntry.has(tool.key)) firstToolEntry.set(tool.key, position);
    if (tool.ended || !cards.has(tool.key)) cards.set(tool.key, tool);
  }
  for (const run of [...runs.previous, ...runs.current.values()]) {
    const saved = cards.get(run.key);
    if (!saved?.ended) {
      const agent = run.agent ?? saved?.agent;
      cards.set(run.key, overlay(run, saved, agent, () => ({ ...run, args: run.args ?? saved?.args, agent })));
    }
    else if (run.result !== undefined || run.partial !== undefined || run.agent) {
      // A live sub-agent snapshot is newer than the saved one, unless the saved one says how it ended (a reread history
      // after an end the live stream missed) and the runtime does not report it running again in the background (woken
      // after its end: Claude's SendMessage).
      const settled = saved.agent && saved.agent.status !== 'running' && run.agent?.status === 'running' && !background?.has(run.key);
      const agent = settled ? saved.agent : run.agent ?? saved.agent;
      cards.set(run.key, overlay(run, saved, agent, () => ({ ...saved, result: run.result ?? saved.result, partial: run.partial, agent })));
    }
  }

  // A background sub-agent's end that reached the history only as the notice of its end (its card was saved running): the
  // card says how it ended rather than 结果未知.
  const ends = new Map<string, SubagentRun['status']>();
  for (const notice of history.notices ?? []) {
    const parsed = notice.source === 'subagent' ? parseNotice(notice.text) : undefined;
    if (parsed?.kind === 'agent') ends.set(parsed.id, parsed.status);
  }
  for (const [key, run] of cards) {
    const status = run.agent?.status === 'running' && run.agent.agentId !== undefined && !background?.has(key)
      ? ends.get(run.agent.agentId) : undefined;
    if (status) cards.set(key, noticed(run, status));
  }

  // The workstation reports sub-agents for calls of the turn in progress, and background ones while their runtime reports
  // them running. Any other sub-agent saved as running cannot report its end.
  // Background work's id is in the result of the call that started it (Claude's 「…with ID: <id>」, Pi's 「Started … <id>」)
  // or is its sub-agent's own. A read of its output or a list of tasks names it too, and is not the one that started it.
  const names = (run: ToolRun, id: string) =>
    run.agent?.agentId === id || run.worktree?.agentId === id || (launches(run) && (run.result ?? run.partial ?? '').includes(id));
  let starters: ToolRun[] | undefined;
  const noticeTarget: NoticeTarget = id => {
    starters ??= [...cards.values()].filter(run => run.agent?.agentId || run.worktree || launches(run));
    return starters.find(run => names(run, id));
  };
  const showThinking = useContext(ShowThinking);
  const reporting = new Set([...runs.live ? Array.from(runs.current.values(), run => run.key) : [], ...background ?? []]);
  const failed = (run: ToolRun) => run.status === 'error' || run.agent?.status === 'failed' || Boolean(parseCheck(run.result));
  const toolRow = (run: ToolRun): Row => ({ run, tool: true, ...(failed(run) ? { failed: true } : {}) });
  const messageRow = (message: Message, index: number): Row => ({
    message: { value: message, index }, role: message.role, timestamp: message.timestamp, key: message.entryId ?? `index-${index}`,
    ...(message.role === 'assistant' && !message.text.trim() && !message.images?.length ? { silent: true } : {}),
    ...(message.role === 'assistant' && showThinking && message.thinking ? { thinking: true } : {}),
    ...(message.model ? { model: { id: message.model, ...(message.provider ? { provider: message.provider } : {}) } } : {}),
  });

  const savedRows: RowRenderers = {
    notice: notice => notice.source === 'wake' ? null : <NoticeRow notice={notice} target={noticeTarget} onLocate={onLocate} />,
    tool: run => <ToolCard run={run} inline={false} settled={!reporting.has(run.key)} open={run.key === latestPlan} />,
    message: value => renderMessage(value, history.messages.indexOf(value), { switched: false, final: false }),
  };

  // Interleave positioned tools and notices with history without moving text that has no entry ID.
  const rows: Row[] = [];
  const positioned = [
    ...Array.from(cards.values()).filter(run => firstToolEntry.has(run.key)).map(run => ({ at: firstToolEntry.get(run.key)!, row: toolRow(run) })),
    ...(history.notices ?? []).flatMap(notice => {
      const at = positions.get(notice.entryId);
      return at === undefined ? [] : [{ at, row: {
        // A `wake` mark only starts a round (session-turns.ts): nothing of it shows.
        node: <RowView key={`notice:${notice.entryId}`} row={{ kind: 'notice', notice }} render={savedRows} />,
        notice, role: 'notice' as const, key: notice.entryId, timestamp: notice.timestamp,
        ...(noticeFailed(notice) ? { failed: true } : {}),
        ...(notice.source === 'compaction' ? { compaction: true } : notice.source === 'error' ? { error: true } : notice.source === 'account' ? { account: true } : {}),
      } }];
    }),
  ].sort((a, b) => a.at - b.at);
  let next = 0;
  history.messages.forEach((message, index) => {
    const position = message.entryId ? positions.get(message.entryId) : undefined;
    while (position !== undefined && next < positioned.length && positioned[next].at < position) rows.push(positioned[next++].row);
    rows.push(messageRow(message, index));
  });
  for (const item of positioned.slice(next)) rows.push(item.row);
  // Messages and calls the history does not hold yet follow it in the order they reached this page, as the history
  // records them; the reply still streaming comes last.
  const unknown = Number.MAX_SAFE_INTEGER;
  const latest = new Set(Array.from(runs.current.values(), run => run.key));
  const pending = [
    ...live.map((message, index) => ({ seq: arrivals?.get(message) ?? unknown, row: messageRow(message, history.messages.length + index) })),
    // A background sub-agent of an earlier turn the history read leaves out lies before what the page shows: the running
    // list shows it, not the turn in progress.
    ...Array.from(cards.values()).filter(run => !firstToolEntry.has(run.key) && !run.unanchored && !(run.agent && !latest.has(run.key)))
      .map(run => ({ seq: run.seq ?? unknown, row: toolRow(run) })),
  ].sort((a, b) => a.seq - b.seq);
  for (const { row } of pending) rows.push(row);
  // A reply that shows nothing yet still heads its turn, for its rate.
  if (streamed || replying) rows.push({ node: streamed, role: 'assistant', pending: !speaking });

  const latestPlan = rows.findLast(row => row.run && planItems(row.run))?.run?.key;
  const card = (run: ToolRun, inline: boolean) =>
    !inline && 'entryId' in run && run.status !== 'running'
      ? <RowView key={`tool:${run.key}`} row={{ kind: 'tool', tool: run as History['tools'][number] }} render={savedRows} />
      : <ToolCard key={`tool:${run.key}`} run={run} inline={inline} settled={!reporting.has(run.key)} open={run.key === latestPlan} />;
  function renderRows(list: Row[], { switched, final }: { switched?: ReadonlySet<Row>; final?: Row } = {}) {
    const nodes: ReactNode[] = [];
    for (let index = 0; index < list.length; index++) {
      const row = list[index];
      const { node, run, message } = row;
      if (message && row.silent && list[index + 1]?.run && !list[index + 1].run!.agent) {
        // Thinking alone and the calls it made: one model call, one card (pi-web MessageView: its blocks together).
        const calls: ReactNode[] = [];
        for (; list[index + 1]?.run && !list[index + 1].run!.agent; index++) calls.push(card(list[index + 1].run!, false));
        nodes.push(<div key={`call:${row.key}`} className="session-call">
          {renderMessage(message.value, message.index, { switched: false, final: false })}
          {calls}
        </div>);
      } else if (message) {
        const value = row === final && row.thinking ? answerView(message.value).answer : message.value;
        const look = { switched: Boolean(switched?.has(row)), final: row === final };
        nodes.push(value.entryId === undefined ? renderMessage(value, message.index, look) :
          <RowView key={value.entryId} row={{ kind: 'message', message: value as Message & { entryId: string } }}
            render={{ ...savedRows, message: item => renderMessage(item, message.index, look) }} />);
      } else if (!run) {
        nodes.push(node);
      } else if (run.agent) {
        // Consecutive sub-agents form one group, as one turn usually starts them together.
        const group: ToolRun[] = [];
        for (; list[index]?.run?.agent; index++) group.push(list[index].run!);
        index--;
        nodes.push(<section key={`agents:${group[0].key}`} className="session-tool-group" aria-label="子 Agent">
          <h3>子 Agent</h3>
          {group.map(item => card(item, false))}
        </section>);
      } else {
        const inline = !richCard(run) && firstToolEntry.has(run.key) && list[index - 1]?.role === 'assistant' && !list[index - 1]?.silent &&
          !list[index + 1]?.run;
        nodes.push(card(run, inline));
      }
    }
    return nodes;
  }

  /** A wake's line: what woke the turn, how it ended, what it started and how many calls it made. */
  function wakeLine(list: Row[]) {
    // The page begins inside it: how many calls it made is not known yet.
    const woken = list[0] === rows[0] ? history.wake : undefined;
    const notices = [...(woken ? [woken] : []), ...list.flatMap(({ notice, compaction, error }) => notice && !compaction && !error ? [notice] : [])];
    const noted = notices.filter(notice => notice.source !== 'wake');
    const causes = noted.map((notice): WakeCause => {
      const work = parseNotice(notice.text);
      // Its call not on the page and no name in its own words: the line says what it was, not a command's text.
      const { title, label, card } = noticeTitle(notice.text, noticeTarget);
      return { title: label ?? (card && title),
        ...(work && work.kind !== 'compaction' ? { kind: work.kind === 'agent' ? '子 Agent ' : '后台任务', state: noticeState(work) } : {}) };
    });
    // Work whose end its card or a notice tells is not named among the started.
    const over = (run: ToolRun) => (run.agent && run.agent.status !== 'running') || history.notices?.some(({ text }) => {
      const work = parseNotice(text);
      return work && work.kind !== 'compaction' && work.id.length >= 4 && names(run, work.id);
    });
    const calls = list.flatMap(row => row.run ?? []);
    const started = calls.filter(run => launches(run) && run.status === 'success' && !over(run))
      .map(run => argText(run.args, 'description') ?? oneLine(argText(run.args, 'command') ?? run.name, 40));
    const { title, state, rest } = wakeLabel({ causes: causes.length || !notices.length ? causes : [{ title: '后台唤醒' }], started,
      tools: woken ? 0 : calls.length });
    return <span className="session-wake-label"><span>{title}</span><span>{state}</span><span>{rest}</span></span>;
  }

  const turns = layoutTurns(rows, { running, interrupted, runtimeModel, inWake: history.wake !== undefined });
  const nodes = turns.flatMap((turn, index) => {
    const anchor = turn.kind === 'flat' ? (isAnchor(turn.rows[0]) ? turn.rows[0] : undefined) : turn.anchor;
    // The reply still streaming comes last: it is the last turn's.
    const streaming = Boolean(streamed || replying) && index === turns.length - 1;
    const head = turn.head && <Fragment key={`head:${anchor?.key ?? 'start'}`}>{renderHead(turn.head.model, streaming)}</Fragment>;
    if (turn.kind === 'flat') {
      return [...renderRows(anchor ? [anchor] : []), head, ...renderRows(anchor ? turn.rows.slice(1) : turn.rows, turn)];
    }
    // A wake or a compaction re-keys it too: the reply shown of the round before is not counted in `messages`.
    const rounds = `${turn.woken ? `:${turn.woken}` : ''}${turn.compacted ? `:c${turn.compacted}` : ''}`;
    const id = `${foldKey}:${turn.anchor?.key ?? 'head'}:${turn.answered ? `answered:${turn.messages}${rounds}` : 'open'}`;
    const { final, shown, current, after, wake } = turn;
    const last = index === turns.length - 1;
    const line = wake && !wake.open && wake.rows.length > wake.shown.length ? wakeLine(wake.rows) : undefined;
    // The answer's thinking ends the fold, its text alone shows under it.
    const thought = final?.thinking && final.message
      ? renderMessage(answerView(final.message.value).thought, final.message.index, { switched: false, final: false }) : null;
    // A refused completion says why the ticket went on: folded, it shows where it came among those replies.
    const folded = (open: boolean) => [head, ...(open ? [] : renderRows(
      turn.process.filter(row => shown.includes(row) || (row.run && parseCheck(row.run.result))), { switched: turn.switchedFolded }))];
    return [
      ...(turn.anchor ? renderRows([turn.anchor]) : []),
      // Re-keyed when the answer arrives, as pi-web does: a turn first shown unanswered folds once it is answered, and
      // a turn a wake-up continued folds again under its new answer.
      // A page that starts inside a wake has only the wake's line.
      turn.process.length || final?.thinking || !wake ? <ProcessFold key={`process:${id}`} id={id} label={processLabel(turn)} defaultOpen={turn.open}
        reveal={reveal !== undefined && turn.process.some(row => row.run?.key === reveal)}
        // The head comes after the fold line and the open process, right over the answer, as pi-web's model label sits
        // over its reply.
        // Folded, the last reply of each earlier round shows after the head, then the round in progress or the
        // answer, and the calls after it of a turn that stopped on one; each shows its model when that is not the one
        // shown before it.
        after={open => [...folded(open),
          ...renderRows(current, { switched: open ? turn.switched : turn.switchedFolded }),
          ...(final ? renderRows([final, ...after], { final, switched: open ? turn.switched : turn.switchedFolded }) : [])]}>
        {renderRows(turn.process, turn)}
        {thought}
      </ProcessFold> : [...folded(false), ...renderRows(current), ...(final ? renderRows([final, ...after], { final, switched: turn.switchedFolded }) : [])],
      ...(wake && !line ? renderRows(wake.rows, turn) : []),
      ...(wake && line ? [<ProcessFold key={`wake:${last ? 'last' : id}`} id={`${foldKey}:wake:${wake.rows[0]!.key ?? wake.rows[0]!.run?.key}`}
        wake={wake.rows.length - wake.shown.length} label={line} defaultOpen={false}
        reveal={reveal !== undefined && wake.rows.some(row => row.run?.key === reveal)}
        after={open => open ? null : renderRows(wake.shown, { switched: turn.switchedFolded })}>
        {renderRows(wake.rows, turn)}
      </ProcessFold>] : []),
    ];
  });
  return <section className="session-tools" aria-label="工具活动">
    {nodes}
    {/* The at-work line stands at the bottom of the messages whenever the turn runs and waits for no answer. */}
    <WorkingLine activity={activity} working={working} waitingSince={waitingSince} call={runningCall(runs)} replying={speaking} />
  </section>;
});

/** The unfinished call the turn waits for, named as its card is (description first); several at once name the last
 * started one and count the rest. A call only seen by its progress, or one running in the background (a sub-agent that
 * outlives its call, replayed as a start and a snapshot, or a backgrounded command), is not one. */
export function runningCall(runs: ToolRuns): RunningCall | undefined {
  const running = Array.from(runs.current.values()).filter(run => run.status === 'running' && !run.ended && !run.unanchored
    && run.startedAt !== undefined && run.agent?.background !== true && run.args?.run_in_background !== true);
  if (!running.length) return;
  const last = running.reduce((a, b) => b.startedAt! >= a.startedAt! ? b : a);
  const action = toolAction(last.name, last.args);
  const tool = last.name.replace(/^mcp__.+?__/, '').toLowerCase();
  const work = tool === 'agent' || tool === 'task'
    ? `正在等子 Agent${action?.subject ? `：${action.subject}` : ''}`
    : action ? `正在${action.verb}${action.subject ? `：${action.subject}` : ''}`
    : `正在用 ${last.name}`;
  return { label: `${work}${running.length > 1 ? ` · 等 ${running.length} 项` : ''}`, startedAt: last.startedAt };
}
