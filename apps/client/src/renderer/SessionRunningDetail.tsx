import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { CommandOutcomeUnknown, errorText } from '../shared/contract.ts';
import type { BackgroundOutput, BackgroundTask, BackgroundTranscript, ToolArgs, Transport } from '../shared/contract.ts';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { SessionIcon } from './SessionIcon.tsx';
import { agentLabel, toolStateLabel, toolTitle } from './SessionTools.tsx';
import { elapsed, fullLog, logLimit, mergeLog } from './session-running.ts';
import type { LogRange } from './session-running.ts';
import { continueMarkdownLists } from './markdown-list-continuation.ts';
import { usePhone } from './mobile-shell.ts';
import { call } from './transport.ts';
import { WorktreePanel } from './SubagentWorktree.tsx';
import './session-running-detail.css';

// pi-web's cadence: an open task's log every 2 s while it runs, and once more after it ends; a sub-agent's session every 3 s.
const outputPollMs = 2_000;
const transcriptPollMs = 3_000;
const bytes = (count: number) => count < 1024 ? `${count} B` : count < 1024 * 1024 ? `${(count / 1024).toFixed(1)} KiB`
  : `${(count / 1024 / 1024).toFixed(1)} MiB`;

/** Reads `read` now, every `everyMs` while `running`, and once more when it stops running. */
function usePoll<T>(read: () => Promise<T>, running: boolean, everyMs: number, apply: (value: T) => void) {
  const [error, setError] = useState('');
  const latest = useRef({ read, apply });
  useLayoutEffect(() => { latest.current = { read, apply }; });
  useEffect(() => {
    let live = true;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const value = await latest.current.read();
        if (live) {
          latest.current.apply(value);
          setError('');
        }
      } catch (failure) {
        if (live) setError(errorText(failure));
      } finally { busy = false; }
    };
    void load();
    const timer = running ? setInterval(() => void load(), everyMs) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [running, everyMs]);
  return error;
}

/** A scroll box that stays at its end while the reader is there, and keeps its place when text is added above. */
function useFollow<T>(content: T) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const fromEnd = useRef<number>(undefined);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    if (fromEnd.current !== undefined) element.scrollTop = element.scrollHeight - fromEnd.current;
    else if (follow.current) element.scrollTop = element.scrollHeight;
    fromEnd.current = undefined;
  }, [content]);
  return {
    box,
    onScroll() {
      const element = box.current;
      if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    },
    /** Before text is added above: keep what the reader sees where it is. */
    hold() {
      const element = box.current;
      if (element) fromEnd.current = element.scrollHeight - element.scrollTop;
    },
  };
}

/** A task's log: the tail, re-read while it runs; scrolling to the top (or 「加载更早日志」) reads the bytes before. */
function TaskLog({ read, running }: { read: (before?: number) => Promise<BackgroundOutput>; running: boolean }) {
  const [log, setLog] = useState<LogRange>();
  const [back, setBack] = useState<'idle' | 'loading' | 'unsupported'>('idle');
  const [backError, setBackError] = useState('');
  const paging = useRef(false);
  const error = usePoll(() => read(), running, outputPollMs, (next: BackgroundOutput) => setLog(range => mergeLog(range, next)));
  const view = useFollow(log);
  const full = Boolean(log && fullLog(log));

  async function earlier() {
    if (!log || log.start === 0 || paging.current || back === 'unsupported' || full) return;
    const before = log.start;
    paging.current = true;
    setBack('loading');
    try {
      const chunk = await read(before);
      // A host that serves only the tail answers with it: no scrolling back there.
      if (chunk.endByte !== before) return setBack('unsupported');
      view.hold();
      setLog(range => range?.start === before ? mergeLog(range, chunk) : range);
      setBackError('');
      setBack('idle');
    } catch (failure) {
      setBackError(errorText(failure));
      setBack('idle');
    } finally { paging.current = false; }
  }

  return <div className="session-running-detail-scroll" ref={view.box} tabIndex={0} role="region" aria-label="任务日志" onScroll={event => {
    view.onScroll();
    if (event.currentTarget.scrollTop < 32) void earlier();
  }}>
    {log && log.start > 0 && <p className="session-running-detail-more">
      {back === 'unsupported' ? '主机只提供日志末尾。' : full ? `已显示最近 ${bytes(logLimit)} 日志。`
        : <button type="button" disabled={back === 'loading'} onClick={() => void earlier()}>
          {back === 'loading' ? '正在读取更早日志…' : `加载更早日志（之前还有 ${bytes(log.start)}）`}</button>}
    </p>}
    {backError && <p className="session-running-detail-error" role="alert">{backError}</p>}
    {!log ? <p className="session-running-detail-muted" role="status">{error ? '' : '正在读取日志…'}</p>
      : log.total === 0 ? <p className="session-running-detail-muted">暂无输出。</p>
        : <pre className="session-running-detail-log">{log.text}</pre>}
    {error && <p className="session-running-detail-error" role="alert">读取日志失败：{error}</p>}
  </div>;
}

