import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useId, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Event, TerminalCommand, Transport } from '../shared/contract.ts';
import { randomUuid } from '../shared/wire.ts';
import { SidePanelTabs, sidePanelTabId } from './SidePanelTabs.tsx';
import { call } from './transport.ts';
import '@xterm/xterm/css/xterm.css';
import './workspace-shell.css';

type Session = { id: string; cwd: string };
type Status = 'connecting' | 'ready' | 'exited' | 'error';
/**
 * A terminal tab: 「终端 n」 (n is never reused while the panel lives), the session whose directory it starts in (none:
 * HOME), and `run`, its channel on the page's event stream — a restart takes a new one.
 */
type Tab = { n: number; run: string; session?: Session; status: Status; notice: string };

/** Terminals one window runs at once, the host's cap for a page's event stream. */
export const maxTerminals = 4;
const maxPendingBytes = 64 * 1024;
const connectionTimeoutMs = 20_000;
const encoder = new TextEncoder();
const statusLabel: Record<Status, string> = { connecting: '正在连接', ready: '运行中', exited: '已退出', error: '出错' };

function dimensions(terminal: Terminal) {
  return { cols: Math.min(400, Math.max(2, terminal.cols)), rows: Math.min(200, Math.max(1, terminal.rows)) };
}

function exitLabel(event: Extract<Event, { type: 'terminal-exit' }>): string {
  switch (event.reason) {
    case 'output-limit': return '终端已达到输出上限。';
    case 'timeout': return '终端会话已到期。';
    case 'shutdown': return '主机正在关闭。';
    case 'update': return '主机更新前已关闭终端。';
    case 'failed': return '主机终端进程异常退出。';
    default: return typeof event.code === 'number' ? `终端已退出（${event.code}）。` : '终端已退出。';
  }
}

/**
 * One terminal run: an xterm and its channel on the page's event stream. Short requests start it, send input and stop
 * it; unmounting stops it. It stays mounted while its tab lives, hidden when another tab is shown.
 */
