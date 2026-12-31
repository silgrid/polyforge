import type { FitAddon } from '@xterm/addon-fit';
import type { ITerminalOptions, ITheme, Terminal } from '@xterm/xterm';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  ComponentType, CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode,
  SyntheticEvent,
} from 'react';
import { retryConnections } from '@polyforge/ui/kit/browser';
import type { Transport } from '@polyforge/contract';
import { randomUuid } from '@polyforge/contract';
import { copyText } from '@polyforge/ui/kit/browser';
import { menuClosing } from '@polyforge/ui/kit/browser';
import { useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { clipboardReadable, readClipboardText } from '@polyforge/ui/kit/browser';
import { terminalFontFamily } from '@polyforge/ui/kit/state';
import type { TerminalPreferences } from '@polyforge/ui/kit/state';
import { ContextMenu, SidePanelTabs, sidePanelTabId, toast } from '@polyforge/ui/kit/components';
import { terminalPanelStyle, terminalTheme } from '@polyforge/ui/kit/state';
import { connectTerminal } from './terminal-connection.ts';
import { comboLabel, keyBytes, withFirstKey } from './terminal-keys.ts';
import type { Modifiers } from './terminal-keys.ts';
import type { Theme } from '@polyforge/ui/kit/theme';
import '@xterm/xterm/css/xterm.css';
import './workspace-shell.css';

type Lazy = {
  view: <P extends object>(load: () => Promise<ComponentType<P>>, standin: (props: P, failed: boolean) => ReactNode) => ComponentType<P>;
  copy: { loading: (what: string) => string; failed: (what: string) => string; why: string; reload: string };
};

type Session = { id: string; cwd: string; path?: string };
type Status = 'connecting' | 'reconnecting' | 'ready' | 'exited' | 'error';
type Tab = { n: number; run: string; session?: Session; status: Status; notice: string; host?: string; focusOnReady?: boolean };

const maxTerminals = 4;
const statusLabel: Record<Status, string> = { connecting: '正在连接', reconnecting: '正在重新连接', ready: '运行中', exited: '已退出', error: '出错' };
const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const copyKeys = mac ? '⌘C' : 'Ctrl+C';
const pasteKeys = mac ? '⌘V' : 'Ctrl+V';

const phoneFontSizes = { min: 10, max: 20 } as const;
/** WebKit fires no contextmenu for a long press. */
const longPressMs = 500;
const longPressSlop = 8;
const hintMs = 4_000;
const disconnectedText = '已断开 · 30 分钟内重新连上可接着用';
const phonePasteText = '无法读取剪贴板，请用输入法自带的剪贴板粘贴。';
const noModifiers: Modifiers = { ctrl: false, alt: false };
const keepFocus = (event: SyntheticEvent) => event.preventDefault();

function terminalOptions(preferences: TerminalPreferences) {
  return {
    scrollback: preferences.terminalScrollback, cursorStyle: preferences.terminalCursorStyle, cursorBlink: preferences.terminalCursorBlink,
    fontFamily: terminalFontFamily(preferences), fontSize: preferences.terminalFontSize,
  };
}

/** The CSP (style-src 'self') refuses xterm's <style> elements; a constructed stylesheet is not governed by it. */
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

function copySelection(terminal: Terminal, notify: (text: string) => void, clear = false, done?: (text: string) => void) {
  const text = terminal.getSelection();
  if (!text) return;
  notify('');
  void copyText(text).then(() => {
    if (clear) terminal.clearSelection();
    done?.(text);
  }, () => notify('浏览器拒绝了复制，请重试。'));
}

function bufferLines(terminal: Terminal, from: number, to: number): string[] {
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  for (let y = from; y < to; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    const text = line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
    else rows.push(text);
  }
  while (rows.length && !rows.at(-1)!.trim()) rows.pop();
  return rows;
}

const visibleText = (terminal: Terminal) =>
  bufferLines(terminal, terminal.buffer.active.viewportY, terminal.buffer.active.viewportY + terminal.rows).join('\n');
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

function typingElsewhere(terminal: Element): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && !terminal.contains(active)
    && active.matches('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), [contenteditable="true"]');
}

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
  const onAPhone = useRef(phone);
  onAPhone.current = phone;
  const [armed, setArmedState] = useState<Modifiers>(noModifiers);
  const armedNow = useRef<Modifiers>(noModifiers);
  const [hint, setHint] = useState('');
  const hintTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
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
    // ⌘V / Ctrl+V are left to the browser, whose paste event works outside a secure context too.
    terminal.attachCustomKeyEventHandler(event => {
      // An IME's keydown (229) says nothing: its text is taken instead.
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
    // Gboard composes even a single letter and cannot be stopped: send the letter modified, take it off the committed word.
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
    // On Linux and Android xterm puts a selection into its input field; the next composition replaces it and is lost.
    const dropSelection = () => {
      if (onAPhone.current && textarea.selectionStart !== textarea.selectionEnd) textarea.value = '';
    };
    textarea.addEventListener('select', dropSelection);
    const focused = () => setTyping(true);
    const blurred = () => setTyping(false);
    textarea.addEventListener('focus', focused);
    textarea.addEventListener('blur', blurred);
    textarea.enterKeyHint = 'send';

    // xterm drops the selection when the rows change, as a phone's soft keyboard makes them.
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
    let wantFocus = Boolean(tab.focusOnReady);
    const link = connectTerminal({
      transport, connection, run: tab.run, session: tab.session, host: tab.host, size: () => dimensions(terminal),
      onOutput: data => terminal.write(data),
      onHost: host => reportHost.current(tab.run, host),
      onStatus: (status, message) => {
        terminal.options.disableStdin = status !== 'ready';
        report.current(tab.run, status, message);
        if (status === 'ready' && wantFocus) {
          wantFocus = false;
          if (!element.closest('[hidden]') && !typingElsewhere(element)) terminal.focus();
        }
      },
      onNotice: setInputNotice,
    });
    const onData = terminal.onData(input => {
      let data = input;
      if (consumed) {
        if (data.startsWith(consumed)) data = data.slice(consumed.length);
        consumed = '';
        if (!data) return;
      }
      link.send(data);
    });
    const onResize = terminal.onResize(link.resize);
    return () => {
      clearTimeout(hintTimer.current);
      clearTimeout(press.current?.timer);
      link.dispose();
      element.removeEventListener('beforeinput', typed, true);
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      terminal.dispose();
      releaseStyles();
      view.current = undefined;
      refit.current = undefined;
    };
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
  useEffect(() => {
    const terminal = view.current;
    if (terminal && terminal.options.theme !== colors) terminal.options.theme = colors;
  }, [colors]);

  useEffect(() => { if (shown && tab.status === 'ready') view.current?.focus(); }, [shown]);
  useEffect(() => {
    if (shown) return;
    setMenu(undefined);
    setSnapshot(undefined);
  }, [shown]);
  useBackLayer('drawer', phone && Boolean(menu), () => setMenu(undefined));
  useBackLayer('drawer', Boolean(snapshot), () => closeSnapshot());

  function menuAt(x: number, y: number) {
    const terminal = view.current;
    if (!terminal) return;
    setMenu({ x, y, selection: terminal.hasSelection() });
  }
  function openMenu(event: ReactMouseEvent) {
    event.preventDefault();
    menuAt(event.clientX, event.clientY);
  }
  // The release of a long press makes mouse events: they would start a selection or click an item.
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
  function act(work: (terminal: Terminal) => void) {
    const terminal = view.current;
    if (!terminal) return;
    work(terminal);
    if (!phone) terminal.focus();
  }
  const copied = (text: string) => say(`已复制 ${lineCount(text)} 行`);
  function copyOut(text: string) {
    setInputNotice('');
    void copyText(text).then(() => copied(text), () => setInputNotice('浏览器拒绝了复制，请重试。'));
  }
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
  // Reading the clipboard needs a secure context and permission; ⌘V / Ctrl+V need neither.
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
    {menu && <ContextMenu className="workspace-shell-context" label="终端菜单" at={menu} bounds={run} keepFocus={phone} onClose={focus => {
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

type Snapshot = { all: string; text: string; rows: number; typing: boolean; look: CSSProperties };

/** Colours and font are set from script, which the CSP allows. */
function TextSnapshot({ snapshot, font, status, onCopy, onEmpty, onClose }: {
  snapshot: Snapshot; font: CSSProperties; status: ReactNode; onCopy: (text: string) => void; onEmpty: () => void; onClose: () => void;
}) {
  const text = useRef<HTMLPreElement>(null);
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
      <button type="button" className="workspace-shell-key" data-tap {...keep} onPointerDown={event => {
        keepFocus(event);
        touched.current = selected();
      }} onClick={copySelected}>复制所选</button>
      <button type="button" className="workspace-shell-key" data-tap {...keep} onClick={() => onCopy(snapshot.all)}>复制全部</button>
      <button type="button" className="workspace-shell-key" data-tap {...keep} onClick={onClose}>关闭</button>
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

const barKeys: [string, string, string][] = [
  ['Esc', 'Esc', 'Escape'], ['Tab', 'Tab', 'Tab'],
];
const barMoves: [string, string, string][] = [
  ['↑', '上', 'ArrowUp'], ['↓', '下', 'ArrowDown'], ['←', '左', 'ArrowLeft'], ['→', '右', 'ArrowRight'],
  ['|', '|', '|'], ['~', '~', '~'], ['/', '/', '/'], ['-', '-', '-'],
];

function KeyBar({ armed, disabled, typing, onKey, onModifier, onPaste, onKeyboard }: {
  armed: Modifiers; disabled: boolean; typing: boolean; onKey: (key: string) => void;
  onModifier: (name: keyof Modifiers) => void; onPaste: () => void; onKeyboard: () => void;
}) {
  const key = ([label, name, value]: [string, string, string]) => <button key={value} type="button" className="workspace-shell-key" data-tap
    aria-label={name === label ? undefined : name} disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus}
    onClick={() => onKey(value)}>{label}</button>;
  const modifier = (name: keyof Modifiers, label: string) => <button type="button" className="workspace-shell-key" data-tap aria-pressed={armed[name]}
    disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => onModifier(name)}>{label}</button>;
  return <div className="workspace-shell-keybar" role="toolbar" aria-label="按键条">
    <div className="workspace-shell-keys">
      {barKeys.map(key)}
      {modifier('ctrl', 'Ctrl')}
      {modifier('alt', 'Alt')}
      {barMoves.map(key)}
      <button type="button" className="workspace-shell-key" data-tap disabled={disabled} onPointerDown={keepFocus} onMouseDown={keepFocus}
        onClick={onPaste}>粘贴</button>
    </div>
    <button type="button" className="workspace-shell-key workspace-shell-keyboard" data-tap aria-label={typing ? '收起键盘' : '打开键盘'}
      title={typing ? '收起键盘' : '打开键盘'} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onKeyboard}>{keyboardIcon}</button>
  </div>;
}

const closeIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>;
const plusIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>;
const chevronIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5" /></svg>;
const tuckIcon = <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 4.5 8 8l3.5-3.5M3.5 11.5h9" /></svg>;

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
  } catch {}
}

export function WorkspaceShell({ session, transport, connection, origin, station, onClose, hidden, preferences, theme, request, onRequestTaken, lazy }: {
  session?: Session; transport: Transport; connection?: string; onClose: () => void; hidden: boolean;
  origin: string; station: string;
  request?: { at: Session; serial: number };
  onRequestTaken?: (serial: number) => void;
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
  const [fontSize, setFontSize] = useState<number>();
  const size = fontSize ?? preferences.terminalFontSize;
  const resize = (step: number) => setFontSize(Math.min(phoneFontSizes.max, Math.max(phoneFontSizes.min, size + step)));

  function create(at?: Session) {
    if (!connection || tabs.length >= maxTerminals) return;
    const n = ++numbered.current;
    setTabs(current => [...current, { n, run: randomUuid(), session: at, status: 'connecting', notice: '', focusOnReady: true }]);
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
    ? { ...tab, run: randomUuid(), status: 'connecting', notice: '', host: undefined, focusOnReady: true } : tab)));

  useEffect(() => {
    if (!request || !connection) return;
    started.current = true;
    if (tabs.length >= maxTerminals) toast(`每个页面最多 ${maxTerminals} 个终端，先关掉一个再打开。`);
    else create(request.at);
    onRequestTaken?.(request.serial);
  }, [request, connection]);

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
      actions={actions} closeIcon={closeIcon} collapseIcon={tuckIcon} collapseLabel="收起终端（里面的程序照跑）" onCollapse={onClose} />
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
