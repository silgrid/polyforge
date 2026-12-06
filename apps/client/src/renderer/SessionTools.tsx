import { createContext, Fragment, memo, useContext, useId, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { ModelRef, SubagentRun, SubagentWorktree, ToolArgs, ToolDiff } from '@polyforge/shared';
import type { History, HistoryImage, HistoryNotice, Message, ToolEvent } from '../shared/contract.ts';
import { HistoryImages } from './HistoryImages.tsx';
import { isRecord } from '../shared/wire.ts';
import { SessionIcon } from './SessionIcon.tsx';
import { WorkingLine } from './TurnActivity.tsx';
import type { TurnActivity } from './TurnActivity.tsx';
import { CardWorktree } from './SubagentWorktree.tsx';
import { isAnchor, layoutTurns, processLabel } from './session-turns.ts';
import './session-tools.css';

export type ToolRun = {
  key: string;
  name: string;
  status: 'running' | 'success' | 'error' | 'unknown';
  partial?: string;
  result?: string;
  ended?: true;
  args?: ToolArgs;
  diff?: ToolDiff;
  agent?: SubagentRun;
  /** An isolated Pi sub-agent's worktree, named by the call's end (SubagentWorktree.tsx). */
  worktree?: SubagentWorktree;
  /** The pictures of its result the host kept (history-images.ts). */
  images?: HistoryImage[];
  /** When this page saw the call start (epoch ms); unknown for one picked up after a reconnect. */
  startedAt?: number;
  /** Where the call's first report came among this page's live messages and calls (SessionView's arrival count). */
  seq?: number;
};

type ToolRuns = {
  turn: number;
  finished: boolean;
  /** A live stream reports a running turn, so running calls and sub-agents can still report their end. */
  live: boolean;
  previous: ToolRun[];
  current: ReadonlyMap<string, ToolRun>;
};

/**
 * A page's own card for some calls (the workflow editor's patch cards, workflow-patch.tsx): a node replaces the regular
 * card, undefined keeps it. Without a provider — every other page — each call keeps the regular card.
 */
export type ToolCardRender = (run: ToolRun) => ReactNode | undefined;
export const ToolCardContext = createContext<ToolCardRender | undefined>(undefined);
/** Opens a sub-agent card's detail panel (SessionView): one whose runtime named it (`agent.agentId`) offers 「查看详情」. */
export const AgentDetailContext = createContext<((run: ToolRun) => void) | undefined>(undefined);

export const emptyToolRuns: ToolRuns = { turn: 0, finished: false, live: false, previous: [], current: new Map() };

/** `seenAt`: when the page received the event, for a call's start; `seq`: its place in the page's arrival order. */
type ToolAction = (ToolEvent & { seenAt?: number; seq?: number }) | { type: 'turn-start' | 'turn-end' | 'stream-gap' | 'stream-running' }
  | { type: 'history'; keys: ReadonlySet<string> };

function markUnknown(run: ToolRun): ToolRun {
  return run.status === 'running' ? { ...run, status: 'unknown' } : run;
}

export function reduceToolRuns(state: ToolRuns, action: ToolAction): ToolRuns {
  if (action.type === 'turn-start' || (action.type === 'stream-running' && state.finished)) {
    return {
      turn: state.turn + 1,
      finished: false,
      live: true,
      previous: [...state.previous, ...Array.from(state.current.values(), markUnknown)],
      current: new Map(),
    };
  }
  if (action.type === 'stream-running') return state.live ? state : { ...state, live: true };
  if (action.type === 'history') {
    // The history was read again: a call of an earlier turn it does not hold lies before what the page shows (the read
    // is its tail), and a refreshed page would not show it either. Only a call still running stays, to report its end.
    const previous = state.previous.filter(run => action.keys.has(run.key) || run.status === 'running' || run.agent?.status === 'running');
    return previous.length === state.previous.length ? state : { ...state, previous };
  }
  if (action.type === 'turn-end' || action.type === 'stream-gap') {
    const finished = state.finished || action.type === 'turn-end';
    const active = [...state.current].filter(([, run]) => run.status === 'running');
    if (!active.length) return state.finished === finished && !state.live ? state : { ...state, finished, live: false };
    const current = new Map(state.current);
    for (const [id, run] of active) current.set(id, markUnknown(run));
    return { ...state, finished, live: false, current };
  }
  if (action.type !== 'tool') return state;

  const { toolCallId, toolName, toolKey, phase } = action;
  const id = toolKey ?? toolCallId;
  const existing = state.current.get(id);
  // A background sub-agent keeps reporting after its call ended.
  if (existing && (existing.name !== toolName || phase === 'start' || (existing.ended && phase !== 'end' && phase !== 'agent'))) return state;
  const initialStatus = state.finished ? 'unknown' : 'running';
  let run: ToolRun = existing ?? { key: toolKey ?? `${state.turn}:${toolCallId}`, name: toolName, status: initialStatus,
    ...(action.seq !== undefined ? { seq: action.seq } : {}) };
  if (phase === 'start') {
    if (action.args) run = { ...run, args: action.args };
    // The host's start time, else when this page saw the start.
    const startedAt = action.startedAt ?? action.seenAt;
    if (startedAt !== undefined && run.startedAt === undefined) run = { ...run, startedAt };
  } else if (phase === 'update') {
    // Pi sends cumulative snapshots. A fresh update after reconnect proves the call is active again.
    const partial = action.output ?? run.partial;
    if (existing && run.partial === partial && run.status === initialStatus) return state;
    run = { ...run, partial, status: initialStatus };
  } else if (phase === 'agent') {
    run = { ...run, agent: action.agent };
  } else {
    const status = run.status === 'success' || run.status === 'error' ? run.status
      : action.isError === undefined ? 'unknown' : action.isError ? 'error' : 'success';
    const result = run.result ?? action.output;
    if (run.ended && status === run.status && result === run.result) return state;
    run = {
      ...run, ended: true, status, result, partial: result === undefined ? run.partial : undefined,
      args: run.args ?? action.args, diff: run.diff ?? action.diff, worktree: run.worktree ?? action.worktree,
      images: run.images ?? action.images,
    };
  }
  return { ...state, current: new Map(state.current).set(id, run) };
}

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
    case 'bash': case 'powershell': return action('运行', argText(args, 'command'));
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
  // `settled`: the live turn does not report on this call, so a running sub-agent can no longer report how it ended.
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
            <span title={tool.name}>{toolTitle(tool.name, tool.args)}</span><span className="session-tool-pill">{toolStateLabel[state]}</span>
          </li>;
        })}</ol>
      </>}
      {agent.result && <><p>{agent.status === 'running' ? '最新输出' : '结果摘要'}</p>
        <pre tabIndex={0} aria-label="子 Agent 结果">{agent.result}</pre></>}
      {/* The call's own result repeats the agent's, or is a background launch's receipt; a failure still shows. */}
      {(run.result ?? run.partial) && (run.status === 'error' || (!agent.result && run.args?.run_in_background !== true)) && <ResultBlock run={run} />}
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