/** A background sub-agent's tool calls and its own session, read only, re-read while it runs. */
function AgentTranscript({ read, running, onProfile, onTranscript }: {
  read: () => Promise<BackgroundTranscript>; running: boolean; onProfile: (profile: string) => void;
  onTranscript?: (transcript: BackgroundTranscript) => void;
}) {
  const [transcript, setTranscript] = useState<BackgroundTranscript>();
  const error = usePoll(read, running, transcriptPollMs, (next: BackgroundTranscript) => {
    setTranscript(next);
    onTranscript?.(next);
    if (next.subagentType) onProfile(next.subagentType);
  });
  const view = useFollow(transcript);
  const tools = transcript?.rows.flatMap(row => row.kind === 'tool' ? [row] : []) ?? [];
  const messages = transcript?.rows.flatMap(row => row.kind === 'message' ? [row.message] : []) ?? [];
  return <div className="session-running-detail-scroll" ref={view.box} onScroll={view.onScroll}>
    {!transcript ? <p className="session-running-detail-muted" role="status">{error ? '' : '正在读取子会话记录…'}</p> : <>
      <section className="session-running-detail-part" aria-label="工具调用">
        <h3>工具调用 {tools.length} 次</h3>
        {tools.length > 0 ? <ol className="session-tool-steps">{tools.map((tool, index) => {
          // A call still running when its agent ended has no reported outcome.
          const state = tool.status === 'running' && !running ? 'unknown' : tool.status;
          return <li key={index} data-state={state}><span title={tool.name}>{toolTitle(tool.name, tool.args)}</span>
            <span className="session-tool-pill">{toolStateLabel[state]}</span></li>;
        })}</ol> : <p className="session-running-detail-muted">暂无工具调用。</p>}
      </section>
      <section className="session-running-detail-part" aria-label="子会话记录">
        <h3>子会话记录</h3>
        {transcript.hasMore && <p className="session-running-detail-muted">只显示最近的记录。</p>}
        {messages.length ? messages.map((message, index) => <article key={index} className="session-running-detail-message"
          data-role={message.role}>
          {/* The first prompt is the task; a later one is a steer (from the page or the parent model). */}
          <span>{message.role === 'assistant' ? '回复' : !transcript.hasMore && messages.findIndex(row => row.role === 'user') === index ? '任务' : '插话'}</span>
          {message.role === 'user' ? <p>{message.text}</p> : <SafeSessionMarkdown text={message.text} />}
        </article>) : <p className="session-running-detail-muted">暂无消息。</p>}
      </section>
    </>}
    {error && <p className="session-running-detail-error" role="alert">读取子会话记录失败：{error}</p>}
  </div>;
}

/** Times a steer's text appears in the sub-agent's prompts (a replayed steer may share a prompt with others). */
const promptsWith = (transcript: BackgroundTranscript | undefined, text: string) =>
  transcript?.rows.filter(row => row.kind === 'message' && row.message.role === 'user' && row.message.text.includes(text)).length ?? 0;

type SentSteer = { id: number; text: string; state: 'queued' | 'delivered'; seen: number };
const steerStateLabel = { queued: '已排队', delivered: '已送达' } as const;
const steerLimit = 8 * 1024;

