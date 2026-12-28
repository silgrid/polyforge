import type { FitAddon } from '@xterm/addon-fit';
import type { ITerminalOptions, ITheme, Terminal } from '@xterm/xterm';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  ComponentType, CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject,
  SyntheticEvent,
} from 'react';
import { connectionLink, retryConnections } from '@polyforge/ui/kit/browser';
import { errorText } from '@polyforge/contract';
import type { Event, TerminalCommand, Transport } from '@polyforge/contract';
import { randomUuid } from '@polyforge/contract';
import { copyText } from '@polyforge/ui/kit/browser';
import { menuClosing } from '@polyforge/ui/kit/browser';
import { useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { clipboardReadable, readClipboardText } from '@polyforge/ui/kit/browser';
import { terminalFontFamily } from '@polyforge/ui/kit/state';
import type { TerminalPreferences } from '@polyforge/ui/kit/state';
import { SidePanelTabs, sidePanelTabId } from '@polyforge/ui/kit/components';
import { terminalPanelStyle, terminalTheme } from '@polyforge/ui/kit/state';
import { comboLabel, keyBytes, withFirstKey } from './terminal-keys.ts';
import type { Modifiers } from './terminal-keys.ts';
import { call } from '@polyforge/ui/kit/browser';
import type { Theme } from '@polyforge/ui/kit/theme';
import '@xterm/xterm/css/xterm.css';
import './workspace-shell.css';

/** The app's own lazy view, passed in: the panel lives here, its chunking with the app. */
type Lazy = {
  view: <P extends object>(load: () => Promise<ComponentType<P>>, standin: (props: P, failed: boolean) => ReactNode) => ComponentType<P>;
  copy: { loading: (what: string) => string; failed: (what: string) => string; why: string; reload: string };
};

/** `path`: a folder below the session's directory the terminal starts in instead (`cwd` names that folder then). */
type Session = { id: string; cwd: string; path?: string };
type Status = 'connecting' | 'reconnecting' | 'ready' | 'exited' | 'error';
/**
 * `n` is never reused while the panel lives. `run` is also the first channel on the page's event stream; a restart
 * takes a new one. `host` is the terminal's id on the host: a run mounted with one attaches that terminal instead of
 * starting one.
 */
type Tab = { n: number; run: string; session?: Session; status: Status; notice: string; host?: string };

/** The host's cap for a page's event stream. */
const maxTerminals = 4;
/** An input is sent whole or not at all. */
const maxPendingBytes = 64 * 1024;
const queueFullText = '终端输入队列已满，此次输入未发送。';
const tooLargeText = '一次输入超过终端的输入上限（64 KB），未发送；请分段粘贴。';
const connectionTimeoutMs = 20_000;
/**
 * The host keeps a detached terminal for 30 minutes (workspace-shell.ts detachedGraceMs) and answers `gone` after; the
 * page stops trying a little later.
 */
const reconnectMs = 30 * 60_000 + 15_000;
const retryDelaysMs = [250, 1_000, 2_000, 4_000, 8_000];
const retryMaxMs = 10_000;
const goneText = '终端已结束：主机已重启，或断开超过 30 分钟。';
const encoder = new TextEncoder();
const statusLabel: Record<Status, string> = { connecting: '正在连接', reconnecting: '正在重新连接', ready: '运行中', exited: '已退出', error: '出错' };
const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const copyKeys = mac ? '⌘C' : 'Ctrl+C';
const pasteKeys = mac ? '⌘V' : 'Ctrl+V';

/** This panel's text size only: 设置's 字号 is not changed. */
const phoneFontSizes = { min: 10, max: 20 } as const;
/** A long press by hand: WebKit fires no contextmenu. */
const longPressMs = 500;
const longPressSlop = 8;
const hintMs = 4_000;
const disconnectedText = '已断开 · 30 分钟内重新连上可接着用';
/** A phone has no Ctrl+V: without the app's readClipboard or the browser's read, the soft keyboard's own clipboard pastes. */
const phonePasteText = '无法读取剪贴板，请用输入法自带的剪贴板粘贴。';
const noModifiers: Modifiers = { ctrl: false, alt: false };
/** Pressed, a key bar or menu button keeps the focus in the terminal, so the soft keyboard neither closes nor reopens. */
const keepFocus = (event: SyntheticEvent) => event.preventDefault();

function terminalOptions(preferences: TerminalPreferences) {
  return {
    scrollback: preferences.terminalScrollback, cursorStyle: preferences.terminalCursorStyle, cursorBlink: preferences.terminalCursorBlink,
    fontFamily: terminalFontFamily(preferences), fontSize: preferences.terminalFontSize,
  };
}

/**
 * xterm's DOM renderer writes its cell, cursor, selection and colour rules into <style> elements, which the page's CSP
 * (style-src 'self', index.html) refuses. Their text is mirrored into a constructed stylesheet, which the CSP does not
 * govern. Only the style elements are watched, not the rows.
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

/** Ctrl+C clears the selection, so the next Ctrl+C interrupts. */
function copySelection(terminal: Terminal, notify: (text: string) => void, clear = false, done?: (text: string) => void) {
  const text = terminal.getSelection();
  if (!text) return;
  notify('');
  void copyText(text).then(() => {
    if (clear) terminal.clearSelection();
    done?.(text);
  }, () => notify('浏览器拒绝了复制，请重试。'));
}

/** `to` is excluded; a wrapped row is joined to the one before, trailing blank rows are dropped. */
function bufferLines(terminal: Terminal, from: number, to: number): string[] {
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  for (let y = from; y < to; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    // A row the next one continues keeps its trailing blanks.
    const text = line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
    else rows.push(text);
  }
  while (rows.length && !rows.at(-1)!.trim()) rows.pop();
  return rows;
}

const visibleText = (terminal: Terminal) =>
  bufferLines(terminal, terminal.buffer.active.viewportY, terminal.buffer.active.viewportY + terminal.rows).join('\n');
/** 100 000 rows laid out as selectable text held a phone for a second or two; 复制全部 still copies the whole buffer. */
const snapshotRows = 5_000;

function selectedIn(element: HTMLElement): string {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0).cloneRange();
  const whole = document.createRange();
  whole.selectNodeContents(element);
  if (range.compareBoundaryPoints(Range.START_TO_START, whole) < 0) range.setStart(whole.startContainer, whole.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, whole) > 0) range.setEnd(whole.endContainer, whole.endOffset);
  return range.toString();
}

