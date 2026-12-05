import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import type { ITerminalOptions } from '@xterm/xterm';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, RefObject } from 'react';
import { connectionLink } from '../shared/connection-status.ts';
import { errorText } from '../shared/contract.ts';
import type { Event, TerminalCommand, Transport } from '../shared/contract.ts';
import { randomUuid } from '../shared/wire.ts';
import { copyText } from './clipboard.ts';
import { clipboardReadable, readClipboardText } from './save-file.ts';
import { terminalFontFamily } from './shell-preferences.ts';
import type { TerminalPreferences } from './shell-preferences.ts';
import { SidePanelTabs, sidePanelTabId } from './SidePanelTabs.tsx';
import { call } from './transport.ts';
import '@xterm/xterm/css/xterm.css';
import './workspace-shell.css';

type Session = { id: string; cwd: string };
type Status = 'connecting' | 'reconnecting' | 'ready' | 'exited' | 'error';
/**
 * A terminal tab: 「终端 n」 (n is never reused while the panel lives), the session whose directory it starts in (none:
 * HOME), `run`, the run's id and its first channel on the page's event stream (a restart takes a new one; each attach
 * a new channel), and `host`, the terminal's id on the host once it started (a run mounted with one attaches that
 * terminal instead of starting one).
 */
type Tab = { n: number; run: string; session?: Session; status: Status; notice: string; host?: string };

/** Terminals one page runs at once, the host's cap for a page's event stream. */
const maxTerminals = 4;
/** The input waiting for the host, at most; an input is sent whole or not at all. */
const maxPendingBytes = 64 * 1024;
const queueFullText = '终端输入队列已满，此次输入未发送。';
const tooLargeText = '一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。';
const connectionTimeoutMs = 20_000;
/**
 * How long the page tries to attach a terminal again after its stream dropped: the host keeps a detached terminal for
 * 5 minutes (workspace-shell.ts detachedGraceMs) and answers `gone` after; the page stops trying a little later.
 */
const reconnectMs = 5 * 60_000 + 15_000;
const retryDelaysMs = [250, 1_000, 2_000, 4_000, 8_000];
const retryMaxMs = 10_000;
const goneText = '终端已结束：主机已重启，或断开超过 5 分钟。';
const encoder = new TextEncoder();
const statusLabel: Record<Status, string> = { connecting: '正在连接', reconnecting: '正在重新连接', ready: '运行中', exited: '已退出', error: '出错' };
const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const copyKeys = mac ? '⌘C' : 'Ctrl+C';
const pasteKeys = mac ? '⌘V' : 'Ctrl+V';

/** What a terminal takes from 设置 → 常规 → 使用偏好 → 终端. */
function terminalOptions(preferences: TerminalPreferences) {
  return {
    scrollback: preferences.terminalScrollback, cursorStyle: preferences.terminalCursorStyle, cursorBlink: preferences.terminalCursorBlink,
    fontFamily: terminalFontFamily(preferences), fontSize: preferences.terminalFontSize,
  };
}

/**
 * xterm's DOM renderer writes its cell, cursor, selection and colour rules into <style> elements in the screen, and the
 * page's CSP (style-src 'self', index.html) refuses those: the cursor and the selection never showed and the rows lost
 * their font. Their text is mirrored into a constructed stylesheet, which the CSP does not govern. Only the style
 * elements are watched, not the rows.
 */
function adoptTerminalStyles(screen: Element): () => void {
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const observer = new MutationObserver(sync);
  function sync() {
    const styles = [...screen.children].filter(child => child instanceof HTMLStyleElement);
    for (const style of styles) observer.observe(style, { childList: true, characterData: true, subtree: true });
    sheet.replaceSync(styles.map(style => style.textContent).join('\n'));
  }
  observer.observe(screen, { childList: true });
  sync();
  return () => {
    observer.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
  };
}