/**
 * 「插话」 for a running Pi sub-agent (`task.steerable`): the text goes to the agent's queue and reaches it after its
 * current step — including a command it is running — before its next model call; nothing is interrupted. A steer is
 * 「已排队」 once the host confirms it and 「已送达」 once it shows up among the agent's prompts in its session. A failed
 * one keeps the draft. Enter sends, Shift+Enter breaks the line.
 */
function SteerBox({ send, transcript }: { send: (message: string) => Promise<void>; transcript?: BackgroundTranscript }) {
  const [draft, setDraft] = useState('');
  const phone = usePhone();
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ text: string; unknown: boolean }>();
  const [sent, setSent] = useState<SentSteer[]>([]);
  const nextId = useRef(0);
  const latest = useRef(transcript);
  useLayoutEffect(() => { latest.current = transcript; });

  useEffect(() => {
    setSent(items => items.some(item => item.state === 'queued' && promptsWith(transcript, item.text) > item.seen)
      ? items.map(item => item.state === 'queued' && promptsWith(transcript, item.text) > item.seen ? { ...item, state: 'delivered' } : item)
      : items);
  }, [transcript]);

  const text = draft.trim();
  const tooLong = new TextEncoder().encode(text).length > steerLimit;

  async function submit() {
    if (!text || tooLong || sending) return;
    setSending(true);
    setFailure(undefined);
    const seen = promptsWith(latest.current, text);
    try {
      await send(text);
      setSent(items => [...items, { id: nextId.current++, text, state: 'queued' as const, seen }].slice(-3));
      setDraft(current => current.trim() === text ? '' : current);
    } catch (error) {
      setFailure({ text: errorText(error), unknown: error instanceof CommandOutcomeUnknown });
    } finally { setSending(false); }
  }

  return <form className="session-running-steer" aria-label="插话" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <textarea ref={continueMarkdownLists} aria-label="插话内容" rows={2} value={draft} disabled={sending} placeholder="给子 Agent 补充说明…"
      onChange={event => setDraft(event.target.value)} onKeyDown={event => {
        // On a phone Enter only breaks the line; 插话 sends (owner 2026-12-05).
        if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        void submit();
      }} />
    <div className="session-running-steer-row">
      <p className="session-running-detail-muted">{tooLong ? `插话最长 ${steerLimit / 1024} KiB。` : '当前这一步（含正在运行的命令）结束后送达，不会打断它。'}</p>
      <button type="submit" disabled={!text || tooLong || sending}>{sending ? '正在发送…' : '插话'}</button>
    </div>
    {failure && <p className="session-running-detail-error" role="alert">{failure.unknown ? `插话结果未知：${failure.text}` : `插话未送达：${failure.text}`}</p>}
    {sent.length > 0 && <ol className="session-running-steer-sent" aria-label="已发送的插话">
      {sent.map(item => <li key={item.id} data-state={item.state}>
        <span className="session-running-steer-text" title={item.text}>{item.text}</span>
        <span className="session-tool-pill" role="status">{steerStateLabel[item.state]}</span>
      </li>)}
    </ol>}
  </form>;
}

/**
 * The detail drawer of Pi background work, opened from the running list (pi-web PiBackgroundTaskPanel /
 * PiSubagentPanel): a task's command, status, time, log and 「停止」 (asked twice); a sub-agent's description, profile,
 * status, tool calls and session, and 「插话」 while it runs (when the host can steer it). It follows the task's reports, so a task that ends while open shows how it ended.
 * Non-modal: Esc or 「关闭」 closes it, and focus returns to where it was.
 */
