import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react';
import { errorText } from '@polyforge/contract';
import { copyText } from '../kit/clipboard.ts';
import { maxFileTabs } from '../kit/client-state.ts';
import type { FileTabs } from '../kit/client-state.ts';
import { downloadSessionFile } from '../kit/file-download.ts';
import { fileEdits, isDirty, useDirtyPaths } from './file-edit.ts';
import { changeFileEntry, childPath, parentPath, within } from './file-entry.ts';
import type { EntryKind } from './file-entry.ts';
import { fileIdeLayout, scrollIntoContainer } from './file-ide-layout.ts';
import { fileIcon } from './file-types.ts';
import type { FileIconName } from './file-types.ts';
import { FileView } from './FileView.tsx';
import { usePhone } from '../kit/mobile-shell.ts';
import type { FileReveal } from '../kit/open-in-files.ts';
import { readSessionRoute, sessionRouteFailure } from '../kit/session-upload.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { SidebarResize } from '../kit/SidebarResize.tsx';
import { SidePanelTabs, sidePanelTabId } from '../kit/SidePanelTabs.tsx';
import type { SidePanelTab } from '../kit/SidePanelTabs.tsx';
import { Button, Dialog, toast } from '../kit/ui/index.ts';
import './file-explorer.css';
import { connectionLost } from '../kit/host-login.ts';
import { useAfterOutage } from '../kit/after-outage.ts';

type Entry = { name: string; path: string; kind: 'directory' | 'file' };
type Listing = { path: string; entries: Entry[]; truncated: boolean };
type Resource<T> = { value: T } | { error: string };
type Icon = ComponentType<{ name: 'chevron' | 'close' | 'refresh' }>;
/**
 * What the panel reads: a session's directory, or (FILELINK2) another registered workspace's folder where the session's
 * file link was found — `id` its place id, `workspace` its name, the panel marked 「来自工作空间 <名>」.
 */
type Session = { id: string; cwd: string; label: string; workspace?: string };

/** The tree's tab id in FileTabs.active. */
const tree = '';
const noTabs: FileTabs = { paths: [], active: tree };

// Local monochrome line icons (pi-web masks Catppuccin icons from /icons/, which the CSP's img-src data: refuses).
const fileIconPaths: Record<FileIconName | 'folder', string> = {
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  file: 'M3.8 1.8h5.4l3 3v9.4H3.8zM9 1.8v3.2h3.2',
  markdown: 'M1.8 3.8h12.4v8.4H1.8zM4.2 10V6l1.8 2.2L7.8 6v4m3.4-4v4m-1.3-1.3L11.2 10l1.3-1.3',
  code: 'M5.5 4.5 2 8l3.5 3.5m5-7L14 8l-3.5 3.5',
  json: 'M6 2.5c-1.4 0-2 .6-2 1.8v1.8c0 .9-.6 1.5-1.6 1.9 1 .4 1.6 1 1.6 1.9v1.8c0 1.2.6 1.8 2 1.8m4-11c1.4 0 2 .6 2 1.8v1.8c0 .9.6 1.5 1.6 1.9-1 .4-1.6 1-1.6 1.9v1.8c0 1.2-.6 1.8-2 1.8',
  image: 'M1.8 2.8h12.4v10.4H1.8zM1.8 11l3.6-3.6 3 3 2-2 3.8 3.8M10.6 6.3h.01',
  config: 'M2.5 4h11M2.5 8h11M2.5 12h11M5.5 2.5v3M10.5 6.5v3M7 10.5v3',
};

function FileTypeIcon({ name }: { name: FileIconName | 'folder' }) {
  return <svg className="shell-icon file-type-icon" data-icon={name} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={fileIconPaths[name]} /></svg>;
}

/** 「隐藏文件树」/「显示文件树」: a panel with its left column, as an IDE's side bar button. */
function TreeToggleIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"
    aria-hidden="true"><path d="M2 3h12v10H2zM6 3v10" /></svg>;
}

function DownloadIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true"><path d="M8 2v8.5m-3.5-3.5L8 10.5 11.5 7M2.5 13.5h11" /></svg>;
}

function isEntry(value: unknown): value is Entry {
  return Boolean(value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' &&
    'path' in value && typeof value.path === 'string' && 'kind' in value && (value.kind === 'directory' || value.kind === 'file'));
}

/** A listing that is not the host's shape shows as the tree's own error, not a crash of the whole page. */
function decodeListing(body: unknown): Listing | undefined {
  if (body && typeof body === 'object' && 'path' in body && typeof body.path === 'string' &&
      'entries' in body && Array.isArray(body.entries) && body.entries.every(isEntry) &&
      'truncated' in body && typeof body.truncated === 'boolean') {
    return { path: body.path, entries: body.entries, truncated: body.truncated };
  }
}