const ToolCard = memo(function ToolCard({ run, inline, settled, open }: { run: ToolRun; inline: boolean; settled: boolean; open: boolean }) {
  const own = useContext(ToolCardContext)?.(run);
  if (own) return own;
  const plan = planItems(run);
  if (plan) return <PlanCard run={run} items={plan} open={open} />;
  if (run.agent) return <AgentCard run={run} settled={settled} />;
  if (run.diff) return <EditCard run={run} />;
  const output = run.result ?? run.partial;
  const preview = output?.trim().split('\n', 1)[0];
  const action = toolAction(run.name, run.args);
  const title = toolTitle(run.name, run.args);
  // pi-web's card head: what the call does in the card's tone, then what it does it to in the preview's type.
  return <details className="session-tool" data-tool-key={run.key} data-state={run.status} data-inline={inline || undefined}>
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
});

const richCard = (run: ToolRun) => Boolean(run.agent || run.diff || planItems(run));

// Opened or closed by hand, a fold keeps that across the remount a tab switch causes (as SessionView's reading
// positions do): keyed by connection, session, the turn's anchor and whether the turn was answered — with how many
// replies its process holds and how many wakes it had, which a wake-up's new answer raises and the history's copy of a
// live reply keeps.
const foldStates = new Map<string, boolean>();

