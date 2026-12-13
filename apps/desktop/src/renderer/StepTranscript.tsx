import { useEffect, useId, useRef, useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import type { TranscriptEntry, TranscriptPage, TranscriptRead } from '../../../../packages/contract/src/index.ts';
import { whenShown } from '@polyforge/ui/kit/browser';
import { SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import './step-transcript.css';

/** Polling interval while a selected dispatch is still running. */
const pollMs = 3_000;
/** Polling interval while the step's process has not started yet. */
const waitMs = 10_000;

/**
 * One read of a step's timeline: by step and round, or (for a dispatch recorded without a round, polyforge#287's older
 * journal lines) by its spawn alone, in which case step and round are not sent.
 */
export type TranscriptQuery = { step: string; round?: number; spawn?: number; after: number };
/** Reads one work item's step-agent timeline (`pf watch <wi> --transcript`) through the workstation. */
export type TranscriptSource = {
  /** Identity of the work item the source reads. */
  key: string;
  read(query: TranscriptQuery, signal: AbortSignal): Promise<TranscriptRead>;
};

type View = {
  entries: TranscriptEntry[];
  page?: TranscriptPage;
  unavailable?: string;
  error?: string;
  loading: boolean;
  /** Read again until the step's process starts. */
  waiting?: boolean;
};
/** A dispatch choice: a round of the step, or one dispatch without a recorded round. */
type DispatchPick = { round: number; spawn?: never } | { spawn: number; round?: never };
const pickKey = (pick: DispatchPick) => pick.spawn !== undefined ? `spawn:${pick.spawn}` : `round:${pick.round}`;

const roleLabels = { user: '用户', assistant: 'Agent', tool: '工具', system: '系统' } as const;
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const running = (page: TranscriptPage | undefined) =>
  Boolean(page?.dispatches.some(row => row.running && page.selection.spawns.includes(row.spawn)));

/** A tool call's arguments: compact JSON from pf, shown indented when it parses. */
function pretty(input: string) {
  try { return JSON.stringify(JSON.parse(input), null, 2); } catch { return input; }
}

function Cut({ entry }: { entry: TranscriptEntry }) {
  if (!entry.truncated) return null;
  return <small className="step-transcript-cut">已截断{entry.fullChars ? ` · 原文 ${entry.fullChars.toLocaleString('zh-CN')} 字` : ''}</small>;
}

function When({ at }: { at?: string }) {
  return at ? <time dateTime={at} title={at}>{time.format(new Date(at))}</time> : null;
}

function Entry({ entry }: { entry: TranscriptEntry }) {
  const { kind, role, text = '', tool, input } = entry;
  if (kind === 'thinking' || kind === 'tool_call' || kind === 'tool_result') {
    const label = kind === 'thinking' ? '思考' : kind === 'tool_call' ? '工具调用' : '工具结果';
    const body = kind === 'tool_call' ? pretty(input ?? '') : text;
    return <li className="step-transcript-entry" data-kind={kind}>
      <details>
        <summary><span>{label}</span>{tool && <strong>{tool}</strong>}{entry.isError && <em>出错</em>}<When at={entry.at} /></summary>
        <div className="step-transcript-detail">
          {kind === 'thinking' ? <p>{body}</p> : <pre>{body || '（空）'}</pre>}
          <Cut entry={entry} />
        </div>
      </details>
    </li>;
  }
  if (kind === 'compaction') {
    return <li className="step-transcript-entry step-transcript-marker" data-kind={kind}>
      <span>上下文已压缩</span>{text && <p>{text}</p>}<Cut entry={entry} />
    </li>;
  }
  return <li className="step-transcript-entry" data-kind={kind} data-role={role}>
    <div className="step-transcript-head"><strong>{kind === 'error' ? '错误' : roleLabels[role]}</strong><When at={entry.at} /></div>
    {role === 'assistant' && kind === 'text' ? <SafeSessionMarkdown text={text} /> : <p>{text}</p>}
    <Cut entry={entry} />
  </li>;
}

/** A tool call with its result, when read, as one folded row (design step-agent-preview.js 「工具 name 已返回」). */
function ToolEntry({ call, result }: { call: TranscriptEntry; result?: TranscriptEntry }) {
  return <li className="step-transcript-entry" data-kind="tool">
    <details>
      <summary><span>工具</span>{call.tool && <strong>{call.tool}</strong>}
        {result?.isError ? <em>出错</em> : <small>{result ? '已返回' : '等待结果'}</small>}<When at={call.at} /></summary>
      <div className="step-transcript-detail">
        <small>输入</small><pre>{pretty(call.input ?? '') || '（空）'}</pre><Cut entry={call} />
        {result && <><small>结果</small><pre>{result.text || '（空）'}</pre><Cut entry={result} /></>}
      </div>
    </details>
  </li>;
}

/** The timeline's rows: a call and its result share a row; a result whose call is not loaded keeps its own. */
function timeline(entries: TranscriptEntry[]) {
  const id = (entry: TranscriptEntry) => entry.toolCallId === undefined ? undefined : `${entry.spawn}:${entry.toolCallId}`;
  const calls = new Set(entries.flatMap(entry => entry.kind === 'tool_call' ? [id(entry)] : []).filter(Boolean));
  const results = new Map(entries.flatMap(entry => entry.kind === 'tool_result' && id(entry) ? [[id(entry)!, entry] as const] : []));
  return entries.flatMap(entry => {
    const key = `${entry.spawn}:${entry.seq}`;
    const call = id(entry);
    if (entry.kind === 'tool_result' && call && calls.has(call)) return [];
    if (entry.kind === 'tool_call' && call) return [<ToolEntry key={key} call={entry} result={results.get(call)} />];
    return [<Entry key={key} entry={entry} />];
  });
}

/** The step's dispatch choices: its rounds, then each dispatch without a recorded round by its spawn. */
function choicesOf(page: TranscriptPage | undefined, step: string) {
  const rows = page?.dispatches.filter(row => row.step === step) ?? [];
  const rounds = [...new Set(rows.flatMap(row => row.round !== undefined ? [row.round] : []))].sort((a, b) => a - b);
  return [
    ...rows.filter(row => row.round === undefined).sort((a, b) => a.spawn - b.spawn)
      .map(row => ({ pick: { spawn: row.spawn } as DispatchPick, label: `未记录轮次 · 派发 #${row.spawn}` })),
    ...rounds.map(round => ({ pick: { round } as DispatchPick, label: `第 ${round} 轮` })),
  ];
}

/** What pf selected without a choice: its round, or the one dispatch it picked when that has no round. */
function selectedOf(page: TranscriptPage | undefined): DispatchPick | undefined {
  if (!page) return;
  if (page.selection.round !== undefined) return { round: page.selection.round };
  const [spawn, ...more] = page.selection.spawns;
  const row = page.dispatches.find(item => item.spawn === spawn);
  return !more.length && row && row.round === undefined ? { spawn } : undefined;
}

/**
 * The selected step's agent conversation: messages, thinking and tool calls in pf's order, thinking and tools
 * folded. Later pages load on request; while the step runs, new entries are read every three seconds. A step whose
 * process has not started (`startable`: it may still run) is read again until it does, then followed while it runs.
 */
export function StepTranscript({ source, step, startable = false }: { source: TranscriptSource; step: string; startable?: boolean }) {
  const id = useId();
  const [pick, setPick] = useState<DispatchPick>();
  const [view, setView] = useState<View>({ entries: [], loading: true });
  const next = useRef<() => void>(() => undefined);
  const follow = useRef<() => void>(() => undefined);
  const awaiting = useRef(startable);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let busy = false;
    let entries: TranscriptEntry[] = [];
    let after = 0;
    let page: TranscriptPage | undefined;
    // pf's resolved selection; `seq` counts within it, so another round restarts the cursor.
    let basis: string | undefined;
    // The dispatches selected at the first read; a new one, or a running one, means the step's process has started.
    let initial: ReadonlySet<number> | undefined;
    let started = false;
    setView({ entries, loading: true });
    // The next read once `ms` passed, deferred while the page is hidden (poll.ts).
    const schedule = (ms: number) => { timer = window.setTimeout(() => { timer = undefined; whenShown(() => void load(), controller.signal); }, ms); };
    async function load() {
      if (busy || controller.signal.aborted) return;
      busy = true;
      window.clearTimeout(timer);
      timer = undefined;
      setView(current => ({ ...current, loading: true, error: undefined }));
      try {
        const read = await source.read({ step, ...pick, after }, controller.signal);
        if (controller.signal.aborted) return;
        if (read.unavailable !== undefined) {
          setView({ entries, page, unavailable: read.unavailable, loading: false });
          return;
        }
        const resolved = JSON.stringify([read.page.selection.round, read.page.selection.spawn]);
        if (basis !== undefined && basis !== resolved && after > 0) {
          // pf moved its own selection to another round while this view followed the step: read that one from its start.
          basis = undefined;
          entries = [];
          after = 0;
          schedule(0);
          return;
        }
        basis = resolved;
        page = read.page;
        entries = [...entries, ...page.entries.filter(entry => entry.seq > after)];
        after = Math.max(after, page.nextAfter);
        initial ??= new Set(page.selection.spawns);
        const known = initial;
        if (running(page) || page.selection.spawns.some(spawn => !known.has(spawn))) started = true;
        // Only pf's own selection follows a step that has yet to start; a chosen dispatch is already recorded.
        const waiting = !running(page) && !started && !pick && awaiting.current;
        setView({ entries, page, loading: false, waiting });
        if (running(page)) schedule(pollMs);
        else if (waiting) schedule(waitMs);
      } catch (error) {
        if (!controller.signal.aborted) setView(current => ({ ...current, error: errorText(error), loading: false }));
      } finally {
        busy = false;
      }
    }
    next.current = () => void load();
    // The step may run again: wait for its next process from the current dispatches on.
    follow.current = () => {
      if (pick) return;
      started = false;
      initial = undefined;
      if (timer === undefined) void load();
    };
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [source, step, pick]);

  useEffect(() => {
    // The step became startable after the first read (a refreshed detail): read it again and follow it.
    const was = awaiting.current;
    awaiting.current = startable;
    if (startable && !was) follow.current();
  }, [startable]);

  const { entries, page, unavailable, error, loading, waiting } = view;
  const choices = choicesOf(page, step);
  const selected = pick ?? selectedOf(page);
  const live = running(page);
  return <section className="step-transcript" aria-labelledby={`${id}-title`} data-live={live || undefined}>
    <header>
      <span id={`${id}-title`}>Agent 对话</span>
      {choices.length > 1 && <select aria-label="轮次" value={selected ? pickKey(selected) : ''}
        onChange={event => setPick(choices.find(choice => pickKey(choice.pick) === event.target.value)?.pick)}>
        {choices.map(choice => <option key={pickKey(choice.pick)} value={pickKey(choice.pick)}>{choice.label}</option>)}
      </select>}
      {live ? <small className="step-transcript-live" role="status">运行中 · 自动刷新</small>
        : waiting && !error && <small className="step-transcript-live" role="status">等待步骤开始 · 自动刷新</small>}
    </header>
    {unavailable !== undefined ? <p className="step-transcript-note" role="status">{unavailable}</p> : <>
      {entries.length > 0 && <ol className="step-transcript-list" aria-label="对话记录">
        {timeline(entries)}
      </ol>}
      {error ? <div className="step-transcript-note"><ErrorDetail detail={error}>无法读取步骤对话。</ErrorDetail>
        <Button size="small" disabled={loading} onClick={() => next.current()}>重试</Button></div>
        : !page ? <p className="step-transcript-note" role="status">正在读取步骤对话…</p>
          : !entries.length ? <p className="step-transcript-note">{page.dispatches.length ? '暂无对话记录' : '暂无步骤记录'}</p>
            : null}
      {page?.more && !error && <Button size="small" className="step-transcript-more" disabled={loading}
        onClick={() => next.current()}>{loading ? '正在加载…' : '加载更多'}</Button>}
    </>}
  </section>;
}
