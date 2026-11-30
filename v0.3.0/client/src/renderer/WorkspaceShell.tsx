import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import { sse } from '../shared/wire.ts';
import '@xterm/xterm/css/xterm.css';
import './workspace-shell.css';

type Session = { id: string; cwd: string };
type Status = 'idle' | 'connecting' | 'ready' | 'exited' | 'error';
type Command = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };
const maxPendingBytes = 64 * 1024;
const connectionTimeoutMs = 20_000;
const encoder = new TextEncoder();

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

async function post(path: string, data: object, signal: AbortSignal, stream = false) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
    headers: { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify(data),
  });
  if (!response.ok) {
    const body = record(await response.json().catch(() => null));
    throw new Error(typeof body.error === 'string' ? body.error : `终端请求失败（HTTP ${response.status}）。`);
  }
  return response;
}

function dimensions(terminal: Terminal) {
  return { cols: Math.min(400, Math.max(2, terminal.cols)), rows: Math.min(200, Math.max(1, terminal.rows)) };
}

function exitLabel(event: Record<string, unknown>): string {
  switch (event.reason) {
    case 'output-limit': return '终端已达到输出上限。';
    case 'timeout': return '终端会话已到期。';
    case 'shutdown': return '工作站正在关闭。';
    case 'failed': return '工作站终端进程异常退出。';
    default: return typeof event.code === 'number' ? `终端已退出（${event.code}）。` : '终端已退出。';
  }
}