const lineCount = (text: string) => text.replace(/\n+$/, '').split('\n').length;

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
 * long-ok: what a run keeps alive and what a phone needs.
 * Unmounting stops the terminal, so a run stays mounted while its tab lives, hidden when another is shown. When the
 * stream drops the host keeps the terminal running, and the run attaches it again on a new stream, asking for the
 * output after the bytes it has; mounted with the tab's `host` (a reloaded page), from its first kept byte.
 * On a phone it adds what a touch screen lacks (KeyBar, TextSnapshot: a finger cannot drag xterm's selection) and two
 * fixes for the soft keyboard, below. None of its buttons takes the focus from the terminal, so the keyboard stays
 * where it is.
 * `colors` is a constant per palette (terminal-themes.ts), so a new one is a new object.
 */
type RunProps = {
  tab: Tab; active: boolean; shown: boolean; phone: boolean; fontSize?: number; preferences: TerminalPreferences; colors: ITheme; transport: Transport;
  connection: string; onStatus: (run: string, status: Status, notice?: string) => void; onHost: (run: string, host: string) => void;
  onRestart: () => void;
};
type Xterm = { Terminal: typeof Terminal; FitAddon: typeof FitAddon };

function TerminalRun({ xterm, tab, active, shown, phone, fontSize, preferences, colors, transport, connection, onStatus, onHost, onRestart }:
  RunProps & { xterm: Xterm }) {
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
  const options = { ...terminalOptions(preferences), ...(fontSize && { fontSize }) };
  const latest = useRef(options);
  latest.current = options;
  const palette = useRef(colors);
  palette.current = colors;
  // Read by the terminal's own handlers, which live as long as the run: a phone browser may turn across the layout.
  const onAPhone = useRef(phone);
  onAPhone.current = phone;
  const [armed, setArmedState] = useState<Modifiers>(noModifiers);
  const armedNow = useRef<Modifiers>(noModifiers);
  const [hint, setHint] = useState('');
  const hintTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A phone's soft keyboard is up while the terminal has the focus.
  const [typing, setTyping] = useState(false);
  const press = useRef<{ id: number; x: number; y: number; timer: ReturnType<typeof setTimeout> }>(undefined);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  function arm(next: Modifiers) {
    armedNow.current = next;
    setArmedState(next);
  }
  function say(text: string) {
    clearTimeout(hintTimer.current);
    setHint(text);
    hintTimer.current = setTimeout(() => setHint(''), hintMs);
  }
  function sendArmed(terminal: Terminal, key: string, mods: Modifiers, bytes: string) {
    arm(noModifiers);
    say(`已发送 ${comboLabel(key, mods)}`);
    terminal.input(bytes, true);
  }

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
    // The host ended the terminal: nothing is left to close.
    let ended = false;
    // An attach asks for the output after these bytes.
    let host = tab.host;
    let received = 0;
    // Counts the attaches: input queued for an earlier one fails with its stream and is dropped, not reported.
    let generation = 0;
    let deadline = 0;
    let retries = 0;
    // Attempts after the deadline: a laptop that slept past it gets a few on waking, so the host can answer `gone`.
    let late = 0;
    // An earlier attach that answers late must not undo a newer one.
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingBytes = 0;
    let queue = Promise.resolve();
    // There is nothing to send input to before the host's terminal-ready.
    const terminal = new xterm.Terminal({
      ...latest.current, disableStdin: true, screenReaderMode: true, lineHeight: 1.25, theme: palette.current,
    });
    view.current = terminal;
    const fit = new xterm.FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const releaseStyles = adoptTerminalStyles(element.querySelector('.xterm-screen')!);
    // Terminal output must not create links or write the local clipboard.
    terminal.parser.registerOscHandler(8, () => true);
    terminal.parser.registerOscHandler(52, () => true);
    // xterm's selection is not the page's: ⌘C / Ctrl+C copy it here, and Ctrl+C without one goes to the terminal as an
    // interrupt. ⌘V / Ctrl+V are left to the browser, whose paste event xterm takes (outside a secure context as well).
    terminal.attachCustomKeyEventHandler(event => {
      // An IME's keydown (229) says nothing: its text is taken instead (typed, below).
      const mods = armedNow.current;
      if ((mods.ctrl || mods.alt) && event.type === 'keydown' && !event.isComposing && event.keyCode !== 229
        && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const bytes = keyBytes(event.key, mods, terminal.modes.applicationCursorKeysMode);
        if (bytes !== undefined) {
          event.preventDefault();
          sendArmed(terminal, event.key, mods, bytes);
          return false;
        }
      }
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
    // A soft keyboard's text after a sticky modifier: insertText is replaced by the modified bytes; a composed word
    // (Gboard composes even a single letter) cannot be stopped, so its first letter is sent modified at once and taken
    // off the word when the IME commits it (`consumed`, onData below).
    let consumed = '';
    const typed = (event: InputEvent) => {
      const mods = armedNow.current;
      if (!(mods.ctrl || mods.alt) || !event.data) return;
      if (event.inputType === 'insertText') {
        event.preventDefault();
        const { bytes, key } = withFirstKey(event.data, mods);
        sendArmed(terminal, key, mods, bytes);
      } else if (event.inputType === 'insertCompositionText') {
        const [key] = [...event.data];
        sendArmed(terminal, key, mods, keyBytes(key, mods, false) ?? key);
        consumed = key;
      }
    };
    element.addEventListener('beforeinput', typed, true);
    const textarea = terminal.textarea!;
    // On Linux (Android too) xterm puts a selection into its input field, selected, for the primary selection. The next
    // composition replaces it, and xterm, counting from the field's old end, sends nothing: the composed word is lost.
    // A phone has no primary selection: the field is emptied at once.
    const dropSelection = () => {
      if (onAPhone.current && textarea.selectionStart !== textarea.selectionEnd) textarea.value = '';
    };
    textarea.addEventListener('select', dropSelection);
    const focused = () => setTyping(true);
    const blurred = () => setTyping(false);
    textarea.addEventListener('focus', focused);
    textarea.addEventListener('blur', blurred);
    textarea.enterKeyHint = 'send';

    const close = () => {
      if (!ended) void call(transport, 'closeTerminal', { ...address(), ...(host && { host }) }).catch(() => undefined);
      ended = true;
    };
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    // Set while the run tries to attach its terminal again; the connection bar's 「立即重试」 starts the next attempt now
    // instead of after the pause.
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
    /** Tries again after a growing pause until the host's grace is over. */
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
    const start = () => {
      if (signal.aborted) return;
      const attaching = host;
      const mine = ++attempt;
      if (attaching) channel = randomUuid();
      readyTimer = setTimeout(() => attaching ? reconnect() : finish('error', '终端连接超时。'), connectionTimeoutMs);
      void call(transport, 'openTerminal', {
        ...address(), ...dimensions(terminal),
        ...(attaching ? { attach: { terminal: attaching, since: received } }
          : tab.session && { id: tab.session.id, ...(tab.session.path && { path: tab.session.path }) }),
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
    // 「超过上限」 stays when the queue drains: what was queued before it (the resize sent on ready, say) finishing says
    // nothing about it. A resize is no input: the note itself refits the terminal.
    const clearRefusal = () => setInputNotice(current => current === queueFullText || current === tooLargeText ? '' : current);
    /**
     * All of one input's commands (a paste's requests), or none when they do not fit: half a paste would run its
     * complete lines and drop the rest.
     */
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
          // Input fails first when the network went (the stream may take its idle timeout to end): the terminal is
          // attached again, not ended; the input is lost.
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
        // The host's buffer is bounded, and a detach can outlast it.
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
        // A host that names no terminal ends the session with the stream.
        if (host) return reconnect();
        ended = true;
        finish('exited', '终端连接已断开。');
      }
    });
    const onData = terminal.onData(input => {
      let data = input;
      if (consumed) {
        // The first data after a composition began with a sticky modifier is that composition, committed.
        if (data.startsWith(consumed)) data = data.slice(consumed.length);
        consumed = '';
        if (!data) return;
      }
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
    // A hidden run has no size: it fits once shown. xterm drops the selection when the rows change, and on a phone they
    // change whenever the soft keyboard opens or closes (a double tap opens it), so a selection whose columns stay is
    // put back.
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      const kept = onAPhone.current ? terminal.getSelectionPosition() : undefined;
      const cols = terminal.cols;
      fit.fit();
      if (kept && terminal.cols === cols && !terminal.hasSelection()) {
        terminal.select(kept.start.x, kept.start.y, (kept.end.y - kept.start.y) * cols + kept.end.x - kept.start.x);
      }
      terminal.refresh(0, terminal.rows - 1);
    };
    refit.current = resize;
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    // The host keeps the terminals of a page that goes away (a reload too) for a page to attach.
    if (host) deadline = Date.now() + reconnectMs;
    start();
    return () => {
      clearTimeout(readyTimer);
      clearTimeout(retryTimer);
      clearTimeout(hintTimer.current);
      clearTimeout(press.current?.timer);
      controller.abort();
      link.dispose();
      close();
      unsubscribe();
      element.removeEventListener('beforeinput', typed, true);
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      terminal.dispose();
      releaseStyles();
      view.current = undefined;
      refit.current = undefined;
    };
  // A run's session and connection do not change under it.
  }, []);

  const { scrollback, cursorStyle, cursorBlink, fontFamily, fontSize: size } = options;
  useEffect(() => {
    const terminal = view.current;
    if (!terminal) return;
    const next = { scrollback, cursorStyle, cursorBlink, fontFamily, fontSize: size };
    const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => terminal.options[key as keyof typeof next] !== value));
    if (!Object.keys(changed).length) return;
    terminal.options = changed as ITerminalOptions;
    if ('fontFamily' in changed || 'fontSize' in changed) refit.current?.();
    if ('fontSize' in changed && phone && shown) say(`字号 ${size} · 约 ${terminal.cols} 列`);
  }, [scrollback, cursorStyle, cursorBlink, fontFamily, size]);
  // xterm rewrites its colour rules, which adoptTerminalStyles carries over.
  useEffect(() => {
    const terminal = view.current;
    if (terminal && terminal.options.theme !== colors) terminal.options.theme = colors;
  }, [colors]);

  // The tab shown takes the keyboard: a focused cursor blinks.
  useEffect(() => { if (shown && tab.status === 'ready') view.current?.focus(); }, [shown]);
  useEffect(() => {
    if (shown) return;
    setMenu(undefined);
    setSnapshot(undefined);
  }, [shown]);
  // They lie over the panel as the drawer does.
  useBackLayer('drawer', phone && Boolean(menu), () => setMenu(undefined));
  useBackLayer('drawer', Boolean(snapshot), () => closeSnapshot());

  function menuAt(x: number, y: number) {
    const terminal = view.current;
    const box = run.current?.getBoundingClientRect();
    if (!terminal || !box) return;
    setMenu({ x: x - box.left, y: y - box.top, selection: terminal.hasSelection() });
  }
  function openMenu(event: ReactMouseEvent) {
    // The browser's menu knows nothing of xterm's selection (Android's long press brings it too).
    event.preventDefault();
    menuAt(event.clientX, event.clientY);
  }
  // WebKit fires no contextmenu for a long press. The mouse events its release may make are swallowed: a mousedown
  // would start a new selection in xterm (dropping the one the menu is for), a click would land on an item. They come
  // before the next finger's pointerdown, or soon after the release.
  function pressStart(event: ReactPointerEvent) {
    if (!phone || event.pointerType !== 'touch') return;
    pressEnd();
    const { pointerId: id, clientX: x, clientY: y } = event;
    press.current = { id, x, y, timer: setTimeout(() => {
      press.current = undefined;
      menuAt(x, y);
      const mouse = ['mousedown', 'mouseup', 'click'] as const;
      const swallow = (compat: MouseEvent) => {
        compat.preventDefault();
        compat.stopPropagation();
      };
      const released = () => setTimeout(stop, 600);
      const stop = () => {
        for (const type of mouse) window.removeEventListener(type, swallow, true);
        window.removeEventListener('pointerdown', stop, true);
        window.removeEventListener('pointerup', released, true);
        window.removeEventListener('pointercancel', released, true);
      };
      for (const type of mouse) window.addEventListener(type, swallow, true);
      window.addEventListener('pointerdown', stop, true);
      window.addEventListener('pointerup', released, true);
      window.addEventListener('pointercancel', released, true);
    }, longPressMs) };
  }
  function pressMove(event: ReactPointerEvent) {
    const held = press.current;
    if (held?.id === event.pointerId && Math.hypot(event.clientX - held.x, event.clientY - held.y) > longPressSlop) pressEnd();
  }
  function pressEnd() {
    clearTimeout(press.current?.timer);
    press.current = undefined;
  }
  // On a phone the menu leaves the soft keyboard as it was.
  function act(work: (terminal: Terminal) => void) {
    const terminal = view.current;
    setMenu(undefined);
    if (!terminal) return;
    work(terminal);
    if (!phone) terminal.focus();
  }
  const copied = (text: string) => say(`已复制 ${lineCount(text)} 行`);
  function copyOut(text: string) {
    setInputNotice('');
    void copyText(text).then(() => copied(text), () => setInputNotice('浏览器拒绝了复制，请重试。'));
  }
  // The keyboard goes away so nothing typed reaches the terminal under the view; closing gives it back only to a
  // terminal that had it.
  function openSnapshot(terminal: Terminal) {
    const { background, foreground, selectionBackground } = terminal.options.theme ?? {};
    const rows = bufferLines(terminal, 0, terminal.buffer.active.length);
    setSnapshot({
      all: rows.join('\n'), text: rows.slice(-snapshotRows).join('\n'), rows: rows.length, typing: document.activeElement === terminal.textarea,
      look: { background, color: foreground, lineHeight: terminal.options.lineHeight, '--snapshot-selection': selectionBackground } as CSSProperties,
    });
    terminal.blur();
  }
  function closeSnapshot() {
    if (snapshot?.typing) view.current?.focus();
    setSnapshot(undefined);
  }
  // Reading the clipboard needs a secure context and the browser's permission; ⌘V / Ctrl+V need neither, so the note
  // names the keys once the read is refused. A phone has no keys to name: its app reads the clipboard for the page (the
  // Android app refuses the page's own read), else the soft keyboard's own clipboard pastes.
  const readable = clipboardReadable();
  async function paste(terminal: Terminal) {
    setInputNotice('');
    try {
      const text = await readClipboardText();
      if (text) terminal.paste(text);
      else if (phone) say('剪贴板里没有可粘贴的文字。');
    } catch { setInputNotice(phone ? phonePasteText : `浏览器不允许读取剪贴板，请按 ${pasteKeys} 粘贴。`); }
  }
  function pressKey(key: string) {
    const terminal = view.current;
    if (!terminal) return;
    const mods = armedNow.current;
    const bytes = keyBytes(key, mods, terminal.modes.applicationCursorKeysMode) ?? key;
    if (mods.ctrl || mods.alt) sendArmed(terminal, key, mods, bytes);
    else terminal.input(bytes, true);
  }
  function toggleKeyboard() {
    const terminal = view.current;
    if (typing) terminal?.textarea?.blur();
    else terminal?.focus();
  }

  const ended = tab.status === 'exited' || tab.status === 'error';
  const waiting = [armed.ctrl && 'Ctrl', armed.alt && 'Alt'].filter(Boolean).join('、');
  return <div className="workspace-shell-run" hidden={!active} ref={run}>
    {ended ? <div className="workspace-shell-controls">
      <span role="status">{tab.notice}</span>
      <button type="button" onClick={onRestart}>重新启动</button>
    </div> : tab.status === 'reconnecting' && tab.notice ? <div className="workspace-shell-controls">
      <span role="status">{tab.notice}</span>
    </div> : phone && tab.status === 'reconnecting' ? <div className="workspace-shell-controls">
      <span role="status">{disconnectedText}</span>
      {/* Retries every link that is down, this terminal's with them. */}
      <button type="button" onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={retryConnections}>重新连接</button>
    </div> : <span className="shell-visually-hidden" role="status">{tab.status === 'ready' ? '已连接' : '正在连接…'}</span>}
    {inputNotice && !phone && <p className="workspace-shell-info" role="alert">{inputNotice}</p>}
    <div className="workspace-shell-terminal" ref={container} onContextMenu={openMenu} onPointerDown={pressStart}
      onPointerMove={pressMove} onPointerUp={pressEnd} onPointerCancel={pressEnd} />
    {phone && !ended && <>
      <div className="workspace-shell-hint" aria-live="polite">
        {snapshot ? null : inputNotice ? <span role="alert">{inputNotice}</span> : waiting ? `${waiting} 已按下，作用于下一个键` : hint}
      </div>
      <KeyBar armed={armed} disabled={tab.status !== 'ready'} typing={typing} onKey={pressKey} onPaste={() => {
        if (view.current) void paste(view.current);
      }} onModifier={name => arm({ ...armedNow.current, [name]: !armedNow.current[name] })} onKeyboard={toggleKeyboard} />
    </>}
    {menu && <TerminalMenu at={menu} bounds={run} phone={phone} onClose={focus => {
      setMenu(undefined);
      if (focus) view.current?.focus();
    }} items={phone ? [
      { label: '复制', disabled: !menu.selection, run: () => act(terminal => copySelection(terminal, setInputNotice, false, copied)) },
      { label: '粘贴', disabled: tab.status !== 'ready', run: () => act(terminal => void paste(terminal)) },
      { label: '全选', run: () => act(terminal => terminal.selectAll()) },
      { label: '复制全部可见内容', run: () => act(terminal => copyOut(visibleText(terminal))) },
      { label: '选择文字', run: () => act(openSnapshot) },
      { label: '清屏', run: () => act(terminal => terminal.clear()) },
    ] : [
      { label: '复制', keys: copyKeys, disabled: !menu.selection, run: () => act(terminal => copySelection(terminal, setInputNotice)) },
      { label: '粘贴', keys: pasteKeys, disabled: tab.status !== 'ready' || !readable,
        title: readable ? undefined : `此页面不能读取剪贴板，请按 ${pasteKeys} 粘贴`, run: () => act(terminal => void paste(terminal)) },
      { label: '全选', run: () => act(terminal => terminal.selectAll()) },
      { label: '清屏', run: () => act(terminal => terminal.clear()) },
    ]} />}
    {snapshot && <TextSnapshot snapshot={snapshot} font={{ fontFamily: options.fontFamily, fontSize: options.fontSize }}
      status={inputNotice ? <span role="alert">{inputNotice}</span> : hint} onCopy={copyOut}
      onEmpty={() => say('没有选中文字：先长按文字选中一段。')} onClose={closeSnapshot} />}
  </div>;
}

