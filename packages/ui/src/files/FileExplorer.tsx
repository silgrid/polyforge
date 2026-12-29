import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, CSSProperties, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react';
import { errorText, matchWorkspace } from '@polyforge/contract';
import { copyText } from '../kit/clipboard.ts';
import { ContextMenu, type ContextMenuItem } from '../kit/ContextMenu.tsx';
import { maxFileTabs, withFileTree } from '../kit/client-state.ts';
import type { FileTabs } from '../kit/client-state.ts';
import { downloadSessionFile } from '../kit/file-download.ts';
import { fileEdits, isDirty, useDirtyFiles } from './file-edit.ts';
import type { FileAt } from './file-edit.ts';
import { changeFileEntry, parentPath, within } from './file-entry.ts';
import type { EntryKind } from './file-entry.ts';
import { fileIdeLayout, scrollIntoContainer } from './file-ide-layout.ts';
import { fileIcon } from './file-types.ts';
import type { FileIconName } from './file-types.ts';
import { FileView } from './FileView.tsx';
import { usePhone } from '../kit/mobile-shell.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { readSessionRoute, sessionRouteFailure } from '../kit/session-upload.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { SidebarResize } from '../kit/SidebarResize.tsx';
import { SidePanelTabs, sidePanelTabId } from '../kit/SidePanelTabs.tsx';
import type { SidePanelTab } from '../kit/SidePanelTabs.tsx';
import { Button, Dialog, EmptyState, toast } from '../kit/ui/index.ts';
import './file-explorer.css';
import { connectionLost } from '../kit/host-login.ts';
import { useAfterOutage } from '../kit/after-outage.ts';

type Entry = { name: string; path: string; kind: 'directory' | 'file' };
type Listing = { path: string; entries: Entry[]; truncated: boolean };
type Resource<T> = { value: T } | { error: string };
type Icon = ComponentType<{ name: 'chevron' | 'close' | 'refresh' }>;
type Located = { place: FilesWorkspace; path: string };

const tree = '';
const gone = '这个文件所在的目录已经不在这台主机上。';

// Inline: the CSP's img-src refuses an icon set served by URL.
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

function decodeListing(body: unknown): Listing | undefined {
  if (body && typeof body === 'object' && 'path' in body && typeof body.path === 'string' &&
      'entries' in body && Array.isArray(body.entries) && body.entries.every(isEntry) &&
      'truncated' in body && typeof body.truncated === 'boolean') {
    return { path: body.path, entries: body.entries, truncated: body.truncated };
  }
}

function useListing({ place, path }: Located, revision: string) {
  const [resource, setResource] = useState<Resource<Listing>>();
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const { ok, status, body } = await readSessionRoute(place.id, 'files', path, controller.signal);
      if (!ok) throw new Error(sessionRouteFailure(status, '目录'));
      const value = decodeListing(body);
      if (!value) throw new Error('主机返回了无效的文件数据。');
      const entries = value.entries.map(entry => ({ ...entry, path: `${place.path}/${entry.path}` }));
      if (!controller.signal.aborted) setResource({ value: { ...value, entries } });
    }
    void load().catch(error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setResource({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [place.id, path, revision, outage.again]);
  return resource;
}

type MenuAt = { target: Entry; x: number; y: number; origin: HTMLElement | null; opener?: HTMLElement };
type Editing = { mode: 'create'; parent: string; kind: EntryKind } | { mode: 'rename'; path: string };

type TreeProps = {
  root: string;
  rootOf: (path: string) => string | undefined;
  at: (path: string) => Located | undefined;
  cwd?: string;
  revision: string;
  icon: Icon;
  activePath?: string;
  onOpen: (path: string) => void;
  expanded: ReadonlySet<string>;
  onToggle: (path: string, open: boolean) => void;
  downloading: ReadonlySet<string>;
  onDownload: (path: string) => void;
  reveal: RefObject<string | undefined>;
  onMenu: (at?: MenuAt) => void;
  menuPath?: string;
  focus: RefObject<string | undefined>;
  editing?: Editing;
  onCreate: (parent: string, kind: EntryKind, name: string) => Promise<void>;
  onRename: (entry: Entry, name: string) => Promise<void>;
  onEditDone: (focus?: string) => void;
};

function menuEvents(entry: Entry, onMenu: TreeProps['onMenu']) {
  return {
    onContextMenu(event: ReactMouseEvent<HTMLElement>) {
      event.preventDefault();
      event.stopPropagation();
      const origin = event.currentTarget.querySelector<HTMLElement>('.file-explorer-row');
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
      onMenu(open ? undefined : { target: entry, x: box.right, y: box.bottom + 2, origin: event.currentTarget, opener: event.currentTarget });
    }}><MoreIcon /></button>;
}

function MoreIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
    aria-hidden="true"><path d="M3.6 8h.01M8 8h.01M12.4 8h.01" /></svg>;
}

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

