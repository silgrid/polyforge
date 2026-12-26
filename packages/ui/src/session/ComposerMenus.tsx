// The composer's two menus : 「/」 at the
// start of the message lists the commands (the page's own, then the session's from the host), 「@」 after whitespace lists
// the sessions this one can write to (this host's, then the other hosts') and the files below its working directory. One popup over the message box serves both: ↑↓ move, Tab and Enter
// choose, Esc closes it until the token changes; a touch chooses by tapping.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { SessionCommands } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { buildAtInsertText, buildEntriesFromFiles, extractAtQuery, filterFileEntries } from './file-fuzzy.ts';
import type { FileEntry } from './file-fuzzy.ts';
import { readSessionFileIndex } from '../kit/session-upload.ts';
import { mentionText } from './session-mentions.ts';
import type { MentionRow, SessionMention } from './session-mentions.ts';
import { useMentionSearch } from './useMentionSearch.ts';
import { choiceRuns, filterCommands, groupCommands, paletteCommands, slashQuery } from './slash-commands.ts';
import type { BuiltinCommand, PaletteCommand } from './slash-commands.ts';
import { relativeTime } from '../kit/session-time.ts';
import { call } from '../kit/transport.ts';
import './composer-menu.css';

/** How long a session's command list and file index are shown again without asking the host. */
const fresh = 10_000;
type Loaded<T> = { value?: T; error?: string; loading: boolean; at: number };
/** How an option is chosen: Tab, Enter (a keyboard's), or a tap or click. */
type Choice = 'tab' | 'enter' | 'tap';
const nothing = { loading: false, at: 0 };
/** How many pages of rows each group of the 「@」 menu shows; 「…」 adds one. */
const firstPages = { local: 1, others: 1, files: 1 };
type AtGroup = keyof typeof firstPages;
/** What an arrow key can stop on, by its key: rows that arrive above the marked one leave the mark on it. */
type Option = { key: string } & ({ command: PaletteCommand } | { file: FileEntry } | { mention: MentionRow } | { more: AtGroup });

type Options = {
  transport: Transport; connectionKey: string; sessionId: string;
  draft: string;
  /** The message box; the menus write into it as typing does, so its own undo steps back over a completion. */
  input: RefObject<HTMLTextAreaElement | null>;
  /** The composer takes input (not a read-only or archived session). */
  enabled: boolean;
  /** /new is offered. */
  canCreate: boolean;
  /** On a phone Enter breaks the line (owner 2026-12-05): a tap chooses, Tab still does with a keyboard. */
  phone: boolean;
  /** Runs one of the page's own commands, chosen with Enter or a tap (slash-commands.ts choiceRuns). */
  run: (name: BuiltinCommand['name']) => void;
  /** Takes a session chosen with 「@」; without it the menu lists files only. */
  mention?: (session: SessionMention) => void;
};

/** Replaces `start..end` of the message box as typing would, and leaves the caret `caret` characters into `text`. */
function write(box: HTMLTextAreaElement, start: number, end: number, text: string, caret = text.length) {
  box.focus();
  box.setSelectionRange(start, end);
  // insertText keeps the edit on the native undo stack and fires the input event that updates the controlled value.
  document.execCommand('insertText', false, text);
  box.setSelectionRange(start + caret, start + caret);
}