/** Copies the terminal's selection; Ctrl+C then clears it, so the next Ctrl+C interrupts. */
function copySelection(terminal: Terminal, notify: (text: string) => void, clear = false) {
  const text = terminal.getSelection();
  if (!text) return;
  notify('');
  void copyText(text).then(() => { if (clear) terminal.clearSelection(); }, () => notify('浏览器拒绝了复制，请重试。'));
}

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
    case 'moved': return '终端已在另一个页面接回。';
    default: return typeof event.code === 'number' ? `终端已退出（${event.code}）。` : '终端已退出。';
  }
}

/**
 * One terminal run: an xterm and its channel on the page's event stream. Short requests start it, send input and stop
 * it; unmounting stops it. It stays mounted while its tab lives, hidden when another tab is shown. When the stream drops
 * (a network blip, a sleeping laptop) the host keeps the terminal running, and the run attaches it again on a new
 * stream, asking for the output after the bytes it has; mounted with the tab's `host` (a reloaded page), it attaches
 * that terminal from its first kept byte instead of starting one. While it tries again the page's connection bar says
 * so (its `terminal` link, ConnectionBar.tsx), and the bar's 「立即重试」 attaches at once; the panel only marks the tab.
 */
function TerminalRun({ tab, active, shown, preferences, transport, connection, onStatus, onHost, onRestart }: {
  tab: Tab; active: boolean; shown: boolean; preferences: TerminalPreferences; transport: Transport; connection: string;
  onStatus: (run: string, status: Status, notice?: string) => void; onHost: (run: string, host: string) => void; onRestart: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const run = useRef<HTMLDivElement>(null);
  const view = useRef<Terminal>(undefined);
  const refit = useRef<() => void>(undefined);
  const [inputNotice, setInputNotice] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number; selection: boolean }>();
  const report = useRef(onStatus);
  report.current = onStatus;
  const reportHost = useRef(onHost);
  reportHost.current = onHost;
  const options = terminalOptions(preferences);
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    const run = tab.run;
    // Each attach takes a new channel: the one it replaces may still be open on a stream that stalled, until the host
    // moves the terminal off it.
    let channel = tab.run;
    const address = () => ({ key: connection, terminal: channel });
    let ready = false;
    // Set once the host ended the terminal (exit, gone): there is nothing left to close.
    let ended = false;
    // The terminal's id on the host (its `ready`), and the bytes of its output this run has: an attach asks for the rest.
    let host = tab.host;
    let received = 0;
    // Counts the attaches: input queued for an earlier one fails with its stream and is dropped, not reported.
    let generation = 0;
    let deadline = 0;
    let retries = 0;
    // Attempts after the deadline: a laptop that slept past it gets a few on waking, so the host can answer `gone`.
    let late = 0;
    // Only the latest start's answer counts: an earlier attach that answers late must not undo a newer one.
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingBytes = 0;
    let queue = Promise.resolve();
    // Input waits for the host's terminal-ready (disableStdin): there is nothing to send it to before.
    const terminal = new Terminal({
      ...latest.current, disableStdin: true, screenReaderMode: true, lineHeight: 1.25,
      theme: { background: '#171c24', foreground: '#dce0e6', cursor: '#8bbaff', selectionBackground: '#394f73' },
    });
    view.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const releaseStyles = adoptTerminalStyles(element.querySelector('.xterm-screen')!);
    // Do not let terminal output create links or write the local clipboard.
    terminal.parser.registerOscHandler(8, () => true);
    terminal.parser.registerOscHandler(52, () => true);
    // xterm's selection is not the page's: ⌘C / Ctrl+C copy it here (copyText, with its fallback outside a secure
    // context), and Ctrl+C without one goes to the terminal as an interrupt. ⌘V / Ctrl+V are left to the browser, whose
    // paste event xterm takes (outside a secure context as well); the key itself is not sent.
    terminal.attachCustomKeyEventHandler(event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return true;
      const key = event.key.toLowerCase();
      if (key === 'v') return false;
      if (key !== 'c' || !terminal.hasSelection()) return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        copySelection(terminal, setInputNotice, event.ctrlKey && !event.metaKey);
      }
      return false;
    });

    const close = () => {
      if (!ended) void call(transport, 'closeTerminal', { ...address(), ...(host && { host }) }).catch(() => undefined);
      ended = true;
    };
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    // Set while the run tries to attach its terminal again; the page's connection bar shows it, and its 「立即重试」
    // starts the next attempt now instead of after the pause.
    let reconnecting = false;
    const link = connectionLink('terminal', () => {
      if (!reconnecting || signal.aborted) return;
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      start();
    });
    const finish = (next: 'exited' | 'error', message: string) => {
      if (signal.aborted) return;
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      controller.abort();
      link.dispose();
      close();
      terminal.options.disableStdin = true;
      setInputNotice('');
      report.current(run, next, message);
    };
    /** The stream dropped, or an attach failed: tries again after a growing pause until the host's grace is over. */
    const reconnect = () => {
      if (signal.aborted) return;
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      if (ready) {
        ready = false;
        generation++;
        terminal.options.disableStdin = true;
        setInputNotice('');
      }
      reconnecting = true;
      link.down();
      if (!deadline) {
        deadline = Date.now() + reconnectMs;
        report.current(run, 'reconnecting');
      }
      if (Date.now() >= deadline && ++late > 3) {
        ended = true;
        finish('exited', '无法重新连接主机，终端已断开。');
        return;
      }
      retryTimer = setTimeout(start, retryDelaysMs[retries] ?? retryMaxMs);
      retries++;
    };
    /** Starts the terminal, or attaches it once the host named it. */
    const start = () => {
      if (signal.aborted) return;
      const attaching = host;
      const mine = ++attempt;
      if (attaching) channel = randomUuid();
      readyTimer = setTimeout(() => attaching ? reconnect() : finish('error', '终端连接超时。'), connectionTimeoutMs);
      void call(transport, 'openTerminal', {
        ...address(), ...dimensions(terminal),
        ...(attaching ? { attach: { terminal: attaching, since: received } } : tab.session && { id: tab.session.id }),
      }).then(result => {
        if (result !== 'gone' || mine !== attempt) return;
        ended = true;
        finish('exited', goneText);
      }, (error: unknown) => {
        if (mine !== attempt) return;
        if (attaching) return reconnect();
        ended = true;
        finish('error', errorText(error));
      });
    };
    // A refused input's note goes once an input is taken; 「队列已满」 also once the queue has drained. A resize is no
    // input (the note itself refits the terminal), and 「超过上限」 stays when the queue drains: what was queued before
    // it (the resize sent on ready, say) finishing says nothing about it.
    const clearRefusal = () => setInputNotice(current => current === queueFullText || current === tooLargeText ? '' : current);
    /** Queues the commands of one input (a paste's requests): all of them, or none when they do not fit. */
    const enqueue = (...commands: TerminalCommand[]) => {
      if (!ready || signal.aborted) return;
      const costs = commands.map(command => command.type === 'input' ? encoder.encode(command.data).length + 64 : 64);
      const total = costs.reduce((sum, cost) => sum + cost, 0);
      // Half a paste would run its complete lines and drop the rest.
      if (pendingBytes + total > maxPendingBytes) {
        setInputNotice(total > maxPendingBytes ? tooLargeText : queueFullText);
        return;
      }
      if (commands.some(command => command.type === 'input')) clearRefusal();
      const current = generation;
      commands.forEach((command, index) => {
        pendingBytes += costs[index];
        queue = queue.then(async () => {
          if (!signal.aborted && current === generation) await call(transport, 'terminalInput', { ...address(), ...command });
        }).catch((error: unknown) => {
          if (current !== generation) return;
          // Input fails first when the network went (the stream may take its idle timeout to end): a terminal the host
          // named is attached again, not ended; the input is lost.
          if (host) reconnect();
          else finish('error', errorText(error));
        }).finally(() => {
          pendingBytes -= costs[index];
          if (!pendingBytes) setInputNotice(current => current === queueFullText ? '' : current);
        });
      });
    };
    const unsubscribe = transport.onEvent(({ watch, event }) => {
      if (watch !== channel || signal.aborted) return;
      if (event.type === 'terminal-ready' && !ready) {
        ready = true;
        clearTimeout(readyTimer);
        // Output the host no longer kept (more than its buffer while detached, or before a reload) is said, not shown.
        if (event.offset !== undefined && event.offset > received) {
          terminal.write(`${received ? '\r\n' : ''}\x1b[2m[更早的输出超出主机缓冲，未能恢复]\x1b[0m\r\n`);
        }
        if (event.terminal && event.offset !== undefined) {
          received = event.offset;
          if (host !== event.terminal) reportHost.current(run, event.terminal);
          host = event.terminal;
        }
        deadline = 0;
        retries = 0;
        late = 0;
        reconnecting = false;
        link.up();
        terminal.options.disableStdin = false;
        enqueue({ type: 'resize', ...dimensions(terminal) });
        report.current(run, 'ready');
        if (!element.closest('[hidden]')) terminal.focus();
      } else if (event.type === 'terminal-output' && ready) {
        const bytes = Uint8Array.from(atob(event.data), character => character.charCodeAt(0));
        received += bytes.length;
        terminal.write(bytes);
      } else if (event.type === 'terminal-exit') {
        ended = true;
        finish(event.reason === 'failed' ? 'error' : 'exited', exitLabel(event));
      } else if (event.type === 'lost') {
        // A host that names no terminal (before 0.3.0-dev.26) stopped it with the stream.
        if (host) return reconnect();
        ended = true;
        finish('exited', '终端连接已断开。');
      }
    });
    const onData = terminal.onData(data => {
      // Preserve full Unicode characters while bounding each paste request.
      const commands: TerminalCommand[] = [];
      for (let start = 0; start < data.length;) {
        let end = Math.min(data.length, start + 2048);
        const last = data.charCodeAt(end - 1);
        if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
        commands.push({ type: 'input', data: data.slice(start, end) });
        start = end;
      }
      enqueue(...commands);
    });
    const onResize = terminal.onResize(() => enqueue({ type: 'resize', ...dimensions(terminal) }));
    // A hidden run has no size: it fits and repaints once shown.
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      fit.fit();
      terminal.refresh(0, terminal.rows - 1);
    };
    refit.current = resize;
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    // A page that goes away (a reload too) leaves its terminals to the host, which keeps them for a page to attach.
    if (host) deadline = Date.now() + reconnectMs;
    start();
    return () => {
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      controller.abort();
      link.dispose();
      close();
      unsubscribe();
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      terminal.dispose();
      releaseStyles();
      view.current = undefined;
      refit.current = undefined;
    };
  // A run keeps its tab's session and connection: they do not change under it.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A changed setting applies to the running terminal at once; a new font or size fits it to the panel again.
  const { scrollback, cursorStyle, cursorBlink, fontFamily, fontSize } = options;
  useEffect(() => {
    const terminal = view.current;
    if (!terminal) return;
    const next = { scrollback, cursorStyle, cursorBlink, fontFamily, fontSize };
    const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => terminal.options[key as keyof typeof next] !== value));
    if (!Object.keys(changed).length) return;
    terminal.options = changed as ITerminalOptions;
    if ('fontFamily' in changed || 'fontSize' in changed) refit.current?.();
  }, [scrollback, cursorStyle, cursorBlink, fontFamily, fontSize]);

  // The tab shown takes the keyboard, also when the panel is shown again: a focused cursor blinks.
  useEffect(() => { if (shown && tab.status === 'ready') view.current?.focus(); }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!shown) setMenu(undefined); }, [shown]);

  function openMenu(event: ReactMouseEvent) {
    const terminal = view.current;
    const box = run.current?.getBoundingClientRect();
    if (!terminal || !box) return;
    // Instead of the browser's menu, which knows nothing of xterm's selection.
    event.preventDefault();
    setMenu({ x: event.clientX - box.left, y: event.clientY - box.top, selection: terminal.hasSelection() });
  }
  function act(work: (terminal: Terminal) => void) {
    const terminal = view.current;
    setMenu(undefined);
    if (!terminal) return;
    work(terminal);
    terminal.focus();
  }
  // Reading the clipboard needs a secure context and the browser's permission; ⌘V / Ctrl+V need neither. 粘贴 reads
  // first and names the keys only when the read is refused (a browser that asks and is told no, a Mac app up to
  // 0.3.0-dev.22, whose host sessions refuse every permission). A phone app reads it for the page (readClipboard).
  const readable = clipboardReadable();
  async function paste(terminal: Terminal) {
    setInputNotice('');
    try {
      const text = await readClipboardText();
      if (text) terminal.paste(text);
    } catch { setInputNotice(`浏览器不允许读取剪贴板，请按 ${pasteKeys} 粘贴。`); }
  }

  const ended = tab.status === 'exited' || tab.status === 'error';
  return <div className="workspace-shell-run" hidden={!active} ref={run}>
    {ended ? <div className="workspace-shell-controls">
      <span role="status">{tab.notice}</span>
      <button type="button" onClick={onRestart}>重新启动</button>
    </div> : tab.status === 'reconnecting' && tab.notice ? <div className="workspace-shell-controls">
      <span role="status">{tab.notice}</span>
    </div> : <span className="shell-visually-hidden" role="status">{tab.status === 'ready' ? '已连接' : '正在连接…'}</span>}
    {inputNotice && <p className="workspace-shell-info" role="alert">{inputNotice}</p>}
    <div className="workspace-shell-terminal" ref={container} onContextMenu={openMenu} />
    {menu && <TerminalMenu at={menu} bounds={run} onClose={focus => {
      setMenu(undefined);
      if (focus) view.current?.focus();
    }} items={[
      { label: '复制', keys: copyKeys, disabled: !menu.selection, run: () => act(terminal => copySelection(terminal, setInputNotice)) },
      { label: '粘贴', keys: pasteKeys, disabled: tab.status !== 'ready' || !readable,
        title: readable ? undefined : `此页面不能读取剪贴板，请按 ${pasteKeys} 粘贴`, run: () => act(terminal => void paste(terminal)) },
      { label: '全选', run: () => act(terminal => terminal.selectAll()) },
      { label: '清屏', run: () => act(terminal => terminal.clear()) },
    ]} />}
  </div>;
}