/** A finished turn's process under one line (pi-web ProcessDetailsGroup); folded, its rows are not mounted. */
function ProcessFold({ id, label, defaultOpen, reveal, children, after }: {
  id: string; label: string; defaultOpen: boolean;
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
  return <><div className="session-process" data-open={open || undefined}>
    <button type="button" className="session-process-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined}
      title={open ? '收起过程' : '展开过程'} onClick={() => {
        foldStates.set(id, !open);
        setOpen(!open);
      }}>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true"><polyline points="4 2.5 7.5 6 4 9.5" /></svg>
      <span><span className="session-sr-only">过程详情：</span>{label}</span>
    </button>
    {open && <div id={bodyId} className="session-process-body">{children}</div>}
  </div>{after(open)}</>;
}

/** A row of the transcript: a message (rendered once its turn says whether it shows its model), a call, or a node. */
type Row = {
  node?: ReactNode; message?: { value: Message; index: number }; run?: ToolRun; role?: Message['role'] | 'notice'; key?: string;
  active?: boolean; timestamp?: number; tool?: boolean; model?: ModelRef; compaction?: boolean;
};

/**
 * How a reply reads in its turn: `switched` when it shows the model that wrote it, which differs from the one before it;
 * `final` when it is the answer of a turn that ended, which alone keeps its actions row under it.
 */
export type MessageLook = { switched: boolean; final: boolean };

const noticeSource = { background_task: '后台任务', subagent: '子 Agent', compaction: '上下文' };

/**
 * Background work that ended and woke the agent: a line in the turn it continues, where the wake-up came. A compaction
 * of the context reads the same way, and starts a round as a wake does (session-turns.ts).
 */
function NoticeRow({ notice }: { notice: HistoryNotice }) {
  return <p className="session-notice-row" data-source={notice.source}>
    <SessionIcon name={notice.source === 'subagent' ? 'spark' : notice.source === 'compaction' ? 'flow' : 'terminal'} />
    <span><span className="session-sr-only">{noticeSource[notice.source]}：</span>{notice.text}</span>
  </p>;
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

export function SessionTools({ runs, history, live, arrivals, renderMessage, renderHead, streamed, runtimeModel, working = false, activity,
  running = false, interrupted = false, foldKey = '', reveal, background }: {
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
  /** The model the runtime runs with: it heads the turn in progress until a reply records its own. */
  runtimeModel?: ModelRef;
  /** The turn in progress has nothing streaming and no call of its own running: a line says it is at work. */
  working?: boolean;
  /** What the turn's reply is at while it shows no text (thinking, a call's arguments): the at-work line names it. */
  activity?: TurnActivity;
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

  // The workstation reports sub-agents for calls of the turn in progress, and background ones while their runtime reports
  // them running. Any other sub-agent saved as running cannot report its end.
  const reporting = new Set([...runs.live ? Array.from(runs.current.values(), run => run.key) : [], ...background ?? []]);
  const toolRow = (run: ToolRun): Row => ({ run, tool: true, active: run.agent?.status === 'running' && reporting.has(run.key) });
  const messageRow = (message: Message, index: number): Row => ({
    message: { value: message, index }, role: message.role, timestamp: message.timestamp, key: message.entryId ?? `index-${index}`,
    ...(message.model ? { model: { id: message.model, ...(message.provider ? { provider: message.provider } : {}) } } : {}),
  });

  // Interleave positioned tools and notices with history without moving text that has no entry ID.
  const rows: Row[] = [];
  const positioned = [
    ...Array.from(cards.values()).filter(run => firstToolEntry.has(run.key)).map(run => ({ at: firstToolEntry.get(run.key)!, row: toolRow(run) })),
    ...(history.notices ?? []).flatMap(notice => {
      const at = positions.get(notice.entryId);
      return at === undefined ? [] : [{ at, row: {
        node: <NoticeRow key={`notice:${notice.entryId}`} notice={notice} />, role: 'notice' as const, key: notice.entryId, timestamp: notice.timestamp,
        ...(notice.source === 'compaction' ? { compaction: true } : {}),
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
  const pending = [
    ...live.map((message, index) => ({ seq: arrivals?.get(message) ?? unknown, row: messageRow(message, history.messages.length + index) })),
    ...Array.from(cards.values()).filter(run => !firstToolEntry.has(run.key)).map(run => ({ seq: run.seq ?? unknown, row: toolRow(run) })),
  ].sort((a, b) => a.seq - b.seq);
  for (const { row } of pending) rows.push(row);
  if (streamed) rows.push({ node: streamed, role: 'assistant' });

  const latestPlan = rows.findLast(row => row.run && planItems(row.run))?.run?.key;
  const card = (run: ToolRun, inline: boolean) =>
    <ToolCard key={`tool:${run.key}`} run={run} inline={inline} settled={!reporting.has(run.key)} open={run.key === latestPlan} />;
  function renderRows(list: Row[], { switched, final }: { switched?: ReadonlySet<Row>; final?: Row } = {}) {
    const nodes: ReactNode[] = [];
    for (let index = 0; index < list.length; index++) {
      const row = list[index];
      const { node, run, message } = row;
      if (message) {
        nodes.push(renderMessage(message.value, message.index, { switched: Boolean(switched?.has(row)), final: row === final }));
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
        const inline = !richCard(run) && firstToolEntry.has(run.key) && list[index - 1]?.role === 'assistant' && !list[index + 1]?.run;
        nodes.push(card(run, inline));
      }
    }
    return nodes;
  }

  const turns = layoutTurns(rows, { running, interrupted, runtimeModel });
  const nodes = turns.flatMap((turn, index) => {
    const anchor = turn.kind === 'flat' ? (isAnchor(turn.rows[0]) ? turn.rows[0] : undefined) : turn.anchor;
    // The reply still streaming comes last: it is the last turn's.
    const streaming = Boolean(streamed) && index === turns.length - 1;
    const head = turn.head && <Fragment key={`head:${anchor?.key ?? 'start'}`}>{renderHead(turn.head.model, streaming)}</Fragment>;
    if (turn.kind === 'flat') {
      return [...renderRows(anchor ? [anchor] : []), head, ...renderRows(anchor ? turn.rows.slice(1) : turn.rows, turn)];
    }
    // A wake re-keys it too (#328: the reply shown of the round before is not counted in `messages`).
    const id = `${foldKey}:${turn.anchor?.key ?? 'head'}:${turn.answered ? `answered:${turn.messages}${turn.woken ? `:${turn.woken}` : ''}` : 'open'}`;
    const { final, shown, current } = turn;
    return [
      ...(turn.anchor ? renderRows([turn.anchor]) : []),
      // Re-keyed when the answer arrives, as pi-web does: a turn first shown unanswered folds once it is answered, and
      // a turn a wake-up continued folds again under its new answer.
      <ProcessFold key={`process:${id}`} id={id} label={processLabel(turn)} defaultOpen={turn.open}
        reveal={reveal !== undefined && turn.process.some(row => row.run?.key === reveal)}
        // The head comes after the fold line and the open process, right over the answer, as pi-web's model label sits
        // over its reply (owner 2026-12-03).
        // Folded, the last reply of each earlier round shows after the head (#328), then the round in progress or the
        // answer; each shows its model when that is not the one shown before it.
        after={open => [...renderRows(turn.outside), head,
          ...(open ? [] : renderRows(shown, { switched: turn.switchedFolded })),
          ...renderRows(current, { switched: open ? turn.switched : turn.switchedFolded }),
          ...(final ? renderRows([final], { final, switched: open ? turn.switched : turn.switchedFolded }) : [])]}>
        {renderRows(turn.process, turn)}
      </ProcessFold>,
    ];
  });
  return <section className="session-tools" aria-label="工具活动">
    {nodes}
    {/* The at-work line continues the turn under its head, or stands for the reply to come. */}
    <WorkingLine activity={activity} working={working} />
  </section>;
}