function TerminalRun({ tab, active, transport, connection, onStatus, onRestart }: {
  tab: Tab; active: boolean; transport: Transport; connection: string;
  onStatus: (run: string, status: Status, notice?: string) => void; onRestart: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<Terminal>(undefined);
  const [inputNotice, setInputNotice] = useState('');
  const report = useRef(onStatus);
  report.current = onStatus;

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    const channel = tab.run;
    const address = { key: connection, terminal: channel };
    let ready = false;
    // Set once the host ended the terminal (exit, lost stream): there is nothing left to close.
    let ended = false;
    let pendingBytes = 0;
    let queue = Promise.resolve();
    const terminal = new Terminal({
      cursorBlink: true, disableStdin: true, scrollback: 1500, screenReaderMode: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13, lineHeight: 1.25,
      theme: { background: '#171c24', foreground: '#dce0e6', cursor: '#8bbaff', selectionBackground: '#394f73' },
    });
    view.current = terminal;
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

    const close = () => {
      if (!ended) void call(transport, 'closeTerminal', address).catch(() => undefined);
      ended = true;
    };
    const finish = (next: 'exited' | 'error', message: string) => {
      if (signal.aborted) return;
      clearTimeout(readyTimer);
      controller.abort();
      close();
      terminal.options.disableStdin = true;
      setInputNotice('');
      report.current(channel, next, message);
    };
    const readyTimer = setTimeout(() => finish('error', '终端连接超时。'), connectionTimeoutMs);
    const enqueue = (command: TerminalCommand) => {
      if (!ready || signal.aborted) return;
      const cost = command.type === 'input' ? encoder.encode(command.data).length + 64 : 64;
      if (pendingBytes + cost > maxPendingBytes) {
        setInputNotice('终端输入队列已满，后续输入已省略。');
        return;
      }
      pendingBytes += cost;
      queue = queue.then(async () => {
        if (!signal.aborted) await call(transport, 'terminalInput', { ...address, ...command });
      }).catch((error: unknown) => {
        finish('error', errorText(error));
      }).finally(() => { pendingBytes -= cost; });
    };
    const unsubscribe = transport.onEvent(({ watch, event }) => {
      if (watch !== channel || signal.aborted) return;
      if (event.type === 'terminal-ready' && !ready) {
        ready = true;
        clearTimeout(readyTimer);
        terminal.options.disableStdin = false;
        enqueue({ type: 'resize', ...dimensions(terminal) });
        report.current(channel, 'ready');
        if (!element.closest('[hidden]')) terminal.focus();
      } else if (event.type === 'terminal-output' && ready) {
        terminal.write(Uint8Array.from(atob(event.data), character => character.charCodeAt(0)));
      } else if (event.type === 'terminal-exit') {
        ended = true;
        finish(event.reason === 'failed' ? 'error' : 'exited', exitLabel(event));
      } else if (event.type === 'lost') {
        ended = true;
        finish('exited', '终端连接已断开。');
      }
    });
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
    // A hidden run has no size: it fits and repaints once shown.
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      fit.fit();
      terminal.refresh(0, terminal.rows - 1);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    const pageHide = () => finish('exited', '终端已断开。');
    window.addEventListener('pagehide', pageHide);
    void call(transport, 'openTerminal', { ...address, ...(tab.session && { id: tab.session.id }), ...dimensions(terminal) })
      .catch((error: unknown) => {
        ended = true;
        finish('error', errorText(error));
      });
    return () => {
      clearTimeout(readyTimer);
      window.removeEventListener('pagehide', pageHide);
      controller.abort();
      close();
      unsubscribe();
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      terminal.dispose();
      view.current = undefined;
    };
  // A run is its channel: the tab's session and the connection do not change under it.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The tab shown takes the keyboard.
  useEffect(() => { if (active && tab.status === 'ready') view.current?.focus(); }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  const ended = tab.status === 'exited' || tab.status === 'error';
  return <div className="workspace-shell-run" hidden={!active}>
    {ended ? <div className="workspace-shell-controls">
      <span role="status">{tab.notice}</span>
      <button type="button" onClick={onRestart}>重新启动</button>
    </div> : <span className="shell-visually-hidden" role="status">{tab.status === 'ready' ? '已连接' : '正在连接…'}</span>}
    {inputNotice && <p className="workspace-shell-info" role="alert">{inputNotice}</p>}
    <div className="workspace-shell-terminal" ref={container} />
  </div>;
}

const closeIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>;
const chevronIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>;

/**
 * The Shell panel: one tab per terminal, at most `maxTerminals`. The App mounts it once per host connection and hides
 * it (`hidden`) while another panel is shown or the panel is collapsed, so its terminals keep running; they end with
 * the connection or the page. Shown for the first time, it starts 「终端 1」 in HOME. 「+」 starts another in HOME; its
 * menu also starts one in the selected session's directory. Closing a tab stops its terminal; an ended one keeps its
 * tab until it is restarted or closed.
 */
export function WorkspaceShell({ session, transport, connection, station, onClose, hidden = false }: {
  session?: Session; transport: Transport; connection?: string; station: string; onClose: () => void; hidden?: boolean;
}) {
  const panelId = useId();
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<number>();
  const numbered = useRef(0);
  const started = useRef(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const full = tabs.length >= maxTerminals;

  function create(at?: Session) {
    if (!connection || tabs.length >= maxTerminals) return;
    const n = ++numbered.current;
    setTabs(current => [...current, { n, run: randomUuid(), session: at, status: 'connecting', notice: '' }]);
    setActive(n);
  }

  function close(id: string) {
    const index = tabs.findIndex(tab => String(tab.n) === id);
    if (index < 0) return;
    const rest = tabs.filter((_, at) => at !== index);
    setTabs(rest);
    if (String(active) === id) setActive(rest[Math.min(index, rest.length - 1)]?.n);
  }

  const report = (run: string, status: Status, notice = '') =>
    setTabs(current => current.map(tab => (tab.run === run ? { ...tab, status, notice } : tab)));
  const restart = (n: number) => setTabs(current => current.map(tab => (tab.n === n
    ? { ...tab, run: randomUuid(), status: 'connecting', notice: '' } : tab)));

  // Opening Shell starts a terminal once; after the last tab is closed it waits for 「新建终端」.
  useEffect(() => {
    if (hidden || !connection || started.current) return;
    started.current = true;
    create();
  }, [hidden, connection]); // eslint-disable-line react-hooks/exhaustive-deps

  const fullTitle = `每个窗口最多 ${maxTerminals} 个终端`;
  const pick = (at?: Session) => {
    if (menu.current) menu.current.open = false;
    create(at);
  };
  const actions = connection && <>
    <button type="button" className="shell-button shell-icon-button" aria-label="新建终端" title={full ? fullTitle : '新建终端（主目录）'}
      disabled={full} onClick={() => create()}>{plusIcon}</button>
    <details ref={menu} className="shell-group-menu workspace-shell-menu" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }} onKeyDown={event => {
      if (event.key === 'Escape' && event.currentTarget.open) {
        event.preventDefault();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    }}>
      <summary className="shell-button shell-icon-button" aria-label="新建终端的位置" title="新建终端的位置">{chevronIcon}</summary>
      <div className="shell-group-popover" role="menu" aria-label="新建终端的位置">
        <button type="button" role="menuitem" className="shell-button" disabled={full} title={full ? fullTitle : undefined}
          onClick={() => pick()}>在主目录新建终端</button>
        <button type="button" role="menuitem" className="shell-button" disabled={full || !session}
          title={full ? fullTitle : session ? session.cwd : '先打开一个会话'} onClick={() => pick(session)}>在会话目录新建终端</button>
      </div>
    </details>
  </>;

  const shown = tabs.findIndex(tab => tab.n === active);
  return <aside className="shell-sidepanel shell-shell-panel workspace-shell" aria-label="Shell" hidden={hidden}>
    <SidePanelTabs label="终端" panelId={panelId} active={String(active ?? '')} onSelect={id => setActive(Number(id))} onClose={close}
      tabs={tabs.map(tab => ({
        id: String(tab.n), label: `终端 ${tab.n}`, closeLabel: `关闭终端 ${tab.n}（结束其中的进程）`,
        title: `${station} · ${tab.session ? tab.session.cwd : '主目录'} · ${statusLabel[tab.status]}`,
        badge: <span className="workspace-shell-dot" data-status={tab.status} role="img" aria-label={statusLabel[tab.status]} />,
      }))}
      actions={actions} closeIcon={closeIcon} collapseLabel="关闭 Shell 栏" onCollapse={onClose} />
    <div id={panelId} className="workspace-shell-panel" role="tabpanel"
      {...(shown >= 0 ? { 'aria-labelledby': sidePanelTabId(panelId, shown) } : { 'aria-label': '终端' })}>
      {connection && tabs.map(tab => <TerminalRun key={tab.run} tab={tab} active={tab.n === active} transport={transport}
        connection={connection} onStatus={report} onRestart={() => restart(tab.n)} />)}
      {!connection ? <p className="workspace-shell-info">连接主机后可使用终端。</p> : !tabs.length &&
        <div className="workspace-shell-empty">
          <p>没有打开的终端。终端以主机账户权限运行。</p>
          <button type="button" onClick={() => create()}>新建终端</button>
        </div>}
    </div>
  </aside>;
}