export function SessionRunningDetail({ transport, connectionKey, sessionId, task, args, onClose, onOpenCard }: {
  transport: Transport;
  connectionKey: string;
  sessionId: string;
  task: BackgroundTask;
  /** The arguments of the call that started it, when its card is known. */
  args?: ToolArgs;
  onClose: () => void;
  /** Shows the call's card in the transcript. */
  onOpenCard?: (key: string) => void;
}) {
  const running = task.status === 'running';
  const agent = task.kind === 'agent';
  const target = { key: connectionKey, id: sessionId, taskId: task.taskId };
  const [now, setNow] = useState(() => Date.now());
  const [endedAt, setEndedAt] = useState<number>();
  const [profile, setProfile] = useState<string>();
  const [transcript, setTranscript] = useState<BackgroundTranscript>();
  const [confirming, setConfirming] = useState(false);
  const [stop, setStop] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [stopError, setStopError] = useState('');
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!running) {
      setEndedAt(at => at ?? Date.now());
      setConfirming(false);
      return;
    }
    setEndedAt(undefined);
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running]);

  // Focus moves into the drawer when it opens and back to the opener when it closes.
  useLayoutEffect(() => {
    const opener = document.activeElement;
    root.current?.focus({ preventScroll: true });
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, []);

  async function confirmStop() {
    setStop('sending');
    setStopError('');
    try {
      await call(transport, 'stopBackground', target);
      setStop('sent');
    } catch (failure) {
      setStopError(errorText(failure));
      setStop('idle');
    }
    setConfirming(false);
  }

  const kindProfile = profile ?? (typeof args?.subagent_type === 'string' && args.subagent_type ? args.subagent_type : args ? 'general-purpose' : undefined);
  const meta: [string, ReactNode][] = [
    ['状态', <span data-status={task.status}>{agentLabel[task.status]}</span>],
    ['耗时', elapsed(task.startedAt, endedAt ?? now)],
    ...agent ? [['Profile', kindProfile ? <code>{kindProfile}</code> : '—'] as [string, ReactNode]] : [],
  ];
  return <section ref={root} className="session-running-detail" role="dialog" aria-label={agent ? '子 Agent 详情' : '后台任务详情'}
    data-kind={task.kind} data-status={task.status} tabIndex={-1} onKeyDown={(event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (confirming) setConfirming(false);
      else onClose();
    }}>
    <header className="session-running-detail-head">
      <span className="session-running-detail-kind"><SessionIcon name={agent ? 'spark' : 'terminal'} />{agent ? '子 Agent' : '任务'}</span>
      <h2 className={agent ? undefined : 'session-running-detail-command'} title={task.label}>{task.label || task.taskId}</h2>
      <button type="button" className="session-running-detail-close" aria-label="关闭详情" title="关闭详情" onClick={onClose}>
        <SessionIcon name="close" />
      </button>
    </header>
    <dl className="session-running-detail-meta">
      {meta.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}
    </dl>
    {(running && !agent || (task.toolKey && onOpenCard)) && <div className="session-running-detail-actions">
      {running && !agent && (confirming
        ? <div className="session-running-detail-confirm" role="group" aria-label="确认停止">
          <span>停止这个后台任务？主机会结束它的进程。</span>
          <button type="button" className="session-running-detail-danger" autoFocus disabled={stop === 'sending'}
            onClick={() => void confirmStop()}>{stop === 'sending' ? '正在停止…' : '确认停止'}</button>
          <button type="button" onClick={() => setConfirming(false)}>取消</button>
        </div>
        : <button type="button" disabled={stop !== 'idle'} onClick={() => { setStopError(''); setConfirming(true); }}>
          <SessionIcon name="stop" />{stop === 'sent' ? '已请求停止' : '停止'}</button>)}
      {task.toolKey && onOpenCard && !confirming && <button type="button" onClick={() => onOpenCard(task.toolKey!)}>定位到卡片</button>}
    </div>}
    {stop === 'sent' && running && <p className="session-running-detail-muted session-running-detail-note" role="status">已请求停止，等待主机确认。</p>}
    {stopError && <p className="session-running-detail-error session-running-detail-note" role="alert">{stopError}</p>}
    {agent && task.worktree && <WorktreePanel worktree={task.worktree} running={running}
      read={() => call(transport, 'subagentWorktree', target)} remove={() => call(transport, 'removeSubagentWorktree', target)} />}
    {agent
      ? <AgentTranscript read={() => call(transport, 'backgroundTranscript', target)} running={running} onProfile={setProfile}
        onTranscript={setTranscript} />
      : <TaskLog read={before => call(transport, 'backgroundOutput', before === undefined ? target : { ...target, before })} running={running} />}
    {agent && running && task.steerable && <SteerBox transcript={transcript}
      send={message => call(transport, 'steerBackground', { ...target, message })} />}
  </section>;
}