type MenuItem = { label: string; keys?: string; disabled?: boolean; title?: string; run: () => void };

/**
 * The terminal's own right-click menu at the pointer, kept inside its run. ↑/↓/Home/End move, Esc closes it back to the
 * terminal; a click or the focus elsewhere closes it.
 */
function TerminalMenu({ at, bounds, items, onClose }: {
  at: { x: number; y: number }; bounds: RefObject<HTMLDivElement | null>; items: MenuItem[]; onClose: (focus: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    const outer = bounds.current;
    if (!element || !outer) return;
    element.style.left = `${Math.max(4, Math.min(at.x, outer.clientWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, outer.clientHeight - element.offsetHeight - 4))}px`;
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [at, bounds]);
  function move(event: ReactKeyboardEvent<HTMLDivElement>) {
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      onClose(true);
    } else if (target !== undefined && buttons.length) {
      event.preventDefault();
      buttons[(target + buttons.length) % buttons.length].focus();
    }
  }
  return <div ref={box} className="shell-group-popover workspace-shell-context" role="menu" aria-label="终端菜单"
    // -1: a click on a disabled item keeps the focus in the menu.
    tabIndex={-1} onKeyDown={move} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(false); }}>
    {items.map(item => <button key={item.label} type="button" role="menuitem" className="shell-button" disabled={item.disabled}
      title={item.title} aria-keyshortcuts={item.keys?.replace('⌘', 'Meta+').replace('Ctrl', 'Control')} onClick={item.run}>
      <span>{item.label}</span>{item.keys && <kbd aria-hidden="true">{item.keys}</kbd>}
    </button>)}
  </div>;
}

const closeIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>;
const chevronIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>;

/** The tabs a reloaded page attaches again, per host name, in the tab's own sessionStorage (a new window starts none). */
const storageKey = (station: string) => `polyforge.workspace-shell.${station}`;
type Kept = { n: number; host: string; session?: Session };

function keptTabs(station: string): Tab[] {
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(storageKey(station)) ?? '[]');
    if (!Array.isArray(rows)) return [];
    return rows.filter((row): row is Kept => typeof row?.n === 'number' && Number.isInteger(row.n) && row.n > 0 &&
      typeof row.host === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.host) &&
      (row.session === undefined || (typeof row.session?.id === 'string' && typeof row.session?.cwd === 'string')))
      .slice(0, maxTerminals)
      .map(row => ({ n: row.n, host: row.host, session: row.session, run: randomUuid(), status: 'reconnecting', notice: '正在接回终端…' }));
  } catch { return []; }
}

function keepTabs(station: string, tabs: Tab[]) {
  const rows: Kept[] = tabs.filter(tab => tab.host && tab.status !== 'exited' && tab.status !== 'error')
    .map(tab => ({ n: tab.n, host: tab.host!, ...(tab.session && { session: tab.session }) }));
  try {
    if (rows.length) sessionStorage.setItem(storageKey(station), JSON.stringify(rows));
    else sessionStorage.removeItem(storageKey(station));
  } catch { /* A reload then starts fresh terminals; the host reaps the old ones. */ }
}

