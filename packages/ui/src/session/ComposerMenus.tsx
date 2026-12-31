import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { SessionCommands } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { buildAtInsertText, buildEntriesFromFiles, extractAtQuery, filterFileEntries } from './file-fuzzy.ts';
import type { FileEntry } from './file-fuzzy.ts';
import { readSessionFileIndex } from '../kit/session-upload.ts';
import { mentionText } from './session-mentions.ts';
import type { AgentRow, Mention, MentionRow } from './session-mentions.ts';
import { useMentionSearch } from './useMentionSearch.ts';
import { choiceRuns, filterCommands, groupCommands, paletteCommands, slashQuery } from './slash-commands.ts';
import type { BuiltinCommand, PaletteCommand } from './slash-commands.ts';
import { relativeTime } from '../kit/session-time.ts';
import { call } from '../kit/transport.ts';
import './composer-menu.css';

const fresh = 10_000;
type Loaded<T> = { value?: T; error?: string; loading: boolean; at: number };
type Choice = 'tab' | 'enter' | 'tap';
const nothing = { loading: false, at: 0 };
const twoColumnsFrom = 420;
const moreRows = 5;
const nothingAdded = { local: 0, others: 0, agents: 0, files: 0 };
type AtGroup = keyof typeof nothingAdded;
const twoColumns: AtGroup[][] = [['local', 'others'], ['agents', 'files']];
const oneColumn: AtGroup[][] = [['local', 'agents', 'files', 'others']];
const filesAlone: AtGroup[][] = [['files']];
type Option = { key: string } & ({ command: PaletteCommand } | { file: FileEntry } | { mention: MentionRow } | { agent: AgentRow } | { more: AtGroup });

type Options = {
  transport: Transport; connectionKey: string; sessionId: string;
  draft: string;
  input: RefObject<HTMLTextAreaElement | null>;
  enabled: boolean;
  canCreate: boolean;
  canReload: boolean;
  slashes: boolean;
  phone: boolean;
  run: (name: BuiltinCommand['name']) => void;
  mention?: (mention: Mention) => void;
};

function write(box: HTMLTextAreaElement, start: number, end: number, text: string, caret = text.length) {
  box.focus();
  box.setSelectionRange(start, end);
  // insertText keeps the edit on the native undo stack and fires the input event.
  document.execCommand('insertText', false, text);
  box.setSelectionRange(start + caret, start + caret);
}