function SessionTerminal({ session }: { session: Session }) {
  const container = useRef<HTMLDivElement>(null);
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState<Status>('idle');
  const [notice, setNotice] = useState('');
  const [inputNotice, setInputNotice] = useState('');
  const stop = useRef<() => void>(undefined);

  useEffect(() => {
    const element = container.current;
    if (!generation || !element) return;
    const controller = new AbortController();
    const { signal } = controller;
    let endpoint: string | undefined;
    let disconnectedTimer: ReturnType<typeof setTimeout>;
    let pendingBytes = 0;
    let queue = Promise.resolve();
    const terminal = new Terminal({
      cursorBlink: true, disableStdin: true, scrollback: 1500, screenReaderMode: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13, lineHeight: 1.25,
      theme: { background: '#171c24', foreground: '#dce0e6', cursor: '#8bbaff', selectionBackground: '#394f73' },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    // Do not let terminal output create links or write the local clipboard.
    terminal.parser.registerOscHandler(8, () => true);
    terminal.parser.registerOscHandler(52, () => true);
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      return !((event.ctrlKey || event.metaKey) && (key === 'v' || (key === 'c' && terminal.hasSelection())));
    });

    const finish = (next: 'exited' | 'error', message: string) => {
      if (signal.aborted) return;
      clearTimeout(disconnectedTimer);
      controller.abort();
      terminal.options.disableStdin = true;
      setInputNotice('');
      setStatus(next);
      setNotice(message);
    };
    const resetTimeout = () => {
      clearTimeout(disconnectedTimer);
      disconnectedTimer = setTimeout(() => finish('error', '终端连接超时。'), connectionTimeoutMs);
    };
    const enqueue = (command: Command) => {
      const target = endpoint;
      if (!target || signal.aborted) return;
      const cost = command.type === 'input' ? encoder.encode(command.data).length + 64 : 64;
      if (pendingBytes + cost > maxPendingBytes) {
        setInputNotice('终端输入队列已满，后续输入已省略。');
        return;
      }
      pendingBytes += cost;
      queue = queue.then(async () => {
        if (!signal.aborted) await post(target, command, signal);
      }).catch((error: unknown) => {
        finish('error', error instanceof Error ? error.message : '无法向终端发送输入。');
      }).finally(() => { pendingBytes -= cost; });
    };
    const onData = terminal.onData(data => {
      // Preserve full Unicode characters while bounding each paste request.
      for (let start = 0; start < data.length;) {
        let end = Math.min(data.length, start + 2048);
        const last = data.charCodeAt(end - 1);
        if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
        enqueue({ type: 'input', data: data.slice(start, end) });
        start = end;
      }
    });
    const onResize = terminal.onResize(() => enqueue({ type: 'resize', ...dimensions(terminal) }));
    const resize = () => { if (element.clientWidth && element.clientHeight) fit.fit(); };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    const path = `/api/sessions/${encodeURIComponent(session.id)}/shell`;
    const pageHide = () => finish('exited', '终端已断开。');
    window.addEventListener('pagehide', pageHide);
    stop.current = () => finish('exited', '终端已停止。');
    resetTimeout();
    void (async () => {
      const response = await post(path, dimensions(terminal), signal, true);
      if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
        throw new Error('工作站未返回终端事件流。');
      }
      for await (const value of sse(response.body)) {
        if (signal.aborted) return;
        resetTimeout();
        const event = record(value);
        if (event.type === 'ready' && !endpoint && typeof event.id === 'string' && /^[a-f0-9-]{36}$/.test(event.id)) {
          endpoint = `${path}/${event.id}`;
          terminal.options.disableStdin = false;
          enqueue({ type: 'resize', ...dimensions(terminal) });
          setStatus('ready');
          terminal.focus();
        } else if (event.type === 'output' && endpoint && typeof event.data === 'string' && event.data.length <= 10924) {
          terminal.write(Uint8Array.from(atob(event.data), character => character.charCodeAt(0)));
        } else if (event.type === 'exit') {
          finish(event.reason === 'failed' ? 'error' : 'exited', exitLabel(event));
          return;
        } else if (event.type !== 'heartbeat') {
          throw new Error('工作站返回了无法识别的终端事件。');
        }
      }
      finish('exited', '终端连接已断开。');
    })().catch((error: unknown) => {
      finish('error', error instanceof Error ? error.message : '无法连接工作站终端。');
    });
    return () => {
      clearTimeout(disconnectedTimer);
      window.removeEventListener('pagehide', pageHide);
      stop.current = undefined;
      controller.abort();
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      terminal.dispose();
    };
  }, [generation, session.id]);

  const running = status === 'ready' || status === 'connecting';
  return <>
    <div className="workspace-shell-controls">
      {running ? <button type="button" onClick={() => stop.current?.()}>停止终端</button> :
        <button type="button" onClick={() => {
          setStatus('connecting'); setNotice(''); setInputNotice(''); setGeneration(current => current + 1);
        }}>{status === 'idle' ? '启动终端' : '重新启动'}</button>}
      <span role="status">{status === 'connecting' ? '正在连接…' : status === 'ready' ? '已连接' : notice}</span>
    </div>
    {status === 'idle' && <p className="workspace-shell-info">从会话目录启动。命令以工作站系统账户的权限运行，可访问该账户能访问的位置。</p>}
    {inputNotice && <p className="workspace-shell-info" role="alert">{inputNotice}</p>}
    <div className="workspace-shell-terminal" ref={container} hidden={!generation} />
  </>;
}

export function WorkspaceShell({ session, station, onClose }: { session?: Session; station: string; onClose: () => void }) {
  return <aside className="shell-sidepanel shell-shell-panel workspace-shell" aria-label="Shell">
    <header><h2>Shell</h2><button className="shell-button shell-icon-button" type="button" aria-label="关闭 Shell 栏"
      title="关闭 Shell 栏" onClick={onClose}>
      <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
        strokeLinecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>
    </button></header>
    <div className="shell-terminal-location"><span>{station}</span>{session && <code title={session.cwd}>{session.cwd}</code>}</div>
    {session ? <SessionTerminal key={session.id} session={session} /> :
      <p className="workspace-shell-info">选择一个已连接工作站的会话以启动终端。</p>}
  </aside>;
}