/**
 * `rows`: how many the whole buffer has; `text` is the last snapshotRows of them. `typing`: the terminal had the
 * keyboard.
 */
type Snapshot = { all: string; text: string; rows: number; typing: boolean; look: CSSProperties };

/**
 * The terminal's buffer as plain text over the run, which a finger selects the system's way. Its colours and font are
 * set from script, which the page's CSP allows (style-src 'self'); output after it opened stays out.
 */
function TextSnapshot({ snapshot, font, status, onCopy, onEmpty, onClose }: {
  snapshot: Snapshot; font: CSSProperties; status: ReactNode; onCopy: (text: string) => void; onEmpty: () => void; onClose: () => void;
}) {
  const text = useRef<HTMLPreElement>(null);
  // The selection when the finger touched 复制所选: the tap may clear it before its click.
  const touched = useRef('');
  useLayoutEffect(() => {
    const element = text.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);
  const selected = () => text.current ? selectedIn(text.current) : '';
  function copySelected() {
    const value = selected() || touched.current;
    touched.current = '';
    if (value) onCopy(value);
    else onEmpty();
  }
  const keep = { onPointerDown: keepFocus, onMouseDown: keepFocus };
  return <section className="workspace-shell-snapshot" aria-label="选择文字">
    <div className="workspace-shell-snapshot-head">
      <span>快照 · 不随终端更新</span>
      <button type="button" className="workspace-shell-key" {...keep} onPointerDown={event => {
        keepFocus(event);
        touched.current = selected();
      }} onClick={copySelected}>复制所选</button>
      <button type="button" className="workspace-shell-key" {...keep} onClick={() => onCopy(snapshot.all)}>复制全部</button>
      <button type="button" className="workspace-shell-key" {...keep} onClick={onClose}>关闭</button>
    </div>
    {snapshot.rows > snapshotRows && <p className="workspace-shell-snapshot-note" role="note">
      只显示最后 {snapshotRows} 行（共 {snapshot.rows} 行），「复制全部」复制全部内容。</p>}
    <pre ref={text} style={{ ...snapshot.look, ...font }}>{snapshot.text}</pre>
    <div className="workspace-shell-hint" aria-live="polite">{status}</div>
  </section>;
}

const keyboardIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="1.5" y="3" width="13" height="7.5" rx="1.25" />
  <path d="M4 5.5h.01M6.5 5.5h.01M9 5.5h.01M11.5 5.5h.01M5 8h6M6 13l2 1.5 2-1.5" /></svg>;

/** [label, accessible name, KeyboardEvent key] */
const barKeys: [string, string, string][] = [
  ['Esc', 'Esc', 'Escape'], ['Tab', 'Tab', 'Tab'],
];
const barMoves: [string, string, string][] = [
  ['↑', '上', 'ArrowUp'], ['↓', '下', 'ArrowDown'], ['←', '左', 'ArrowLeft'], ['→', '右', 'ArrowRight'],
  ['|', '|', '|'], ['~', '~', '~'], ['/', '/', '/'], ['-', '-', '-'],
];

/** The keys a soft keyboard lacks; its own toggle stays at the end, not scrolling away. */
function KeyBar({ armed, disabled, typing, onKey, onModifier, onPaste, onKeyboard }: {
  armed: Modifiers; disabled: boolean; typing: boolean; onKey: (key: string) => void;
  onModifier: (name: keyof Modifiers) => void; onPaste: () => void; onKeyboard: () => void;
}) {
  const key = ([label, name, value]: [string, string, string]) => <button key={value} type="button" className="workspace-shell-key"
    aria-label={name === label ? undefined : name} disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus}
    onClick={() => onKey(value)}>{label}</button>;
  const modifier = (name: keyof Modifiers, label: string) => <button type="button" className="workspace-shell-key" aria-pressed={armed[name]}
    disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => onModifier(name)}>{label}</button>;
  return <div className="workspace-shell-keybar" role="toolbar" aria-label="按键条">
    <div className="workspace-shell-keys">
      {barKeys.map(key)}
      {modifier('ctrl', 'Ctrl')}
      {modifier('alt', 'Alt')}
      {barMoves.map(key)}
      <button type="button" className="workspace-shell-key" disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus}
        onClick={onPaste}>粘贴</button>
    </div>
    <button type="button" className="workspace-shell-key workspace-shell-keyboard" aria-label={typing ? '收起键盘' : '打开键盘'}
      title={typing ? '收起键盘' : '打开键盘'} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onKeyboard}>{keyboardIcon}</button>
  </div>;
}