export function useComposerMenus({ transport, connectionKey, sessionId, draft, input, enabled, canCreate, canReload, slashes, phone, run, mention }: Options) {
  const [caret, setCaret] = useState<{ text: string; at: number }>();
  const [commands, setCommands] = useState<Loaded<SessionCommands>>(nothing);
  const [index, setIndex] = useState<Loaded<{ entries: FileEntry[]; files: number; truncated: boolean }>>(nothing);
  const [dismissed, setDismissed] = useState<string>();
  const [active, setActive] = useState({ token: '', key: '' });
  const [added, setAdded] = useState(nothingAdded);
  const [wide, setWide] = useState(false);
  const popup = useRef<HTMLDivElement>(null);

  const slash = enabled && slashes ? slashQuery(draft) : null;
  const at = enabled && slash === null && caret?.text === draft ? extractAtQuery(draft.slice(0, caret.at)) : null;
  const token = slash !== null ? `/${slash}` : at ? `@${at.start}:${at.quoted ? 'q' : 'p'}:${at.query}` : undefined;
  const open = token !== undefined && token !== dismissed;
  const kind = !open ? undefined : slash !== null ? 'slash' : 'at';
  useEffect(() => {
    if (dismissed !== undefined && token !== dismissed) setDismissed(undefined);
  }, [token, dismissed]);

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
    { canCreate, canCompact: !commands.value?.unavailable, canReload: canReload && !commands.value?.unavailable }), slash ?? '')) : undefined,
  [kind, commands.value, canCreate, canReload, slash]);
  const files = useMemo(() => kind === 'at' ? filterFileEntries(index.value?.entries ?? [], at?.query ?? '') : undefined,
    [kind, index.value, at?.query]);
  const sessions = useMentionSearch(sessionId, mention && kind === 'at' ? at?.query : undefined);
  useEffect(() => setAdded(nothingAdded), [token, kind]);
  const columns = !mention ? filesAlone : wide ? twoColumns : oneColumn;
  const twoColumned = columns.length === 2;
  const limit = (group: AtGroup) => (twoColumned ? 5 : 3) + added[group];
  function page<T>(group: AtGroup, rows: readonly T[], option: (row: T) => Option, next?: string): Option[] {
    const listed = rows.slice(0, limit(group)).map(option);
    const hasMore = rows.length > listed.length || next;
    return hasMore ? [...listed, { key: `more:${group}`, more: group }] : listed;
  }
  const mentionOption = (row: MentionRow): Option => ({ key: `s:${row.address}`, mention: row });
  const groups = files && {
    local: page('local', sessions.local.rows, mentionOption),
    others: page('others', sessions.others.rows, mentionOption, sessions.others.next),
    agents: page('agents', sessions.agents.rows, agent => ({ key: `a:${agent.agent}`, agent })),
    files: page('files', files, file => ({ key: `${file.isDir ? 'd' : 'f'}:${file.path}`, file })),
  };
  const options: Option[] = groups ? columns.flat().flatMap(group => groups[group])
    : palette?.ordered.map(command => ({ key: `${command.source}:${command.name}`, command })) ?? [];
  const count = options.length;
  const marked = active.token === token ? options.findIndex(option => option.key === active.key) : -1;
  const current = Math.max(0, marked);
  const localReady = !mention || (!sessions.local.loading && !sessions.agents.loading);
  const first = kind === 'at' && marked < 0 && (at?.query || localReady) ? options[0]?.key : undefined;
  useEffect(() => {
    if (first !== undefined) setActive({ token: token!, key: first });
  }, [first, token]);

  // In the top layer: the dock under it scrolls and would clip it.
  useLayoutEffect(() => {
    const element = popup.current;
    const form = input.current?.closest('form');
    const pane = form?.closest('.session-view');
    if (!kind || !element || !form || !pane) return;
    const place = () => {
      const anchor = form.getBoundingClientRect();
      element.style.left = `${anchor.left}px`;
      element.style.width = `${anchor.width}px`;
      setWide(anchor.width >= twoColumnsFrom);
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
    write(box, at.start, end + (at.quoted && box.value[end] === '"' ? 1 : 0), insert.text, insert.cursorOffset);
    remember(box);
  }
  function chooseMention(row: MentionRow | AgentRow) {
    const box = input.current;
    if (!box || !at) return;
    const end = box.selectionStart;
    write(box, at.start, end + (at.quoted && box.value[end] === '"' ? 1 : 0), mentionText(row.name));
    remember(box);
    mention?.(row);
  }
  async function showMore(group: AtGroup) {
    const last = groups![group].at(-2);
    setAdded(rows => ({ ...rows, [group]: rows[group] + moreRows }));
    if (last) setActive({ token: token!, key: last.key });
    if (group === 'others' && sessions.others.rows.length < limit('others') + moreRows) await sessions.more();
  }
  function choose(option: Option, how: Choice) {
    if ('command' in option) chooseCommand(option.command, how);
    else if ('file' in option) chooseFile(option.file);
    else if ('mention' in option) chooseMention(option.mention);
    else if ('agent' in option) chooseMention(option.agent);
    else void showMore(option.more);
  }

  function step(by: 1 | -1): Option {
    const next = current + by;
    return options[kind === 'at' ? (next + count) % count : Math.max(0, Math.min(count - 1, next))];
  }
  function acrossFrom(way: 'ArrowLeft' | 'ArrowRight', box: HTMLTextAreaElement): Option | undefined {
    if (kind !== 'at' || columns.length < 2 || box.selectionStart !== box.value.length) return;
    const rows = [...popup.current!.querySelectorAll('[role="option"]')];
    const target = popup.current!.querySelectorAll('.composer-menu-column')[way === 'ArrowRight' ? 1 : 0];
    if (target.contains(rows[current])) return;
    const top = rows[current].getBoundingClientRect().top;
    const away = (row: Element) => Math.abs(row.getBoundingClientRect().top - top);
    const [nearest] = rows.filter(row => target.contains(row)).sort((a, b) => away(a) - away(b));
    return nearest && options[rows.indexOf(nearest)];
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!kind || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
    const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === 'Escape') {
      setDismissed(token);
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (!plain || !count) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive({ token: token!, key: step(event.key === 'ArrowDown' ? 1 : -1).key });
      return true;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const across = acrossFrom(event.key, event.currentTarget);
      if (!across) return false;
      event.preventDefault();
      setActive({ token: token!, key: across.key });
      return true;
    }
    if (event.key !== 'Tab' && (event.key !== 'Enter' || phone)) return false;
    event.preventDefault();
    choose(options[current], event.key === 'Tab' ? 'tab' : 'enter');
    return true;
  }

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
    onMouseDown={event => event.preventDefault()} onMouseEnter={() => { if (!phone) setActive({ token: token!, key: option.key }); }}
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
          {group.items.map(({ command, index: position }) => button(options[position], <>
            <span className="composer-menu-name">/{command.name}</span>
            {command.description && <span className="composer-menu-description">{command.description}</span>}
          </>))}
        </div>)}
      </div>
      {note && <p className="composer-menu-note">{note}</p>}
    </div>;
  } else if (groups) {
    const reading = index.loading && !index.value;
    const title = <span role="status">{reading ? '文件 · 正在读取…'
      : `文件 · ${files!.length} 个匹配项${index.value?.truncated ? ` · 只列出前 ${index.value.files} 个文件` : ''}`}</span>;
    const now = Date.now();
    const row = (option: Option) => button(option, <AtRow option={option} now={now} />, 'more' in option ? `再加载 ${moreRows} 个` : undefined);
    const sessionNote = ({ rows, error, loading }: { rows: readonly unknown[]; error?: string; loading: boolean }, none: string) =>
      error ?? (rows.length ? undefined : loading ? '正在读取…' : none);
    const fileNote = reading || files!.length ? undefined : index.value ? '没有匹配的文件。' : index.error;
    const shown: Record<AtGroup, { label: string; title?: ReactNode; note?: string }> = {
      local: { label: '本机会话', note: sessionNote(sessions.local, '没有匹配的会话。') },
      others: { label: '其他主机', note: sessionNote(sessions.others, '没有匹配的会话。') },
      agents: { label: '智能体', note: sessionNote(sessions.agents, '没有匹配的智能体。') },
      files: { label: '文件', title, note: fileNote },
    };
    menu = <div ref={popup} popover="manual" className="composer-menu" data-menu="at" data-columns={columns.length}>
      <div className="composer-menu-head">{mention ? <span>会话、智能体和文件</span> : title}
        <span className="composer-menu-keys" aria-hidden="true">{twoColumned ? '↑↓ ←→ · Enter' : 'Tab / Enter'}</span></div>
      <div className="composer-menu-body">
        {columns.map(column => <div key={column[0]} className="composer-menu-column">
          {column.map(group => <div key={group} className="composer-menu-group">
            {mention && <div className="composer-menu-group-title">{shown[group].title ?? <span>{shown[group].label}</span>}</div>}
            <div role="listbox" aria-label={shown[group].label}>{groups[group].map(row)}</div>
            {shown[group].note && <p className="composer-menu-empty">{shown[group].note}</p>}
          </div>)}
        </div>)}
      </div>
    </div>;
  }
  return {
    menu, onKeyDown, compactRefusal,
    onInput: (box: HTMLTextAreaElement) => { if (box.value.includes('@')) remember(box); },
    onCaret: (box: HTMLTextAreaElement) => { if (box.value.includes('@') && caret?.text === box.value) remember(box); },
  };
}

function AtRow({ option, now }: { option: Option; now: number }) {
  if ('more' in option) return <span className="composer-menu-more" aria-hidden="true">…</span>;
  if ('agent' in option) return <span className="composer-menu-agent">
    <span className="composer-menu-name">{option.agent.name}</span>
    <span className="composer-menu-folder">{option.agent.note}</span>
  </span>;
  if ('mention' in option) {
    const { name, place, projects, at } = option.mention;
    return <span className="composer-menu-session">
      <span className="composer-menu-name">{name}</span>
      {place !== '本机' && <span className="composer-menu-place">{place}</span>}
      <span className="composer-menu-folder">{projects.join('、')}</span>
      {at !== undefined && <span className="composer-menu-time">{relativeTime(at, now)}</span>}
    </span>;
  }
  if (!('file' in option)) return null;
  const { path, isDir } = option.file;
  const name = path.slice(path.lastIndexOf('/') + 1);
  return <span className="composer-menu-file">
    <span className="composer-menu-name">{name}{isDir && '/'}</span>
    <span className="composer-menu-folder">{path.slice(0, path.length - name.length)}</span>
  </span>;
}