/** A directory's listing, read again on each new `revision` (the panel's 「刷新文件」); the last one stays meanwhile. */
function useListing(sessionId: string, path: string, revision: number) {
  const [resource, setResource] = useState<Resource<Listing>>();
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const { ok, status, body } = await readSessionRoute(sessionId, 'files', path, controller.signal);
      if (!ok) throw new Error(sessionRouteFailure(status, '目录'));
      const value = decodeListing(body);
      if (!value) throw new Error('主机返回了无效的文件数据。');
      if (!controller.signal.aborted) setResource({ value });
    }
    void load().catch(error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setResource({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [sessionId, path, revision, outage.again]);
  return resource;
}

/** What a row menu acts on: an entry of the tree, or the session directory itself (the tree's empty space). */
type MenuTarget = Entry | { name: string; path: ''; kind: 'root' };
type MenuAt = { target: MenuTarget; x: number; y: number; origin: HTMLElement | null };
/** A name being typed in place: a new entry in folder `parent`, or an entry's new name. */
type Editing = { mode: 'create'; parent: string; kind: EntryKind } | { mode: 'rename'; path: string };

type TreeProps = {
  sessionId: string;
  revision: number;
  icon: Icon;
  activePath?: string;
  onOpen: (path: string) => void;
  expanded: ReadonlySet<string>;
  onToggle: (path: string, open: boolean) => void;
  /** The files being prepared for download (their buttons are busy) and a row's 「下载」. */
  downloading: ReadonlySet<string>;
  onDownload: (path: string) => void;
  /** A row the entry (open-in-files.ts) asked to show: scrolled to once it is laid out, then cleared. */
  reveal: RefObject<string | undefined>;
  /** The row menu: opened at a point (a right click) or under the row's 「⋯」; `menuPath` the row it is open for. */
  onMenu: (at: MenuAt) => void;
  menuPath?: string;
  /** The row to take the focus once it shows (after a create, a rename, a cancelled edit). */
  focus: RefObject<string | undefined>;
  editing?: Editing;
  onCreate: (parent: string, kind: EntryKind, name: string) => Promise<void>;
  onRename: (entry: Entry, name: string) => Promise<void>;
  onEditDone: (focus?: string) => void;
};

/** The row's own menu events: a right click (a two-finger press on a trackpad) opens it where it is, ⋯ under itself. */
function menuEvents(entry: MenuTarget, onMenu: TreeProps['onMenu']) {
  return {
    onContextMenu(event: ReactMouseEvent<HTMLElement>) {
      event.preventDefault();
      event.stopPropagation();
      const origin = entry.kind === 'root' ? document.activeElement as HTMLElement | null
        : event.currentTarget.querySelector<HTMLElement>('.file-explorer-row');
      // The keyboard's menu key (Shift+F10) gives no point: the menu opens under the row.
      const box = event.currentTarget.getBoundingClientRect();
      const keyed = event.clientX === 0 && event.clientY === 0;
      onMenu({ target: entry, x: keyed ? box.left + 24 : event.clientX, y: keyed ? box.bottom : event.clientY, origin });
    },
  };
}

function MoreButton({ entry, onMenu, open }: { entry: Entry; onMenu: TreeProps['onMenu']; open: boolean }) {
  return <button type="button" className="shell-button shell-icon-button file-explorer-more" aria-label={`${entry.name} 的操作`}
    title="操作" aria-haspopup="menu" aria-expanded={open} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      onMenu({ target: entry, x: box.right, y: box.bottom + 2, origin: event.currentTarget });
    }}><MoreIcon /></button>;
}

function MoreIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
    aria-hidden="true"><path d="M3.6 8h.01M8 8h.01M12.4 8h.01" /></svg>;
}

/** A name typed in place: Enter saves, Esc or leaving it cancels; a refusal (a name already taken) shows under it. */
function NameField({ label, value, onSave, onDone }: { label: string; value: string; onSave: (name: string) => Promise<void>;
  onDone: (saved: boolean) => void }) {
  return <div className="file-explorer-name pf-inline-scope">
    <InlineField adding autoFocus layout="bare" label={label} value={value} maxLength={255} onCancel={() => onDone(false)}
      onSave={async name => {
        await onSave(name.trim());
        onDone(true);
      }} />
  </div>;
}

/**
 * Scrolls the tree to the row the entry asked for once that row is laid out (its folder read, the tree tab shown), and
 * gives the focus to the row a menu action left behind (`focus`) the same way.
 */
function useRevealRow(path: string, reveal: RefObject<string | undefined>, focus: RefObject<string | undefined>) {
  const row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!row.current?.getClientRects().length) return;
    if (focus.current === path) {
      focus.current = undefined;
      row.current.focus({ preventScroll: true });
      scrollIntoContainer(row.current, '.file-explorer-body');
    }
    if (reveal.current !== path) return;
    reveal.current = undefined;
    scrollIntoContainer(row.current, '.file-explorer-body');
  });
  return row;
}