type MenuItem = { label: string; keys?: string; disabled?: boolean; title?: string; run: () => void };

/** On a phone it takes no focus, so the soft keyboard stays where it is. */
function TerminalMenu({ at, bounds, items, phone, onClose }: {
  at: { x: number; y: number }; bounds: RefObject<HTMLDivElement | null>; items: MenuItem[]; phone: boolean; onClose: (focus: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const element = box.current;
    const outer = bounds.current;
    if (!element || !outer) return;
    element.style.left = `${Math.max(4, Math.min(at.x, outer.clientWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, outer.clientHeight - element.offsetHeight - 4))}px`;
    if (!phone) element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [at, bounds, phone]);
  useEffect(() => {
    if (!phone) return;
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close.current(false); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [phone]);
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
  const keep = phone ? { onPointerDown: keepFocus, onMouseDown: keepFocus } : {};
  return <div ref={box} className="shell-group-popover workspace-shell-context" role="menu" aria-label="终端菜单"
    // -1: a click on a disabled item keeps the focus in the menu.
    tabIndex={-1} onKeyDown={move} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(false); }} {...keep}>
    {items.map(item => <button key={item.label} type="button" role="menuitem" className="shell-button" disabled={item.disabled}
      title={item.title} aria-keyshortcuts={item.keys?.replace('⌘', 'Meta+').replace('Ctrl', 'Control')} onClick={item.run} {...keep}>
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

/** xterm is a chunk of its own, fetched when the first terminal starts. */
const loadXterm = () => Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]).then(([{ Terminal }, { FitAddon }]) => {
  const xterm = { Terminal, FitAddon };
  return (props: RunProps) => <TerminalRun xterm={xterm} {...props} />;
});

/** One per `lazy`: a new view per run would restart its load. */
const runViews = new WeakMap<Lazy, ComponentType<RunProps>>();

function LazyRun({ lazy, ...props }: RunProps & { lazy: Lazy }) {
  let View = runViews.get(lazy);
  if (!View) runViews.set(lazy, View = lazy.view(loadXterm, ({ active }, failed) => <div className="workspace-shell-run" hidden={!active}>
    {failed ? <div className="workspace-shell-empty">
      <p role="alert">{lazy.copy.failed('终端')}：{lazy.copy.why}</p>
      <button type="button" onClick={() => location.reload()}>{lazy.copy.reload}</button>
    </div> : <p className="workspace-shell-info" role="status">{lazy.copy.loading('终端')}</p>}
  </div>));
  return <View {...props} />;
}

/** sessionStorage: a new window starts none. */
const storageKey = (origin: string) => `polyforge.workspace-shell.${origin}`;
type Kept = { n: number; host: string; session?: Session };

function keptTabs(origin: string): Tab[] {
  try {
    const rows: unknown = JSON.parse(sessionStorage.getItem(storageKey(origin)) ?? '[]');
    if (!Array.isArray(rows)) return [];
    return rows.filter((row): row is Kept => typeof row?.n === 'number' && Number.isInteger(row.n) && row.n > 0 &&
      typeof row.host === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.host) &&
      (row.session === undefined || (typeof row.session?.id === 'string' && typeof row.session?.cwd === 'string' &&
        (row.session.path === undefined || typeof row.session.path === 'string'))))
      .slice(0, maxTerminals)
      .map(row => ({ n: row.n, host: row.host, session: row.session, run: randomUuid(), status: 'reconnecting', notice: '正在接回终端…' }));
  } catch { return []; }
}