/**
 * The Shell panel: one tab per terminal, at most `maxTerminals`. The App mounts it once per host connection and hides
 * it (`hidden`) while another panel is shown or the panel is collapsed, so its terminals keep running; they end with
 * the connection or the page. Shown for the first time, it starts 「终端 1」 in HOME. 「+」 starts another in HOME; its
 * menu also starts one in the selected session's directory. Closing a tab stops its terminal; an ended one keeps its
 * tab until it is restarted or closed. The running tabs are kept in the page's sessionStorage: after a reload (or a new
 * connection to the same host) the panel attaches their terminals again instead of starting one.
 */
export function WorkspaceShell({ session, transport, connection, station, onClose, hidden, preferences }: {
  session?: Session; transport: Transport; connection?: string; station: string; onClose: () => void; hidden: boolean;
  /** 设置 → 常规 → 使用偏好 → 终端; a change applies to the running terminals at once. */
  preferences: TerminalPreferences;
}) {
  const panelId = useId();
  const [tabs, setTabs] = useState<Tab[]>(() => connection ? keptTabs(station) : []);
  const [active, setActive] = useState<number | undefined>(() => tabs[0]?.n);
  const numbered = useRef(Math.max(0, ...tabs.map(tab => tab.n)));
  const started = useRef(tabs.length > 0);
  useEffect(() => { if (connection) keepTabs(station, tabs); }, [connection, station, tabs]);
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
  const attached = (run: string, host: string) => setTabs(current => current.map(tab => (tab.run === run ? { ...tab, host } : tab)));
  const restart = (n: number) => setTabs(current => current.map(tab => (tab.n === n
    ? { ...tab, run: randomUuid(), status: 'connecting', notice: '', host: undefined } : tab)));

  // Opening Shell starts a terminal once; after the last tab is closed it waits for 「新建终端」.
  useEffect(() => {
    if (hidden || !connection || started.current) return;
    started.current = true;
    create();
  }, [hidden, connection]); // eslint-disable-line react-hooks/exhaustive-deps

  const fullTitle = `每个页面最多 ${maxTerminals} 个终端`;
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
        badge: <span className="workspace-shell-dot" data-status={tab.status === 'reconnecting' ? 'connecting' : tab.status} role="img"
          aria-label={statusLabel[tab.status]} />,
      }))}
      actions={actions} closeIcon={closeIcon} collapseLabel="关闭 Shell 栏" onCollapse={onClose} />
    <div id={panelId} className="workspace-shell-panel" role="tabpanel"
      {...(shown >= 0 ? { 'aria-labelledby': sidePanelTabId(panelId, shown) } : { 'aria-label': '终端' })}>
      {connection && tabs.map(tab => <TerminalRun key={tab.run} tab={tab} active={tab.n === active} shown={!hidden && tab.n === active}
        preferences={preferences} transport={transport} connection={connection} onStatus={report} onHost={attached}
        onRestart={() => restart(tab.n)} />)}
      {!connection ? <p className="workspace-shell-info">连接主机后可使用终端。</p> : !tabs.length &&
        <div className="workspace-shell-empty">
          <p>没有打开的终端。终端以主机账户权限运行。</p>
          <button type="button" onClick={() => create()}>新建终端</button>
        </div>}
    </div>
  </aside>;
}