function FileRow({ entry, depth, ...props }: TreeProps & { entry: Entry; depth: number }) {
  const row = useRevealRow(entry.path, props.reveal, props.focus);
  if (props.editing?.mode === 'rename' && props.editing.path === entry.path) {
    return <li className="file-explorer-item" style={indent(depth)}>
      <NameField label={`${entry.name} 的新名称`} value={entry.name} onSave={name => props.onRename(entry, name)}
        onDone={saved => props.onEditDone(saved ? undefined : entry.path)} />
    </li>;
  }
  const menuOpen = props.menuPath === entry.path;
  return <li className="file-explorer-item" style={indent(depth)} data-menu={menuOpen || undefined} {...menuEvents(entry, props.onMenu)}>
    <button ref={row} type="button" className="shell-button file-explorer-row"
      title={entry.path} aria-current={props.activePath === entry.path ? 'true' : undefined} onClick={() => props.onOpen(entry.path)}>
      <span className="file-explorer-twisty" /><FileTypeIcon name={fileIcon(entry.path)} /><span>{entry.name}</span>
    </button><button type="button" className="shell-button shell-icon-button file-explorer-download" aria-label={`下载 ${entry.name}`}
      title="下载" disabled={props.downloading.has(entry.path)} aria-busy={props.downloading.has(entry.path) || undefined}
      onClick={() => props.onDownload(entry.path)}><DownloadIcon /></button>
    <MoreButton entry={entry} onMenu={props.onMenu} open={menuOpen} />
  </li>;
}

/** Each level indents by 14px with a margin (the row's tint moves with it) and draws one 1px guide line. */
const indent = (depth: number) => ({ marginInlineStart: depth * 14 });

function Directory({ path, depth = 0, ...props }: TreeProps & { path: string; depth?: number }) {
  const listing = useListing(props.sessionId, path, props.revision);
  const note = { style: indent(depth) };
  if (!listing) return <p className="file-explorer-note" role="status" {...note}>正在读取目录…</p>;
  if ('error' in listing) return <p className="file-explorer-note" role="alert" {...note}>{listing.error}</p>;
  const { entries, truncated } = listing.value;
  const creating = props.editing?.mode === 'create' && props.editing.parent === path ? props.editing : undefined;
  return <>
    {entries.length || creating ? <ul className="file-explorer-list" role="list" style={{ '--depth': depth } as CSSProperties}>
      {creating && <li className="file-explorer-item" style={indent(depth)}>
        <NameField label={creating.kind === 'directory' ? '新文件夹的名称' : '新文件的名称'} value=""
          onSave={name => props.onCreate(path, creating.kind, name)} onDone={() => props.onEditDone()} />
      </li>}
      {entries.map(entry => entry.kind === 'directory'
        ? <Folder key={entry.path} entry={entry} depth={depth} {...props} />
        : <FileRow key={entry.path} entry={entry} depth={depth} {...props} />)}
    </ul> : <p className="file-explorer-note" {...note}>此目录为空。</p>}
    {truncated && <p className="file-explorer-note" role="status" {...note}>目录列表已截断。</p>}
  </>;
}

function Folder({ entry, depth, ...props }: TreeProps & { entry: Entry; depth: number }) {
  const Icon = props.icon;
  const open = props.expanded.has(entry.path);
  const id = useId();
  const row = useRevealRow(entry.path, props.reveal, props.focus);
  const menuOpen = props.menuPath === entry.path;
  return <li>
    {props.editing?.mode === 'rename' && props.editing.path === entry.path ? <div className="file-explorer-item" style={indent(depth)}>
      <NameField label={`${entry.name} 的新名称`} value={entry.name} onSave={name => props.onRename(entry, name)}
        onDone={saved => props.onEditDone(saved ? undefined : entry.path)} />
    </div> : <div className="file-explorer-item" style={indent(depth)} data-menu={menuOpen || undefined} {...menuEvents(entry, props.onMenu)}>
      <button ref={row} type="button" className="shell-button file-explorer-row" aria-expanded={open} aria-controls={id}
        title={entry.path} onClick={() => props.onToggle(entry.path, !open)}>
        <span className="file-explorer-twisty"><Icon name="chevron" /></span><FileTypeIcon name="folder" /><span>{entry.name}</span>
      </button>
      <MoreButton entry={entry} onMenu={props.onMenu} open={menuOpen} />
    </div>}
    <div id={id} hidden={!open}>
      {open && <Directory path={entry.path} depth={depth + 1} {...props} />}
    </div>
  </li>;
}

/** `focusBack`: the item leaves nothing to type, so the focus goes back to where the menu was opened. */
type FileMenuItem = { label: string; run: () => void; disabled?: boolean; danger?: boolean; title?: string; focusBack?: boolean };

/**
 * The row menu, at the point it was opened (inside the window): ↑/↓, Home and End move, Esc and Tab close it and give
 * the focus back to where it was, as does an item that leaves nothing to type; focus leaving it closes it.
 */