function useRevealRow(path: string, { reveal, focus, root, rootOf }: TreeProps) {
  const row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!row.current?.getClientRects().length || rootOf(path) !== root) return;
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
  const row = useRevealRow(entry.path, props);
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

const indent = (depth: number) => ({ marginInlineStart: depth * 14 });

function Directory({ path, depth, ...props }: TreeProps & { path: string; depth: number }) {
  const listing = useListing(props.at(path)!, props.revision);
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
  const row = useRevealRow(entry.path, props);
  const menuOpen = props.menuPath === entry.path;
  return <li>
    {props.editing?.mode === 'rename' && props.editing.path === entry.path ? <div className="file-explorer-item" style={indent(depth)}>
      <NameField label={`${entry.name} 的新名称`} value={entry.name} onSave={name => props.onRename(entry, name)}
        onDone={saved => props.onEditDone(saved ? undefined : entry.path)} />
    </div> : <div className="file-explorer-item" style={indent(depth)} data-menu={menuOpen || undefined} {...menuEvents(entry, props.onMenu)}>
      <button ref={row} type="button" className="shell-button file-explorer-row" data-here={props.cwd === entry.path || undefined}
        aria-description={props.cwd === entry.path ? '当前会话的目录' : undefined} aria-expanded={open} aria-controls={id}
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

function tabLabel(path: string, paths: readonly string[]) {
  const parts = path.split('/');
  const name = parts.at(-1)!;
  const twins = paths.filter(other => other !== path).map(other => other.split('/')).filter(other => other.at(-1) === name);
  if (!twins.length) return name;
  const apart = parts.slice(1, -1).findLast((folder, index, folders) => twins.every(twin => twin.at(index - folders.length - 1) !== folder));
  return `${name} · ${apart ?? parts.at(-2)}`;
}

function foldersTo(root: string, path: string) {
  const folders = [root];
  for (const name of path.slice(root.length + 1).split('/').filter(Boolean)) folders.push(`${folders.at(-1)}/${name}`);
  return folders;
}

export function FileExplorer({ places, roots, unread, session, hidden, icon: Icon, onClose, onRefresh, onInsert, expanded: paths, onExpandedChange,
  tabs, onTabsChange, viewport, width: expectedWidth, treeWidth, onTreeWidthChange, treeHidden = false, onTreeHiddenChange, reveal,
  onRevealDone, onOpenTerminal }: {
  places: readonly FilesWorkspace[]; roots: readonly FilesWorkspace[]; unread?: string;
  session?: { id: string; cwd: string }; hidden: boolean; icon: Icon; onClose: () => void; onRefresh: () => void;
  onInsert: (reference: string) => void;
  onOpenTerminal: (place: FilesWorkspace, folder: string) => void;
  expanded: readonly string[]; onExpandedChange: (paths: readonly string[]) => void;
  tabs: FileTabs; onTabsChange: (tabs: FileTabs) => void;
  viewport: number;
  width?: number;
  treeWidth?: number; onTreeWidthChange: (width: number) => void;
  treeHidden?: boolean; onTreeHiddenChange: (hidden: boolean) => void;
  reveal?: FileReveal; onRevealDone: (serial: number) => void;
}) {
  const panelId = useId();
  const aside = useRef<HTMLElement>(null);
  const [evicted, setEvicted] = useState<{ name: string; serial: number }>();
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(new Set());
  const [downloadNote, setDownloadNote] = useState<{ text: string; failed: boolean; serial: number }>();
  const viewed = useRef(new Map<string, number>());
  const viewSerial = useRef(0);
  const focusTab = useRef(false);
  const [revision, setRevision] = useState(0);
  const dirty = useDirtyFiles();
  const open: FileTabs = { paths: [...tabs.paths, ...dirty.filter(path => !tabs.paths.includes(path))], active: tabs.active };
  const opened = open.paths.includes(open.active) ? open.active : tree;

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
  const layout = !phone ? fileIdeLayout(panelWidth, viewport, treeWidth) : { split: false } as const;

  const [lastFile, setLastFile] = useState<string>();
  const lastOpen = lastFile && open.paths.includes(lastFile) ? lastFile : undefined;
  const active = !layout.split || opened !== tree ? opened : lastOpen ?? open.paths.at(-1) ?? tree;
  useEffect(() => {
    if (active === tree) return;
    viewed.current.set(active, ++viewSerial.current);
    setLastFile(active);
  }, [active]);
  useLayoutEffect(() => {
    if (!focusTab.current) return;
    focusTab.current = false;
    const target = !phone ? '[role="tab"][aria-selected="true"]' : active === tree ? '.file-explorer-row[aria-current="true"]'
      : '.file-phone-head button';
    aside.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [active]);

  const missing = unread ?? gone;
  const rootOf = (path: string) => matchWorkspace(roots, path);
  const at = (path: string): Located | undefined => {
    const owner = matchWorkspace(places, path);
    const place = places.find(item => item.path === owner);
    return place && { place, path: path.slice(place.path.length + 1) };
  };
  const save = (path: string, overwrite = false) => {
    const file = at(path);
    const to: FileAt = file ? { id: file.place.id, path: file.path } : { missing };
    return fileEdits.save(path, to, { overwrite });
  };

  const cwd = session?.cwd.replace(/\/+$/, '') || undefined;
  const home = cwd && rootOf(cwd);
  const here = home && cwd ? foldersTo(home, cwd) : [];
  const [folded, setFolded] = useState<readonly string[]>([]);
  const expanded = new Set([...paths, ...here].filter(path => !folded.includes(path)));
  const unfold = (folders: readonly string[]) => {
    setFolded(list => list.filter(path => !folders.includes(path)));
    const added = folders.filter(path => !expanded.has(path));
    if (added.length) onExpandedChange(withFileTree([...paths, ...added]));
  };
  const toggle = (path: string, isOpen: boolean) => {
    if (isOpen) return unfold([path]);
    if (here.includes(path)) setFolded(list => [...list, path]);
    if (paths.includes(path)) onExpandedChange(paths.filter(item => item !== path));
  };

  const [closing, setClosing] = useState<{ path: string; saving: boolean }>();
  const asking = useRef<string>(undefined);
  asking.current = closing?.path;

  function openFile(path: string) {
    let next = open.paths.includes(path) ? [...open.paths] : [...open.paths, path];
    if (next.length > maxFileTabs) {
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

  const [target, setTarget] = useState<{ path: string; line: number; serial: number }>();
  const revealRow = useRef<string>(undefined);
  const [, setRevealed] = useState(0);
  const applied = useRef<number>(undefined);
  const [linked, setLinked] = useState<string>();
  useEffect(() => { if (hidden) setLinked(undefined); }, [hidden]);
  useEffect(() => {
    setFolded([]);
    revealRow.current = cwd;
    setRevealed(value => value + 1);
  }, [session?.id, cwd]);
  useEffect(() => {
    if (!reveal || !at(reveal.path) || applied.current === reveal.serial) return;
    applied.current = reveal.serial;
    const root = rootOf(reveal.path);
    const folders = root ? foldersTo(root, reveal.path) : [];
    unfold(reveal.kind === 'file' ? folders.slice(0, -1) : folders);
    setLinked(reveal.kind === 'file' ? reveal.path : undefined);
    if (reveal.kind === 'file') {
      openFile(reveal.path);
      setTarget(reveal.line ? { path: reveal.path, line: reveal.line, serial: reveal.serial } : undefined);
    } else if (!layout.split) {
      onTabsChange({ paths: open.paths, active: tree });
    }
    revealRow.current = reveal.path;
    setRevealed(value => value + 1);
    onRevealDone(reveal.serial);
  });

  async function download(path: string) {
    const file = at(path);
    if (!file || downloading.has(path)) return;
    const name = path.split('/').at(-1) ?? path;
    const note = (text: string, failed: boolean) => setDownloadNote(last => ({ text, failed, serial: (last?.serial ?? 0) + 1 }));
    setDownloading(paths => new Set(paths).add(path));
    setDownloadNote(undefined);
    try {
      const saved = await downloadSessionFile(file.place.id, file.path);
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
    fileEdits.discard(path);
    onTabsChange({ paths: next, active: active === path ? next[index] ?? next[index - 1] ?? tree : active });
  }

  function closeFile(path: string) {
    if (dirty.includes(path)) setClosing({ path, saving: false });
    else removeTab(path);
  }

  async function saveAndClose(path: string) {
    setClosing({ path, saving: true });
    await save(path);
    const saved = !isDirty(fileEdits.get(path));
    const stillAsking = asking.current === path;
    if (stillAsking) setClosing(undefined);
    if (saved && stillAsking) removeTab(path);
    else if (!saved) {
      onTabsChange({ paths: open.paths, active: path });
      if (!stillAsking) toast(`${tabLabel(path, open.paths)} 未保存。`, { tone: 'error' });
    } else toast(`已保存 ${tabLabel(path, open.paths)}。`);
  }

  const [menu, setMenu] = useState<MenuAt>();
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<{ entry: Entry; busy: boolean }>();
  const [entryNote, setEntryNote] = useState<{ text: string; serial: number }>();
  const focusRow = useRef<string>(undefined);
  const announce = (text: string) => setEntryNote(last => ({ text, serial: (last?.serial ?? 0) + 1 }));
  const folderOf = (target: Entry) => target.kind === 'directory' ? target.path : parentPath(target.path);

  function startCreate(parent: string, kind: EntryKind) {
    unfold([parent]);
    if (!layout.split && active !== tree) onTabsChange({ paths: open.paths, active: tree });
    setEditing({ mode: 'create', parent, kind });
  }

  async function createEntry(parent: string, kind: EntryKind, name: string) {
    const folder = at(parent)!;
    const made = await changeFileEntry(folder.place.id, { op: 'create', parent: folder.path, name, kind });
    focusRow.current = `${folder.place.path}/${made.path}`;
    setRevision(value => value + 1);
    announce(`已新建${kind === 'directory' ? '文件夹' : '文件'} ${made.path}`);
  }

  async function renameEntry(entry: Entry, name: string) {
    if (name === entry.name) return;
    if (dirty.some(path => within(path, entry.path))) throw new Error('有未保存的改动：先保存或关闭这些文件再重命名。');
    const from = at(entry.path)!;
    const moved = await changeFileEntry(from.place.id, { op: 'rename', path: from.path, name });
    const to = `${from.place.path}/${moved.path}`;
    const move = (path: string) => within(path, entry.path) ? to + path.slice(entry.path.length) : path;
    if (open.paths.some(path => within(path, entry.path))) onTabsChange({ paths: open.paths.map(move), active: move(open.active) });
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.map(move));
    focusRow.current = to;
    setRevision(value => value + 1);
    announce(`已重命名为 ${moved.path}`);
  }

  async function deleteEntry(entry: Entry) {
    const file = at(entry.path)!;
    setDeleting({ entry, busy: true });
    try {
      await changeFileEntry(file.place.id, { op: 'delete', path: file.path });
    } catch (error) {
      setDeleting(undefined);
      toast(`无法删除 ${entry.path}：${errorText(error)}`, { tone: 'error' });
      return;
    }
    setDeleting(undefined);
    const deleted = open.paths.filter(path => within(path, entry.path));
    for (const path of deleted) fileEdits.discard(path);
    if (deleted.length) onTabsChange({ paths: open.paths.filter(path => !deleted.includes(path)), active: deleted.includes(open.active) ? tree : open.active });
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.filter(path => !within(path, entry.path)));
    focusRow.current = parentPath(entry.path);
    setRevision(value => value + 1);
    announce(`已删除 ${entry.path}`);
  }

  function copyPath({ path }: Entry) {
    void copyText(path).then(() => toast(`已复制路径 ${path}`), () => toast('浏览器拒绝了复制，请重试。', { tone: 'error' }));
  }

  const menuItems = (target: Entry): ContextMenuItem[] => [
    { label: '新建文件', run: () => startCreate(folderOf(target), 'file') },
    { label: '新建文件夹', run: () => startCreate(folderOf(target), 'directory') },
    ...places.some(place => place.path === target.path) ? [] : [
      { label: '重命名', run: () => setEditing({ mode: 'rename', path: target.path }) },
      { label: '删除', danger: true, run: () => setDeleting({ entry: target, busy: false }) },
    ],
    { label: '复制路径', focusBack: true, run: () => copyPath(target) },
    { label: '在终端打开', run: () => {
      const folder = at(folderOf(target))!;
      onOpenTerminal(folder.place, folder.path);
    } },
  ];

  const fileTabs: SidePanelTab[] = open.paths.map(path => {
    const label = tabLabel(path, open.paths);
    return { id: path, label, title: path, icon: <FileTypeIcon name={fileIcon(path)} />, closeLabel: `关闭 ${label}`,
      badge: dirty.includes(path) ? <span className="file-tab-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span> : undefined };
  });
  const sideTabs: SidePanelTab[] = layout.split ? fileTabs : [
    { id: tree, label: '文件', title: '所有工作空间的文件', icon: <FileTypeIcon name="folder" />, pinned: true },
    ...fileTabs,
  ];
  const activeIndex = sideTabs.findIndex(tab => tab.id === active);
  const refresh = <button type="button" className="shell-button shell-icon-button" aria-label="刷新文件" title="刷新文件"
    onClick={() => {
      setRevision(value => value + 1);
      onRefresh();
    }}><Icon name="refresh" /></button>;
  const header = (actions: ReactNode) => <SidePanelTabs label="文件标签" tabs={sideTabs} active={active} panelId={panelId}
    closeIcon={<Icon name="close" />} onSelect={id => onTabsChange({ paths: open.paths, active: id })} onClose={closeFile}
    actions={actions} collapseLabel="关闭文件栏" onCollapse={onClose} />;
  const reading = `${revision}:${session?.id ?? ''}`;
  const note = unread ?? (roots.length ? undefined : '这台主机还没有工作空间。');
  const editingIn = editing && rootOf(editing.mode === 'create' ? editing.parent : editing.path);
  const treeNav = <nav className="file-explorer-tree" aria-label="项目文件树">
    {note ? <p className="file-explorer-note" role="status">{note}</p> : <ul className="file-explorer-list" role="list">
      {roots.map(root => <Folder key={root.path} entry={{ name: root.name, path: root.path, kind: 'directory' }} depth={0}
        root={root.path} rootOf={rootOf} at={at} cwd={cwd} revision={reading} icon={Icon}
        activePath={active !== tree ? active : lastOpen} onOpen={path => {
          setLinked(undefined);
          openFile(path);
        }} expanded={expanded} onToggle={toggle}
        downloading={downloading} onDownload={path => void download(path)} reveal={revealRow}
        onMenu={setMenu} focus={focusRow} menuPath={menu?.target.path} editing={editingIn === root.path ? editing : undefined}
        onCreate={createEntry} onRename={renameEntry} onEditDone={focus => {
          if (focus !== undefined) focusRow.current = focus;
          setEditing(undefined);
        }} />)}
    </ul>}</nav>;
  const reference = (path: string) => {
    const name = cwd && within(path, cwd) ? path.slice(cwd.length + 1) : path;
    return `@${/[\s"\\]/.test(name) ? JSON.stringify(name) : name}`;
  };
  const fileView = active !== tree && <FileView key={active} path={active} place={at(active)?.place} missing={missing} revision={reading}
    onSave={overwrite => void save(active, overwrite)} onInsert={session && (() => onInsert(reference(active)))}
    downloading={downloading.has(active)} onDownload={() => void download(active)}
    target={target?.path === active ? target : undefined} phone={phone ? { active: !hidden, linked: linked === active, back: () => {
      setLinked(undefined);
      focusTab.current = true;
      onTabsChange({ paths: open.paths, active: tree });
    } } : undefined} />;
  const panel = (content: ReactNode) => <div id={panelId} className="file-explorer-panel"
    role={activeIndex >= 0 ? 'tabpanel' : undefined} aria-labelledby={activeIndex >= 0 ? sidePanelTabId(panelId, activeIndex) : undefined}>
    {content}
  </div>;

  return <aside ref={aside} className="shell-sidepanel shell-files-panel" aria-label="文件" hidden={hidden}
    data-layout={layout.split ? 'split' : undefined} data-phone={phone || undefined} onKeyDown={event => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (dirty.includes(active)) void save(active);
    }}>
    {layout.split ? <div className="file-ide">
      {!treeHidden && <section className="file-ide-tree" aria-label="文件树" style={{ width: layout.treeWidth }}>
        <header className="file-ide-tree-head">
          <span className="file-ide-tree-title" title="所有工作空间的文件"><FileTypeIcon name="folder" /><span>文件</span></span>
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
        {panel(fileView || <EmptyState icon={<FileTypeIcon name="file" />}>{treeHidden ? '未打开文件。' : '在左侧文件树中选择文件。'}</EmptyState>)}
      </div>
    </div> : phone ? <>
      {active === tree && <header className="file-phone-head">
        <div className="file-phone-title"><h2>文件</h2></div>
        {refresh}
        <button type="button" className="shell-button shell-icon-button" aria-label="关闭文件栏" title="关闭文件栏" onClick={onClose}>
          <Icon name="close" /></button>
      </header>}
      <div id={panelId} className="file-explorer-panel">
        <div className="file-explorer-body" hidden={active !== tree}>
          {treeNav}
        </div>
        {fileView}
      </div>
    </> : <>
      {header(refresh)}
      {panel(<>
        <div className="file-explorer-body" hidden={active !== tree}>
          {treeNav}
        </div>
        {fileView}
      </>)}
    </>}
    {downloadNote?.failed && <div className="file-explorer-download-failure" role="alert">
      <span>{downloadNote.text}</span>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭提示" title="关闭提示"
        onClick={() => setDownloadNote(undefined)}><Icon name="close" /></button>
    </div>}
    {closing && <Dialog size="small" title={`关闭 ${tabLabel(closing.path, open.paths)}？`} onClose={() => setClosing(undefined)}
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
    {menu && <ContextMenu className="file-explorer-menu" at={menu} opener={menu.opener} items={menuItems(menu.target)} label={`${menu.target.name} 的操作`}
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