function keepTabs(origin: string, tabs: Tab[]) {
  const rows: Kept[] = tabs.filter(tab => tab.host && tab.status !== 'exited' && tab.status !== 'error')
    .map(tab => ({ n: tab.n, host: tab.host!, ...(tab.session && { session: tab.session }) }));
  try {
    if (rows.length) sessionStorage.setItem(storageKey(origin), JSON.stringify(rows));
    else sessionStorage.removeItem(storageKey(origin));
  } catch { /* A reload then starts fresh terminals; the host reaps the old ones. */ }
}

/**
 * Mounted once per host connection and hidden while another panel is shown, so its terminals keep running; they end
 * with the connection or the page. An ended terminal keeps its tab until it is restarted or closed. The running tabs
 * are kept in sessionStorage: after a reload the panel attaches their terminals again. 「终端 1」 starts in the workspace
 * root (the host's PF_STATION_WORKSPACE); HOME stays the host's own.
 */
export function WorkspaceShell({ session, transport, connection, origin, station, onClose, hidden, preferences, theme, request, lazy }: {
  session?: Session; transport: Transport; connection?: string; onClose: () => void; hidden: boolean;
  /** `origin` is what its kept tabs go by; `station` its name, which a rename changes. */
  origin: string; station: string;
  /** One terminal per `serial`. */
  request?: { at: Session; serial: number };
  preferences: TerminalPreferences;
  theme: Theme;
  lazy: Lazy;
}) {
  const panelId = useId();
  const [tabs, setTabs] = useState<Tab[]>(() => connection ? keptTabs(origin) : []);
  const [active, setActive] = useState<number | undefined>(() => tabs[0]?.n);
  const numbered = useRef(Math.max(0, ...tabs.map(tab => tab.n)));
  const started = useRef(tabs.length > 0);
  useEffect(() => { if (connection) keepTabs(origin, tabs); }, [connection, origin, tabs]);
  const menu = useRef<HTMLDetailsElement>(null);
  const full = tabs.length >= maxTerminals;
  const phone = usePhone();
  // Undefined until pressed: then 设置's 字号 stays out of it.
  const [fontSize, setFontSize] = useState<number>();
  const size = fontSize ?? preferences.terminalFontSize;
  const resize = (step: number) => setFontSize(Math.min(phoneFontSizes.max, Math.max(phoneFontSizes.min, size + step)));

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

  // Before the first-start effect below: a panel opened for a request starts only the terminal asked for.
  const served = useRef<number>(undefined);
  useEffect(() => {
    if (!request || !connection || served.current === request.serial) return;
    served.current = request.serial;
    started.current = true;
    create(request.at);
  }, [request, connection]);

  // Opening Shell starts a terminal once; after the last tab is closed it waits for 「新建终端」.
  useEffect(() => {
    if (hidden || !connection || started.current) return;
    started.current = true;
    create();
  }, [hidden, connection]);

  const fullTitle = `每个页面最多 ${maxTerminals} 个终端`;
  const pick = (at?: Session) => {
    if (menu.current) menu.current.open = false;
    create(at);
  };
  const actions = connection && <>
    <button type="button" className="shell-button shell-icon-button" aria-label="新建终端" title={full ? fullTitle : '新建终端（工作空间根目录）'}
      disabled={full} onClick={() => create()}>{plusIcon}</button>
    <details ref={menu} className="shell-group-menu workspace-shell-menu" {...menuClosing}>
      <summary className="shell-button shell-icon-button" aria-label="新建终端的位置" title="新建终端的位置">{chevronIcon}</summary>
      <div className="shell-group-popover" role="menu" aria-label="新建终端的位置">
        <button type="button" role="menuitem" className="shell-button" disabled={full} title={full ? fullTitle : undefined}
          onClick={() => pick()}>在工作空间根目录新建终端</button>
        <button type="button" role="menuitem" className="shell-button" disabled={full || !session}
          title={full ? fullTitle : session ? session.cwd : '先打开一个会话'} onClick={() => pick(session)}>在会话目录新建终端</button>
      </div>
    </details>
    {phone && <>
      <button type="button" className="shell-button shell-icon-button workspace-shell-font" aria-label="缩小字号" title="缩小字号"
        disabled={size <= phoneFontSizes.min} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => resize(-1)}>A−</button>
      <button type="button" className="shell-button shell-icon-button workspace-shell-font" aria-label="放大字号" title="放大字号"
        disabled={size >= phoneFontSizes.max} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => resize(1)}>A+</button>
    </>}
  </>;

  const shown = tabs.findIndex(tab => tab.n === active);
  const palette = terminalTheme(preferences.terminalTheme, theme);
  return <aside className="shell-sidepanel shell-shell-panel workspace-shell" aria-label="终端" hidden={hidden} data-phone={phone || undefined}
    style={terminalPanelStyle(palette)}>
    <SidePanelTabs label="终端" panelId={panelId} active={String(active ?? '')} onSelect={id => setActive(Number(id))} onClose={close}
      tabs={tabs.map(tab => ({
        id: String(tab.n), label: `终端 ${tab.n}`, closeLabel: `关闭终端 ${tab.n}（结束其中的进程）`,
        title: `${station} · ${tab.session ? tab.session.cwd : '工作空间根目录'} · ${statusLabel[tab.status]}`,
        badge: <span className="workspace-shell-dot" data-status={tab.status === 'reconnecting' ? 'connecting' : tab.status} role="img"
          aria-label={statusLabel[tab.status]} />,
      }))}
      actions={actions} closeIcon={closeIcon} collapseLabel="关闭终端栏" onCollapse={onClose} />
    <div id={panelId} className="workspace-shell-panel" role="tabpanel"
      {...(shown >= 0 ? { 'aria-labelledby': sidePanelTabId(panelId, shown) } : { 'aria-label': '终端' })}>
      {connection && tabs.map(tab => <LazyRun key={tab.run} lazy={lazy} tab={tab} active={tab.n === active} shown={!hidden && tab.n === active}
        phone={phone} fontSize={phone ? fontSize : undefined} preferences={preferences} colors={palette.colors} transport={transport}
        connection={connection} onStatus={report} onHost={attached}
        onRestart={() => restart(tab.n)} />)}
      {!connection ? <p className="workspace-shell-info">连接主机后可使用终端。</p> : !tabs.length &&
        <div className="workspace-shell-empty">
          <p>没有打开的终端。终端以主机账户权限运行。</p>
          <button type="button" onClick={() => create()}>新建终端</button>
        </div>}
    </div>
  </aside>;
}