function FileMenu({ at, items, label, onClose }: { at: MenuAt; items: FileMenuItem[]; label: string; onClose: (focus: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.left = `${Math.max(4, Math.min(at.x, window.innerWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, window.innerHeight - element.offsetHeight - 4))}px`;
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [at]);
  function move(event: ReactKeyboardEvent<HTMLDivElement>) {
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (target !== undefined && buttons.length) {
      event.preventDefault();
      buttons[(target + buttons.length) % buttons.length].focus();
    }
  }
  return <div ref={box} className="shell-group-popover file-explorer-menu" role="menu" aria-label={label} tabIndex={-1} onKeyDown={move}
    onContextMenu={event => event.preventDefault()}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(false); }}>
    {items.map(item => <button key={item.label} type="button" role="menuitem" className="shell-button" disabled={item.disabled}
      title={item.title} data-danger={item.danger || undefined} onClick={() => {
        // An item that opens a field, a dialog or the terminal takes the focus there itself.
        onClose(item.focusBack === true);
        item.run();
      }}>{item.label}</button>)}
  </div>;
}

/** The tab label: a file's name, with its parent folder when another open tab has the same name. */
function tabLabel(path: string, paths: readonly string[]) {
  const parts = path.split('/');
  const name = parts.at(-1) ?? path;
  const twin = paths.some(other => other !== path && other.split('/').at(-1) === name);
  return twin && parts.length > 1 ? `${name} · ${parts.at(-2)}` : name;
}

