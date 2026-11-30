import { memo } from 'react';
import type { ReactNode } from 'react';
import type { History, Message, SubagentRun, ToolArgs, ToolDiff, ToolEvent } from '../shared/contract.ts';
import { SessionIcon } from './SessionIcon.tsx';
import './session-tools.css';

type ToolRun = {
  key: string;
  name: string;
  status: 'running' | 'success' | 'error' | 'unknown';
  partial?: string;
  result?: string;
  ended?: true;
  args?: ToolArgs;
  diff?: ToolDiff;
  agent?: SubagentRun;
};

type ToolRuns = {
  turn: number;
  finished: boolean;
  /** A live stream reports a running turn, so running calls and sub-agents can still report their end. */
  live: boolean;
  previous: ToolRun[];
  current: ReadonlyMap<string, ToolRun>;
};

export const emptyToolRuns: ToolRuns = { turn: 0, finished: false, live: false, previous: [], current: new Map() };

type ToolAction = ToolEvent | { type: 'turn-start' | 'turn-end' | 'stream-gap' | 'stream-running' };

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
  let run: ToolRun = existing ?? { key: toolKey ?? `${state.turn}:${toolCallId}`, name: toolName, status: initialStatus };
  if (phase === 'start') {
    if (action.args) run = { ...run, args: action.args };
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
      args: run.args ?? action.args, diff: run.diff ?? action.diff,
    };
  }
  return { ...state, current: new Map(state.current).set(id, run) };
}

const statusLabel = { running: '运行中', success: '已完成', error: '失败', unknown: '结果未知' };
const agentLabel = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' };
const agentState = { running: 'running', completed: 'success', failed: 'error', stopped: 'unknown' } as const;
const stepLabel = { running: '运行中', success: '已完成', error: '失败', unknown: '结果未知' };
const planLabel = { completed: '已完成', in_progress: '进行中', pending: '排队中' };
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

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
export function toolTitle(name: string, args?: ToolArgs): string {
  const path = argText(args, 'file_path', 'path', 'notebook_path');
  const action = (verb: string, subject?: string) => subject ? `${verb} ${oneLine(subject)}` : undefined;
  let title: string | undefined;
  switch (name.replace(/^mcp__.+?__/, '').toLowerCase()) {
    case 'read': case 'workspace_read': title = action('读取', path); break;
    case 'write': case 'workspace_write': title = action('写入', path); break;
    case 'edit': case 'multiedit': case 'notebookedit': title = action('编辑', path); break;
    case 'bash': case 'powershell': title = action('运行', argText(args, 'command')); break;
    case 'grep': title = action('搜索', argText(args, 'pattern')); break;
    case 'glob': case 'find': title = action('查找', argText(args, 'pattern') ?? path); break;
    case 'ls': case 'workspace_list': title = action('列出', path); break;
    case 'webfetch': title = action('获取', argText(args, 'url')); break;
    case 'websearch': title = action('搜索网页', argText(args, 'query')); break;
    case 'agent': case 'task': title = action('子 Agent ·', argText(args, 'description')); break;
    case 'todowrite': title = '更新计划任务'; break;
  }
  return title ?? name;
}

type PlanItem = { text: string; status: keyof typeof planLabel };