export function useComposerMenus({ transport, connectionKey, sessionId, draft, input, enabled, canCreate, phone, run, mention }: Options) {
  // Where the caret was in the text the user typed: a draft written from outside the box (「从此处编辑」, the send queue)
  // is not that text, so it opens no 「@」 menu until the user types in it.
  const [caret, setCaret] = useState<{ text: string; at: number }>();
  const [commands, setCommands] = useState<Loaded<SessionCommands>>(nothing);
  const [index, setIndex] = useState<Loaded<{ entries: FileEntry[]; files: number; truncated: boolean }>>(nothing);
  const [dismissed, setDismissed] = useState<string>();
  const [active, setActive] = useState({ token: '', key: '' });
  const [shown, setShown] = useState(firstPages);
  const pageRows = phone ? 5 : 8;
  const popup = useRef<HTMLDivElement>(null);

  const slash = enabled ? slashQuery(draft) : null;
  const at = enabled && slash === null && caret?.text === draft ? extractAtQuery(draft.slice(0, caret.at)) : null;
  const token = slash !== null ? `/${slash}` : at ? `@${at.start}:${at.quoted ? 'q' : 'p'}:${at.query}` : undefined;
  const open = token !== undefined && token !== dismissed;
  const kind = !open ? undefined : slash !== null ? 'slash' : 'at';
  // Esc closes the menu for the word as it is: the next change of it opens the menu again.
  useEffect(() => {
    if (dismissed !== undefined && token !== dismissed) setDismissed(undefined);
  }, [token, dismissed]);

  // The lists are read when their menu opens, and again once they are older than `fresh`.
  useEffect(() => {
    if (kind !== 'slash' || commands.loading || Date.now() - commands.at < fresh) return;
    setCommands(current => ({ ...current, loading: true }));
    call(transport, 'sessionCommands', { key: connectionKey, id: sessionId }).then(
      value => setCommands({ value, loading: false, at: Date.now() }),
      failure => setCommands(current => ({ value: current.value, error: errorText(failure), loading: false, at: Date.now() })));
  }, [kind, commands.loading, commands.at, transport, connectionKey, sessionId]);
  useEffect(() => {
    if (kind !== 'at' || index.loading || Date.now() - index.at < fresh) return;
    setIndex(current => ({ ...current, loading: true }));
    readSessionFileIndex(sessionId, AbortSignal.timeout(30_000)).then(
      ({ files, truncated }) => setIndex({ value: { entries: buildEntriesFromFiles(files), files: files.length, truncated }, loading: false, at: Date.now() }),
      failure => setIndex(current => ({ value: current.value, error: errorText(failure), loading: false, at: Date.now() })));
  }, [kind, index.loading, index.at, sessionId]);

  const palette = useMemo(() => kind === 'slash' ? groupCommands(filterCommands(paletteCommands(commands.value?.commands ?? [],
    { canCreate, canCompact: !commands.value?.unavailable }), slash ?? '')) : undefined,
  [kind, commands.value, canCreate, slash]);
  const files = useMemo(() => kind === 'at' ? filterFileEntries(index.value?.entries ?? [], at?.query ?? '') : undefined,
    [kind, index.value, at?.query]);
  const sessions = useMentionSearch(sessionId, mention && kind === 'at' ? at?.query : undefined);
  // Every word, and every opening, starts from each group's first rows.
  useEffect(() => setShown(firstPages), [token, kind]);
  const page = <T,>(group: AtGroup, rows: readonly T[], option: (row: T) => Option, next?: string): Option[] =>
    [...rows.slice(0, shown[group] * pageRows).map(option), ...(rows.length > shown[group] * pageRows || next ? [{ key: `more:${group}`, more: group }] : [])];
  const mentionOption = (row: MentionRow): Option => ({ key: `s:${row.address}`, mention: row });
  const groups = files && {
    local: page('local', sessions.local.rows, mentionOption),
    others: page('others', sessions.others.rows, mentionOption, sessions.others.next),
    files: page('files', files, file => ({ key: `${file.isDir ? 'd' : 'f'}:${file.path}`, file })),
  };
  const options: Option[] = groups ? [...groups.local, ...groups.others, ...groups.files]
    : palette?.ordered.map(command => ({ key: `${command.source}:${command.name}`, command })) ?? [];
  const count = options.length;
  const marked = active.token === token ? options.findIndex(option => option.key === active.key) : -1;
  const current = Math.max(0, marked);
  // A word's first match is marked as soon as it shows: a session found later joins above it without taking its Enter.
  const first = at?.query && marked < 0 ? options[0]?.key : undefined;
  useEffect(() => {
    if (first !== undefined) setActive({ token: token!, key: first });
  }, [first, token]);

  // The popup is in the top layer (the dock under it scrolls and would clip it), as wide as the composer, its bottom on
  // the composer's top, and never past the pane's top; the chosen row stays in view.
  useLayoutEffect(() => {
    const element = popup.current;
    const form = input.current?.closest('form');
    const pane = form?.closest('.session-view');
    if (!kind || !element || !form || !pane) return;
    const place = () => {
      const anchor = form.getBoundingClientRect();
      element.style.left = `${anchor.left}px`;
      element.style.width = `${anchor.width}px`;
      element.style.bottom = `${window.innerHeight - anchor.top + 6}px`;
      element.style.setProperty('--composer-menu-room', `${Math.max(96, anchor.top - pane.getBoundingClientRect().top - 12)}px`);
    };
    element.showPopover();
    place();
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    resize.observe(form);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (element.matches(':popover-open')) element.hidePopover();
    };
  }, [kind, input]);
  useEffect(() => {
    if (kind) popup.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [kind, current, count]);

  const remember = (box: HTMLTextAreaElement) => setCaret({ text: box.value, at: box.selectionStart });
  function chooseCommand(command: PaletteCommand, how: Choice) {
    const box = input.current;
    if (!box) return;
    if (command.source === 'builtin' && choiceRuns(command, box.value, how)) run(command.name);
    else write(box, 0, box.value.length, `/${command.name} `);
    remember(box);
  }
  function chooseFile(entry: FileEntry) {
    const box = input.current;
    if (!box || !at) return;
    const end = box.selectionStart;
    const insert = buildAtInsertText(entry.path, entry.isDir, at.quoted);
    // Inside a quoted token the caret sits before its closing quote: the insertion brings its own.
    write(box, at.start, end + (at.quoted && box.value[end] === '"' ? 1 : 0), insert.text, insert.cursorOffset);
    remember(box);
  }
  function chooseMention(row: MentionRow) {
    const box = input.current;
    if (!box || !at) return;
    const end = box.selectionStart;
    write(box, at.start, end + (at.quoted && box.value[end] === '"' ? 1 : 0), mentionText(row.name));
    remember(box);
    mention?.(row);
  }
  /** 「…」: the group's next page of rows, after the row the mark goes back to. */
  async function showMore(group: AtGroup) {
    const last = groups![group].at(-2);
    setShown(pages => ({ ...pages, [group]: pages[group] + 1 }));
    if (last) setActive({ token: token!, key: last.key });
    if (group === 'others' && sessions.others.rows.length < (shown.others + 1) * pageRows) await sessions.more();
  }
  function choose(option: Option, how: Choice) {
    if ('command' in option) chooseCommand(option.command, how);
    else if ('file' in option) chooseFile(option.file);
    else if ('mention' in option) chooseMention(option.mention);
    else void showMore(option.more);
  }

  /** The message box's keys while a menu is open; true when the menu took the key. */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    // An input method composing text keeps its arrows, Enter and Tab.
    if (!kind || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
    const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === 'Escape') {
      setDismissed(token);
      event.preventDefault();
      event.stopPropagation(); // not the composer's Esc, which stops the turn
      return true;
    }
    if (!plain || !count) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive({ token: token!, key: options[Math.max(0, Math.min(count - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))].key });
      return true;
    }
    if (event.key !== 'Tab' && (event.key !== 'Enter' || phone)) return false;
    event.preventDefault();
    choose(options[current], event.key === 'Tab' ? 'tab' : 'enter');
    return true;
  }

  /**
   * Why this session takes no /compact — the host's `unavailable` (a butler session) — read now when the palette has not read the session's commands lately; undefined when it takes one or the
   * host could not say.
   */
  async function compactRefusal(): Promise<string | undefined> {
    if (commands.value && Date.now() - commands.at < fresh) return commands.value.unavailable;
    try {
      const value = await call(transport, 'sessionCommands', { key: connectionKey, id: sessionId });
      setCommands({ value, loading: false, at: Date.now() });
      return value.unavailable;
    } catch { return undefined; }
  }

  const button = (option: Option, children: ReactNode, label?: string) => <button key={option.key} type="button" role="option"
    aria-selected={option.key === options[current].key} aria-label={label} tabIndex={-1}
    // The message box keeps the focus (and a phone its keyboard).
    onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActive({ token: token!, key: option.key })}
    onClick={() => choose(option, 'tap')}>{children}</button>;

  let menu: ReactNode = null;
  if (palette) {
    const title = commands.loading && !commands.value ? '命令 · 正在读取…'
      : `命令 · ${count} 个${slash ? '匹配项' : ''}`;
    const note = commands.value?.unavailable ?? (commands.error ? `未能读取此会话的命令：${commands.error}` : undefined);
    menu = <div ref={popup} popover="manual" className="composer-menu" data-menu="slash">
      <div className="composer-menu-head"><span role="status">{title}</span><span className="composer-menu-keys" aria-hidden="true">Tab / Enter</span></div>
      <div className="composer-menu-body" role="listbox" aria-label="命令">
        {!count && <p className="composer-menu-empty">没有匹配的命令。</p>}
        {palette.groups.map(group => <div key={group.source} className="composer-menu-group" role="group" aria-label={group.label}>
          <div className="composer-menu-group-title"><span>{group.label}</span><span>{group.items.length}</span></div>
          <div className="composer-menu-cards">
            {group.items.map(({ command, index: position }) => button(options[position], <>
              <span className="composer-menu-name">/{command.name}</span>
              {command.description && <span className="composer-menu-description">{command.description}</span>}
            </>))}
          </div>
        </div>)}
      </div>
      {note && <p className="composer-menu-note">{note}</p>}
    </div>;
  } else if (groups) {
    const total = files!.length;
    const title = <span role="status">{index.loading && !index.value ? '文件 · 正在读取…'
      : `文件 · ${total} 个匹配项${index.value?.truncated ? ` · 只列出前 ${index.value.files} 个文件` : ''}`}</span>;
    const now = Date.now();
    const row = (option: Option) => {
      if ('more' in option) return button(option, <span className="composer-menu-more" aria-hidden="true">…</span>, `再加载 ${pageRows} 个`);
      if ('mention' in option) {
        const { name, place, projects, at: active } = option.mention;
        return button(option, <span className="composer-menu-session">
          <span className="composer-menu-name">{name}</span>
          {place !== '本机' && <span className="composer-menu-place">{place}</span>}
          <span className="composer-menu-folder">{projects.join('、')}</span>
          {active !== undefined && <span className="composer-menu-time">{relativeTime(active, now)}</span>}
        </span>);
      }
      if (!('file' in option)) return null;
      const { path, isDir } = option.file;
      const name = path.slice(path.lastIndexOf('/') + 1);
      return button(option, <span className="composer-menu-file">
        <span className="composer-menu-name">{name}{isDir && '/'}</span>
        <span className="composer-menu-folder">{path.slice(0, path.length - name.length)}</span>
      </span>);
    };
    const sessionGroup = (label: string, rows: Option[], { error, loading }: { error?: string; loading: boolean }) => {
      const reading = loading && !rows.length;
      return (rows.length > 0 || error || reading) && <div className="composer-menu-group">
        <div className="composer-menu-group-title"><span>{label}</span></div>
        <div role="listbox" aria-label={label}>{rows.map(row)}</div>
        {error ? <p className="composer-menu-empty">{error}</p> : reading && <p className="composer-menu-empty">正在读取…</p>}
      </div>;
    };
    menu = <div ref={popup} popover="manual" className="composer-menu" data-menu="at">
      <div className="composer-menu-head">{mention ? <span>会话和文件</span> : title}<span className="composer-menu-keys" aria-hidden="true">Tab / Enter</span></div>
      <div className="composer-menu-body">
        {mention && <>
          {sessionGroup('本机会话', groups.local, sessions.local)}
          {sessionGroup('其他主机', groups.others, sessions.others)}
        </>}
        <div className="composer-menu-group">
          {mention && <div className="composer-menu-group-title">{title}</div>}
          <div role="listbox" aria-label="文件">
            {!total && !(index.loading && !index.value) && <p className="composer-menu-empty">{index.error && !index.value ? index.error : '没有匹配的文件。'}</p>}
            {groups.files.map(row)}
          </div>
        </div>
      </div>
    </div>;
  }
  // Only an @ token depends on where the caret is: a text without one moves it without a render. Typing records the text
  // with its caret (onInput); a caret move counts only within the text typed (onCaret).
  return {
    menu, onKeyDown, compactRefusal,
    onInput: (box: HTMLTextAreaElement) => { if (box.value.includes('@')) remember(box); },
    onCaret: (box: HTMLTextAreaElement) => { if (box.value.includes('@') && caret?.text === box.value) remember(box); },
  };
}