/** The folders above `path` ('a/b/c.ts' → 'a', 'a/b'), and `path` itself when it is a folder. */
function foldersTo(path: string, kind: FileReveal['kind']) {
  const parts = path ? path.split('/') : [];
  return parts.slice(0, kind === 'directory' ? parts.length : -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

// The App keys this panel by connection, selected pane, session and directory, and keeps it mounted while the panel
// is collapsed, so the open tab survives a reopen.
//
// Two layouts (file-ide-layout.ts), picked by the panel's measured width: wide, the tree on the left (its own header, a
// draggable divider, hidable) and the file tabs with the open file on the right, as an IDE; narrow, one column where the
// tree is the pinned first tab. Both share the open tabs, the expanded folders and the marked row. A phone (usePhone:
// the phone apps, a phone's browser) has no tabs: a whole-screen page of one level at a time — the tree under its folder's
// header, then a file under its own (FileView.tsx), read only — that 返回 and the back gesture step out of.
export function FileExplorer({ session, hidden, icon: Icon, onClose, onInsert, expanded: paths = [], onExpandedChange,
  tabs = noTabs, onTabsChange, viewport, width: expectedWidth, treeWidth, onTreeWidthChange, treeHidden = false, onTreeHiddenChange, reveal,
  onRevealDone, onLeaveWorkspace, onOpenTerminal }: {
  session?: Session; hidden: boolean; icon: Icon; onClose: () => void; onInsert: (reference: string) => void;
  /** 「在终端打开」: a terminal in this folder of the session's directory ('' the directory); none for another workspace's. */
  onOpenTerminal?: (folder: string) => void;
  /** 「回到会话目录」 from another workspace's folder. */
  onLeaveWorkspace?: () => void;
  expanded?: readonly string[]; onExpandedChange: (paths: string[]) => void;
  /** The session's open file tabs (client state); undefined is none. */
  tabs?: FileTabs; onTabsChange: (tabs: FileTabs) => void;
  /** The page's width: a phone-width page keeps one column. */
  viewport: number;
  /**
   * The panel's width as the App sets it (beside the conversations), before it is measured: the first render already has
   * its layout, so nothing (the App's focus on 「关闭文件栏」) lands in a header the measured layout then replaces.
   */
  width?: number;
  /** The tree's dragged width beside the file, and whether it is hidden there (client state). */
  treeWidth?: number; onTreeWidthChange: (width: number) => void;
  treeHidden?: boolean; onTreeHiddenChange: (hidden: boolean) => void;
  /** The entry's request for this session (open-in-files.ts); done once applied. */
  reveal?: FileReveal; onRevealDone: (serial: number) => void;
}) {
  const panelId = useId();
  const aside = useRef<HTMLElement>(null);
  const [evicted, setEvicted] = useState<{ name: string; serial: number }>();
  // 「下载」: the files whose download is being prepared, and the last outcome (a refusal shows; a start is announced).
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(new Set());
  const [downloadNote, setDownloadNote] = useState<{ text: string; failed: boolean; serial: number }>();
  // When each tab was last shown, for closing the least recently viewed one past the limit.
  const viewed = useRef(new Map<string, number>());
  const viewSerial = useRef(0);
  const focusTab = useRef(false);
  // 「刷新文件」: the tree's open folders and the shown file are read again (a file the agent wrote meanwhile).
  const [revision, setRevision] = useState(0);
  const open = session ? tabs : noTabs;
  const opened = open.paths.includes(open.active) ? open.active : tree;

  // The panel's own width decides the layout: the App's width setting does not apply to the overlay below 1000px. A
  // collapsed (hidden) panel keeps its last width, so it reopens in the layout it had.
  const [panelWidth, setPanelWidth] = useState(expectedWidth ?? 0);
  useLayoutEffect(() => {
    const node = aside.current;
    if (!node) return;
    const measure = () => {
      const width = node.getBoundingClientRect().width;
      if (width > 0) setPanelWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const phone = usePhone();
  const layout = session && !phone ? fileIdeLayout(panelWidth, viewport, treeWidth) : { split: false } as const;

  // The tree marks the file shown last, also while the tree itself is shown.
  const [lastFile, setLastFile] = useState<string>();
  const lastOpen = lastFile && open.paths.includes(lastFile) ? lastFile : undefined;
  // Beside the tree a file always shows when one is open: the tree's tab (one column) has no place there.
  const active = !layout.split || opened !== tree ? opened : lastOpen ?? open.paths.at(-1) ?? tree;
  useEffect(() => {
    if (active === tree) return;
    viewed.current.set(active, ++viewSerial.current);
    setLastFile(active);
  }, [active]);
  useLayoutEffect(() => {
    if (!focusTab.current) return;
    focusTab.current = false;
    // A phone has no tabs: a file's 返回, or back on the tree the row of the file left.
    const target = !phone ? '[role="tab"][aria-selected="true"]' : active === tree ? '.file-explorer-row[aria-current="true"]'
      : '.file-phone-head button';
    aside.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [active]);

  const expanded = new Set(paths);
  const toggle = (path: string, isOpen: boolean) => onExpandedChange([...paths.filter(item => item !== path), ...isOpen ? [path] : []]);

  // The session's files with unsaved edits (file-edit.ts keeps them in the page): marked on their tabs, never closed
  // without asking, and still there when the panel comes back to the session.
  const dirty = useDirtyPaths(session?.id);
  const [closing, setClosing] = useState<{ path: string; saving: boolean }>();
  const asking = useRef<string>(undefined);
  asking.current = closing?.path;
  const current = useRef(session);
  current.current = session;
  useEffect(() => {
    // A tab of an unsaved edit that client state no longer lists (its tabs were dropped meanwhile) comes back.
    const missing = session ? fileEdits.dirtyPaths(session.id).filter(path => !open.paths.includes(path)) : [];
    if (missing.length && open.paths.length + missing.length <= maxFileTabs) onTabsChange({ paths: [...open.paths, ...missing], active: open.active });
    // The App mounts another panel for another session (or pane, or host): an unsaved edit left behind stays in the page.
    return () => {
      const left = current.current;
      const count = left ? fileEdits.dirtyPaths(left.id).length : 0;
      if (left && count) toast(`「${left.label}」里有 ${count} 个文件的改动未保存：已保留，回到该会话的文件栏即可保存。`);
    };
  }, []);

  function openFile(path: string) {
    let next = open.paths.includes(path) ? [...open.paths] : [...open.paths, path];
    if (next.length > maxFileTabs) {
      // Restored tabs not yet viewed here count as viewed in tab order, before any viewed one. A tab with unsaved edits
      // is never closed for room.
      const age = (item: string) => viewed.current.get(item) ?? open.paths.indexOf(item) - maxFileTabs;
      const candidates = next.filter(item => item !== path && !dirty.includes(item));
      if (!candidates.length) {
        toast(`最多同时打开 ${maxFileTabs} 个文件，打开的都有未保存的改动：请先保存或关闭一个。`, { tone: 'error' });
        return;
      }
      const oldest = candidates.reduce((a, b) => age(b) < age(a) ? b : a);
      next = next.filter(item => item !== oldest);
      viewed.current.delete(oldest);
      setEvicted(last => ({ name: tabLabel(oldest, open.paths), serial: (last?.serial ?? 0) + 1 }));
    }
    focusTab.current = true;
    onTabsChange({ paths: next, active: path });
  }

  // 「在文件浏览器里打开」 (open-in-files.ts): unfold the tree to the path, open a file's tab, hand its line to the view,
  // and scroll the tree to the row once it is laid out. Each request applies once, also when it mounted this panel.
  const [target, setTarget] = useState<{ path: string; line: number; serial: number }>();
  const revealRow = useRef<string>(undefined);
  const [, setRevealed] = useState(0);
  const applied = useRef<number>(undefined);
  // A phone's file a link opened: back returns to where the link was (the panel closes), not to the tree, until the panel
  // closes or the owner moves within it (返回文件列表, a file from the tree).
  const [linked, setLinked] = useState<string>();
  useEffect(() => { if (hidden) setLinked(undefined); }, [hidden]);
  useEffect(() => {
    if (!reveal || !session || applied.current === reveal.serial) return;
    applied.current = reveal.serial;
    const folders = foldersTo(reveal.path, reveal.kind).filter(path => !paths.includes(path));
    if (folders.length) onExpandedChange([...paths, ...folders]);
    setLinked(reveal.kind === 'file' ? reveal.path : undefined);
    if (reveal.kind === 'file') {
      openFile(reveal.path);
      setTarget(reveal.line ? { path: reveal.path, line: reveal.line, serial: reveal.serial } : undefined);
    } else if (!layout.split) {
      onTabsChange({ paths: open.paths, active: tree });
    }
    revealRow.current = reveal.path || undefined;
    setRevealed(value => value + 1);
    onRevealDone(reveal.serial);
  });

  async function download(path: string) {
    if (!session || downloading.has(path)) return;
    const name = path.split('/').at(-1) ?? path;
    const note = (text: string, failed: boolean) => setDownloadNote(last => ({ text, failed, serial: (last?.serial ?? 0) + 1 }));
    setDownloading(paths => new Set(paths).add(path));
    setDownloadNote(undefined);
    try {
      // A phone app says where the file went itself (Android's 「已存到「下载」」, the iPhone's share sheet).
      const saved = await downloadSessionFile(session.id, path);
      if (saved.ok && saved.via === 'browser') note(`已开始下载 ${name}。`, false);
    } catch (error) {
      note(`无法下载 ${name}：${errorText(error)}`, true);
    } finally {
      setDownloading(paths => {
        const next = new Set(paths);
        next.delete(path);
        return next;
      });
    }
  }

  function removeTab(path: string) {
    const index = open.paths.indexOf(path);
    const next = open.paths.filter(item => item !== path);
    viewed.current.delete(path);
    if (session) fileEdits.discard(session.id, path);
    onTabsChange({ paths: next, active: active === path ? next[index] ?? next[index - 1] ?? tree : active });
  }

  // A tab with unsaved edits asks first: 保存 (then closes once saved), 不保存, 取消.
  function closeFile(path: string) {
    if (dirty.includes(path)) setClosing({ path, saving: false });
    else removeTab(path);
  }

  async function saveAndClose(path: string) {
    if (!session) return;
    setClosing({ path, saving: true });
    await fileEdits.save(session.id, path);
    const saved = !isDirty(fileEdits.get(session.id, path));
    const stillAsking = asking.current === path;
    if (stillAsking) setClosing(undefined);
    if (saved && stillAsking) removeTab(path);
    // Refused (changed elsewhere, or a failure): the tab shows why; a dialog closed meanwhile hears it in a toast.
    else if (!saved) {
      onTabsChange({ paths: open.paths, active: path });
      if (!stillAsking) toast(`${tabLabel(path, open.paths)} 未保存。`, { tone: 'error' });
    } else toast(`已保存 ${tabLabel(path, open.paths)}。`);
  }

  // The row menu (right click, or a row's 「⋯」): what it acts on, a name typed in place, and a delete waiting for its
  // confirmation. A row the action leaves behind takes the focus back once the tree shows it again.
  const [menu, setMenu] = useState<MenuAt>();
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<{ entry: Entry; busy: boolean }>();
  const [entryNote, setEntryNote] = useState<{ text: string; serial: number }>();
  const focusRow = useRef<string>(undefined);
  const announce = (text: string) => setEntryNote(last => ({ text, serial: (last?.serial ?? 0) + 1 }));
  const folderOf = (target: MenuTarget) => target.kind === 'directory' ? target.path : target.kind === 'root' ? '' : parentPath(target.path);

  function startCreate(parent: string, kind: EntryKind) {
    if (parent && !paths.includes(parent)) onExpandedChange([...paths, parent]);
    if (!layout.split && active !== tree) onTabsChange({ paths: open.paths, active: tree });
    setEditing({ mode: 'create', parent, kind });
  }

  async function createEntry(parent: string, kind: EntryKind, name: string) {
    if (!session) return;
    const made = await changeFileEntry(session.id, { op: 'create', parent, name, kind });
    focusRow.current = made.path;
    setRevision(value => value + 1);
    announce(`已新建${kind === 'directory' ? '文件夹' : '文件'} ${made.path}`);
  }

  async function renameEntry(entry: Entry, name: string) {
    if (!session || name === entry.name) return;
    // An unsaved edit is kept by its path: renaming under it would leave the edit on a path that is gone.
    if (dirty.some(path => within(path, entry.path))) throw new Error('有未保存的改动：先保存或关闭这些文件再重命名。');
    const moved = await changeFileEntry(session.id, { op: 'rename', path: entry.path, name });
    const move = (path: string) => within(path, entry.path) ? moved.path + path.slice(entry.path.length) : path;
    if (open.paths.some(path => within(path, entry.path))) onTabsChange({ paths: open.paths.map(move), active: move(open.active) });
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.map(move));
    focusRow.current = moved.path;
    setRevision(value => value + 1);
    announce(`已重命名为 ${moved.path}`);
  }

  async function deleteEntry(entry: Entry) {
    if (!session) return;
    setDeleting({ entry, busy: true });
    try {
      await changeFileEntry(session.id, { op: 'delete', path: entry.path });
    } catch (error) {
      setDeleting(undefined);
      toast(`无法删除 ${entry.path}：${errorText(error)}`, { tone: 'error' });
      return;
    }
    setDeleting(undefined);
    const gone = open.paths.filter(path => within(path, entry.path));
    for (const path of gone) fileEdits.discard(session.id, path);
    if (gone.length) onTabsChange({ paths: open.paths.filter(path => !gone.includes(path)), active: gone.includes(open.active) ? tree : open.active });
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.filter(path => !within(path, entry.path)));
    focusRow.current = parentPath(entry.path) || undefined;
    setRevision(value => value + 1);
    announce(`已删除 ${entry.path}`);
  }

  function copyPath(target: MenuTarget) {
    if (!session) return;
    const absolute = target.path ? `${session.cwd.replace(/\/+$/, '')}/${target.path}` : session.cwd;
    void copyText(absolute).then(() => toast(`已复制路径 ${absolute}`), () => toast('浏览器拒绝了复制，请重试。', { tone: 'error' }));
  }

  const menuItems = (target: MenuTarget): FileMenuItem[] => [
    { label: '新建文件', run: () => startCreate(folderOf(target), 'file') },
    { label: '新建文件夹', run: () => startCreate(folderOf(target), 'directory') },
    ...target.kind === 'root' ? [] : [
      { label: '重命名', run: () => setEditing({ mode: 'rename', path: target.path }) },
      { label: '删除', danger: true, run: () => setDeleting({ entry: target, busy: false }) },
    ],
    { label: '复制路径', focusBack: true, run: () => copyPath(target) },
    { label: '在终端打开', disabled: !onOpenTerminal, title: onOpenTerminal ? undefined : '终端只在会话目录中打开',
      run: () => onOpenTerminal?.(folderOf(target)) },
  ];

  const fileTabs: SidePanelTab[] = open.paths.map(path => {
    const label = tabLabel(path, open.paths);
    return { id: path, label, title: path, icon: <FileTypeIcon name={fileIcon(path)} />, closeLabel: `关闭 ${label}`,
      badge: dirty.includes(path) ? <span className="file-tab-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span> : undefined };
  });
  const sideTabs: SidePanelTab[] = layout.split ? fileTabs : [
    { id: tree, label: session?.label ?? '文件', title: session?.cwd || '会话目录', icon: <FileTypeIcon name="folder" />, pinned: true },
    ...fileTabs,
  ];
  const activeIndex = sideTabs.findIndex(tab => tab.id === active);
  const refresh = session && <button type="button" className="shell-button shell-icon-button" aria-label="刷新文件" title="刷新文件"
    onClick={() => setRevision(value => value + 1)}><Icon name="refresh" /></button>;
  const header = (actions: ReactNode) => <SidePanelTabs label="文件标签" tabs={sideTabs} active={active} panelId={panelId}
    closeIcon={<Icon name="close" />} onSelect={id => onTabsChange({ paths: open.paths, active: id })} onClose={closeFile}
    actions={actions} collapseLabel="关闭文件栏" onCollapse={onClose} />;
  const treeNav = session && <nav className="file-explorer-tree" aria-label="项目文件树" {...menuEvents({ name: session.label, path: '', kind: 'root' }, setMenu)}>
    <Directory path="" sessionId={session.id} revision={revision} icon={Icon}
      activePath={active !== tree ? active : lastOpen} onOpen={path => {
        setLinked(undefined);
        openFile(path);
      }} expanded={expanded} onToggle={toggle}
      downloading={downloading} onDownload={path => void download(path)} reveal={revealRow}
      onMenu={setMenu} focus={focusRow} menuPath={menu?.target.kind === 'root' ? undefined : menu?.target.path} editing={editing}
      onCreate={createEntry} onRename={renameEntry} onEditDone={focus => {
        if (focus !== undefined) focusRow.current = focus;
        setEditing(undefined);
      }} /></nav>;
  // Another workspace's file goes into the session's draft by its absolute path (the session rule for such files).
  const fileView = session && active !== tree && <FileView key={active} sessionId={session.id} path={active} revision={revision}
    onInsert={onInsert} referenceRoot={session.workspace !== undefined ? session.cwd : undefined}
    downloading={downloading.has(active)} onDownload={() => void download(active)}
    target={target?.path === active ? target : undefined} phone={phone ? { active: !hidden, linked: linked === active, back: () => {
      setLinked(undefined);
      focusTab.current = true;
      onTabsChange({ paths: open.paths, active: tree });
    } } : undefined} />;
  const origin = session?.workspace !== undefined && <div className="file-explorer-origin" role="note">
    <span title={session.cwd}>来自工作空间 {session.workspace}</span>
    {onLeaveWorkspace && <button type="button" onClick={onLeaveWorkspace}>回到会话目录</button>}
  </div>;
  const panel = (content: ReactNode) => <div id={panelId} className="file-explorer-panel"
    role={activeIndex >= 0 ? 'tabpanel' : undefined} aria-labelledby={activeIndex >= 0 ? sidePanelTabId(panelId, activeIndex) : undefined}>
    {content}
  </div>;

  return <aside ref={aside} className="shell-sidepanel shell-files-panel" aria-label="文件" hidden={hidden}
    data-layout={layout.split ? 'split' : undefined} data-phone={phone || undefined} onKeyDown={event => {
      // Ctrl/⌘+S anywhere in the panel (its tabs, the tree) saves the shown file; the file view handles its own first.
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (session && active !== tree && dirty.includes(active)) void fileEdits.save(session.id, active);
    }}>
    {session && layout.split ? <div className="file-ide">
      {!treeHidden && <section className="file-ide-tree" aria-label="文件树" style={{ width: layout.treeWidth }}>
        <header className="file-ide-tree-head">
          <span className="file-ide-tree-title" title={session.cwd || '会话目录'}><FileTypeIcon name="folder" /><span>{session.label}</span></span>
          <button type="button" className="shell-button shell-icon-button" aria-label="隐藏文件树" title="隐藏文件树"
            onClick={() => onTreeHiddenChange(true)}><TreeToggleIcon /></button>
        </header>
        <div className="file-explorer-body">{treeNav}</div>
        <SidebarResize side="left" className="file-ide-divider" label="调整文件树宽度" width={layout.treeWidth} min={layout.treeMin}
          max={layout.treeMax} onResize={width => onTreeWidthChange(Math.round(Math.max(layout.treeMin, Math.min(width, layout.treeMax))))} />
      </section>}
      <div className="file-ide-main">
        {header(<>
          {treeHidden && <button type="button" className="shell-button shell-icon-button" aria-label="显示文件树" title="显示文件树"
            onClick={() => onTreeHiddenChange(false)}><TreeToggleIcon /></button>}
          {refresh}
        </>)}
        {origin}
        {panel(fileView || <div className="shell-panel-empty"><FileTypeIcon name="file" />
          <p>{treeHidden ? '未打开文件。' : '在左侧文件树中选择文件。'}</p></div>)}
      </div>
    </div> : phone ? <>
      {/* The tree's header: its folder over the folder's path, 刷新文件, 关闭文件栏. A file has its own (FileView). */}
      {active === tree && <header className="file-phone-head">
        <div className="file-phone-title"><h2>{session?.label ?? '文件'}</h2>{session?.cwd && <span title={session.cwd}>{session.cwd}</span>}</div>
        {refresh}
        <button type="button" className="shell-button shell-icon-button" aria-label="关闭文件栏" title="关闭文件栏" onClick={onClose}>
          <Icon name="close" /></button>
      </header>}
      {origin}
      <div id={panelId} className="file-explorer-panel">
        <div className="file-explorer-body" hidden={active !== tree}>
          {treeNav || <div className="shell-panel-empty"><FileTypeIcon name="folder" /><p>未打开会话</p></div>}
        </div>
        {fileView}
      </div>
    </> : <>
      {header(refresh)}
      {origin}
      {panel(<>
        <div className="file-explorer-body" hidden={active !== tree}>
          {treeNav || <div className="shell-panel-empty"><FileTypeIcon name="folder" /><p>未打开会话</p></div>}
        </div>
        {fileView}
      </>)}
    </>}
    {downloadNote?.failed && <div className="file-explorer-download-failure" role="alert">
      <span>{downloadNote.text}</span>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭提示" title="关闭提示"
        onClick={() => setDownloadNote(undefined)}><Icon name="close" /></button>
    </div>}
    {closing && session && <Dialog size="small" title={`关闭 ${tabLabel(closing.path, open.paths)}？`} onClose={() => setClosing(undefined)}
      footer={<>
        <Button onClick={() => setClosing(undefined)}>取消</Button>
        <Button kind="danger" disabled={closing.saving} onClick={() => {
          removeTab(closing.path);
          setClosing(undefined);
        }}>不保存</Button>
        <Button kind="primary" autoFocus disabled={closing.saving} aria-busy={closing.saving || undefined}
          onClick={() => void saveAndClose(closing.path)}>{closing.saving ? '正在保存…' : '保存'}</Button>
      </>}>
      <p className="desktop-dialog-message">{closing.path} 有未保存的改动。不保存就关闭会丢掉这些改动。</p>
    </Dialog>}
    {menu && <FileMenu at={menu} items={menuItems(menu.target)} label={menu.target.kind === 'root' ? '文件夹操作' : `${menu.target.name} 的操作`}
      onClose={focus => {
        if (focus) menu.origin?.focus({ preventScroll: true });
        setMenu(undefined);
      }} />}
    {deleting && <Dialog size="small" title={`删除 ${deleting.entry.name}？`} onClose={() => { if (!deleting.busy) setDeleting(undefined); }}
      footer={<>
        <Button autoFocus disabled={deleting.busy} onClick={() => setDeleting(undefined)}>取消</Button>
        <Button kind="danger" disabled={deleting.busy} aria-busy={deleting.busy || undefined}
          onClick={() => void deleteEntry(deleting.entry)}>{deleting.busy ? '正在删除…' : '删除'}</Button>
      </>}>
      <p className="desktop-dialog-message">将删除 <code>{deleting.entry.path}</code>
        {deleting.entry.kind === 'directory' ? '，会删除文件夹里的全部内容' : ''}。删除后无法恢复，不会放进回收站。</p>
    </Dialog>}
    <span className="shell-visually-hidden" role="status">
      {entryNote && <span key={`entry-${entryNote.serial}`}>{entryNote.text}</span>}
      {evicted && <span key={evicted.serial}>已关闭最久未看的 {evicted.name}（最多同时打开 {maxFileTabs} 个文件）。</span>}
      {downloadNote && !downloadNote.failed && <span key={`download-${downloadNote.serial}`}>{downloadNote.text}</span>}
    </span>
  </aside>;
}