function planItems(run: ToolRun): PlanItem[] | undefined {
  const todos = run.args?.todos;
  if (run.name !== 'TodoWrite' || run.status === 'error' || !Array.isArray(todos)) return;
  const items = todos.flatMap((item): PlanItem[] => isObject(item) && typeof item.content === 'string'
    ? [{ text: item.content, status: item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending' }]
    : []);
  return items.length ? items : undefined;
}

const localIcons = { check: 'M4 12.5 9 17.5 20 6.5', file: 'M6 3h8l4 4v14H6zm8 0v4h4M9 13h6m-6 4h4' };

function LocalIcon({ name }: { name: keyof typeof localIcons }) {
  return <svg className="session-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={localIcons[name]} /></svg>;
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

function DiffView({ patch }: { patch: string }) {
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
    } else if (before <= 0 && after <= 0) change = 'meta';
    else if (line.startsWith('+')) {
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
  if (!output) return <p>{run.result === '' ? '结果没有可显示的文本。' : '未收到可显示的输出。'}</p>;
  const label = run.result === undefined ? '最近进度' : '工具结果';
  return <><p>{label}</p><ToolOutput output={output} label={label} /></>;
}

function PlanCard({ run, items, open }: { run: ToolRun; items: PlanItem[]; open: boolean }) {
  const done = items.filter(item => item.status === 'completed').length;
  return <details className="session-tool" data-kind="plan" data-state={run.status} open={open}>
    <summary>
      <span className="session-tool-label"><LocalIcon name="check" /><span>计划任务</span></span>
      <span className="session-tool-count">{done} / {items.length} 已完成</span>
      {run.status !== 'success' && <span className="session-tool-status">{statusLabel[run.status]}</span>}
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
  const description = argText(run.args, 'description');
  const kind = argText(run.args, 'subagent_type');
  const prompt = argText(run.args, 'prompt');
  // `settled`: the live turn does not report on this call, so a running sub-agent can no longer report how it ended.
  const unconfirmed = agent.status === 'running' && (settled || run.status === 'unknown');
  return <details className="session-tool" data-kind="agent" data-state={unconfirmed ? 'unknown' : agentState[agent.status]}>
    <summary>
      <span className="session-tool-label"><SessionIcon name="spark" /><span>{description ? oneLine(description) : run.name}</span></span>
      {agent.toolCount > 0 && <span className="session-tool-preview">工具调用 {agent.toolCount} 次</span>}
      <span className="session-tool-status">{unconfirmed ? '结果未知' : agentLabel[agent.status]}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      {(kind || prompt) && <p>{kind && <code>{kind}</code>}{kind && prompt && ' · '}{prompt && oneLine(prompt, 240)}</p>}
      {agent.tools.length > 0 && <>
        <p>工具调用 {agent.toolCount} 次{agent.toolCount > agent.tools.length ? `，显示最近 ${agent.tools.length} 次` : ''}</p>
        <ol className="session-tool-steps">{agent.tools.map((tool, index) => {
          // A call still running when its agent ended or went silent has no reported outcome.
          const state = tool.status === 'running' && (agent.status !== 'running' || unconfirmed) ? 'unknown' : tool.status;
          return <li key={index} data-state={state}>
            <span title={tool.name}>{toolTitle(tool.name, tool.args)}</span><span className="session-tool-pill">{stepLabel[state]}</span>
          </li>;
        })}</ol>
      </>}
      {agent.result && <><p>{agent.status === 'running' ? '最新输出' : '结果摘要'}</p>
        <pre tabIndex={0} aria-label="子 Agent 结果">{agent.result}</pre></>}
      {(run.result ?? run.partial) && <ResultBlock run={run} />}
    </div>
  </details>;
}

const diffArguments = ['old_string', 'new_string', 'edits', 'content', 'text'];

function EditCard({ run }: { run: ToolRun }) {
  const diff = run.diff!;
  const path = argText(run.args, 'file_path', 'path', 'notebook_path');
  // A whole-file write reports no removed count: the content it replaced, if any, is unknown.
  const written = diff.removed === undefined;
  return <details className="session-tool" data-kind="edit" data-state={run.status}>
    <summary>
      <span className="session-tool-label"><LocalIcon name="file" /><span>{written ? '写入文件' : '文件编辑'}{path && <> · <span className="session-tool-path">{path}</span></>}</span></span>
      {written ? <span className="session-tool-delta">写入 {diff.added} 行</span>
        : <span className="session-tool-delta" aria-label={`新增 ${diff.added} 行，删除 ${diff.removed} 行`}>
          <span data-change="add">+{diff.added}</span> <span data-change="remove">−{diff.removed}</span>
        </span>}
      <span className="session-tool-status">{statusLabel[run.status]}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      <DiffView patch={diff.patch} />
      {run.args && <ToolArguments args={run.args} omit={['file_path', 'path', 'notebook_path', ...diffArguments]} />}
      <ResultBlock run={run} />
    </div>
  </details>;
}

const ToolCard = memo(function ToolCard({ run, inline, settled, open }: { run: ToolRun; inline: boolean; settled: boolean; open: boolean }) {
  const plan = planItems(run);
  if (plan) return <PlanCard run={run} items={plan} open={open} />;
  if (run.agent) return <AgentCard run={run} settled={settled} />;
  if (run.diff) return <EditCard run={run} />;
  const output = run.result ?? run.partial;
  const preview = output?.trim().split('\n', 1)[0];
  const title = toolTitle(run.name, run.args);
  return <details className="session-tool" data-state={run.status} data-inline={inline || undefined}>
    <summary>
      <span className="session-tool-label">
        <SessionIcon name="terminal" />
        <span title={run.name}>{title !== run.name ? title : inline ? run.name : `工具调用 · ${run.name}`}</span>
      </span>
      {preview && <span className="session-tool-preview" aria-hidden="true">{preview}</span>}
      <span className="session-tool-status">{statusLabel[run.status]}</span>
      {!inline && <SessionIcon name="down" />}
    </summary>
    <div className="session-tool-body">
      {title !== run.name && <p className="session-tool-name">工具 <code>{run.name}</code></p>}
      {run.args && <ToolArguments args={run.args} />}
      <ResultBlock run={run} />
    </div>
  </details>;
});

const richCard = (run: ToolRun) => Boolean(run.agent || run.diff || planItems(run));

export function SessionTools({ runs, history, live, renderMessage, streamed }: {
  runs: ToolRuns;
  history: History;
  live: Message[];
  renderMessage: (message: Message, index: number) => ReactNode;
  streamed?: ReactNode;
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
    if (!saved?.ended) cards.set(run.key, { ...run, args: run.args ?? saved?.args, agent: run.agent ?? saved?.agent });
    else if (run.result !== undefined || run.partial !== undefined || run.agent) {
      // A live sub-agent snapshot is newer than the saved one.
      cards.set(run.key, { ...saved, result: run.result ?? saved.result, partial: run.partial, agent: run.agent ?? saved.agent });
    }
  }

  // Interleave positioned tools with history without moving text that has no entry ID.
  const rows: { node: ReactNode; run?: ToolRun; role?: Message['role'] }[] = [];
  const positioned = Array.from(cards.values()).filter(run => firstToolEntry.has(run.key))
    .sort((a, b) => firstToolEntry.get(a.key)! - firstToolEntry.get(b.key)!);
  let next = 0;
  history.messages.forEach((message, index) => {
    const position = message.entryId ? positions.get(message.entryId) : undefined;
    while (position !== undefined && next < positioned.length && firstToolEntry.get(positioned[next].key)! < position) {
      rows.push({ node: null, run: positioned[next++] });
    }
    rows.push({ node: renderMessage(message, index), role: message.role });
  });
  for (const run of positioned.slice(next)) rows.push({ node: null, run });
  live.forEach((message, index) => rows.push({ node: renderMessage(message, history.messages.length + index), role: message.role }));
  if (streamed) rows.push({ node: streamed, role: 'assistant' });
  for (const run of cards.values()) {
    if (!firstToolEntry.has(run.key)) rows.push({ node: null, run });
  }

  // The workstation reports sub-agents only for calls of the turn in progress. A sub-agent saved as running
  // that the live turn has not reported on, such as a background one from an earlier turn, cannot report its end.
  const reporting = new Set(runs.live ? Array.from(runs.current.values(), run => run.key) : []);
  const latestPlan = rows.findLast(row => row.run && planItems(row.run))?.run?.key;
  const card = (run: ToolRun, inline: boolean) =>
    <ToolCard key={`tool:${run.key}`} run={run} inline={inline} settled={!reporting.has(run.key)} open={run.key === latestPlan} />;
  const nodes: ReactNode[] = [];
  for (let index = 0; index < rows.length; index++) {
    const { node, run } = rows[index];
    if (!run) {
      nodes.push(node);
    } else if (run.agent) {
      // Consecutive sub-agents form one group, as one turn usually starts them together.
      const group: ToolRun[] = [];
      for (; rows[index]?.run?.agent; index++) group.push(rows[index].run!);
      index--;
      nodes.push(<section key={`agents:${group[0].key}`} className="session-tool-group" aria-label="子 Agent">
        <h3>子 Agent</h3>
        {group.map(item => card(item, false))}
      </section>);
    } else {
      const inline = !richCard(run) && firstToolEntry.has(run.key) && rows[index - 1]?.role === 'assistant' && !rows[index + 1]?.run;
      nodes.push(card(run, inline));
    }
  }

  return <section className="session-tools" aria-label="工具活动">{nodes}</section>;
}
