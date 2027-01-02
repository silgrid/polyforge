import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ComponentType, CSSProperties, MouseEvent as ReactMouseEvent, RefObject } from 'react';
import { errorText, matchWorkspace } from '@polyforge/contract';
import { useAfterOutage } from '../kit/after-outage.ts';
import { copyText } from '../kit/clipboard.ts';
import { withFileTree } from '../kit/client-state.ts';
import { ContextMenu, type ContextMenuItem } from '../kit/ContextMenu.tsx';
import { connectionLost } from '../kit/host-login.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { readSessionRoute, sessionRouteFailure } from '../kit/session-upload.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { Button, Dialog, toast } from '../kit/ui/index.ts';
import { fileEdits, useDirtyFiles } from './file-edit.ts';
import { changeFileEntry, parentPath, within } from './file-entry.ts';
import type { EntryKind } from './file-entry.ts';
import { scrollIntoContainer } from './file-ide-layout.ts';
import { fileIcon, fileIconPaths } from './file-types.ts';
import type { FileIconName } from './file-types.ts';
import './file-explorer.css';

type Entry = { name: string; path: string; kind: 'directory' | 'file' };
type Listing = { path: string; entries: Entry[]; truncated: boolean };
type Resource<T> = { value: T } | { error: string };
type MenuAt = { target: Entry; x: number; y: number; origin: HTMLElement | null; opener?: HTMLElement };
type Editing = { mode: 'create'; parent: string; kind: EntryKind } | { mode: 'rename'; path: string };

export type FileTreeIcon = ComponentType<{ name: 'chevron' | 'close' | 'refresh' }>;
export type LocatedFile = { place: FilesWorkspace; path: string };

export function locateFile(places: readonly FilesWorkspace[], path: string): LocatedFile | undefined {
  const owner = matchWorkspace(places, path);
  const place = places.find(item => item.path === owner);
  return place && { place, path: path.slice(place.path.length + 1) };
}

export function FileTypeIcon({ name }: { name: FileIconName | 'folder' }) {
  return <svg className="shell-icon file-type-icon" data-icon={name} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={fileIconPaths[name]} /></svg>;
}

function DownloadIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true"><path d="M8 2v8.5m-3.5-3.5L8 10.5 11.5 7M2.5 13.5h11" /></svg>;
}

function MoreIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
    aria-hidden="true"><path d="M3.6 8h.01M8 8h.01M12.4 8h.01" /></svg>;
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

function useListing({ place, path }: LocatedFile, revision: string) {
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

type NodeProps = {
  root: string;
  rootOf: (path: string) => string | undefined;
  at: (path: string) => LocatedFile | undefined;
  cwd?: string;
  revision: string;
  icon: FileTreeIcon;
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

function menuEvents(entry: Entry, onMenu: NodeProps['onMenu']) {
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

function MoreButton({ entry, onMenu, open }: { entry: Entry; onMenu: NodeProps['onMenu']; open: boolean }) {
  return <button type="button" className="shell-button shell-icon-button file-explorer-more" aria-label={`${entry.name} 的操作`}
    title="操作" aria-haspopup="menu" aria-expanded={open} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      const target = open
        ? undefined
        : { target: entry, x: box.right, y: box.bottom + 2, origin: event.currentTarget, opener: event.currentTarget };
      onMenu(target);
    }}><MoreIcon /></button>;
}

function NameField({ label, value, onSave, onDone }: {
  label: string; value: string; onSave: (name: string) => Promise<void>; onDone: (saved: boolean) => void;
}) {
  return <div className="file-explorer-name pf-inline-scope">
    <InlineField adding autoFocus layout="bare" label={label} value={value} maxLength={255} onCancel={() => onDone(false)}
      onSave={async name => {
        await onSave(name.trim());
        onDone(true);
      }} />
  </div>;
}

function useRevealRow(path: string, { reveal, focus, root, rootOf }: NodeProps) {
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

const indent = (depth: number) => ({ marginInlineStart: depth * 14 });

function FileRow({ entry, depth, ...props }: NodeProps & { entry: Entry; depth: number }) {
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
    </button>
    <button type="button" className="shell-button shell-icon-button file-explorer-download" aria-label={`下载 ${entry.name}`}
      title="下载" disabled={props.downloading.has(entry.path)} aria-busy={props.downloading.has(entry.path) || undefined}
      onClick={() => props.onDownload(entry.path)}><DownloadIcon /></button>
    <MoreButton entry={entry} onMenu={props.onMenu} open={menuOpen} />
  </li>;
}

function Directory({ path, depth, ...props }: NodeProps & { path: string; depth: number }) {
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

function Folder({ entry, depth, ...props }: NodeProps & { entry: Entry; depth: number }) {
  const Icon = props.icon;
  const open = props.expanded.has(entry.path);
  const id = useId();
  const row = useRevealRow(entry.path, props);
  const menuOpen = props.menuPath === entry.path;
  return <li>
    {props.editing?.mode === 'rename' && props.editing.path === entry.path ? <div className="file-explorer-item" style={indent(depth)}>
      <NameField label={`${entry.name} 的新名称`} value={entry.name} onSave={name => props.onRename(entry, name)}
        onDone={saved => props.onEditDone(saved ? undefined : entry.path)} />
    </div> : <div className="file-explorer-item" style={indent(depth)} data-menu={menuOpen || undefined}
      {...menuEvents(entry, props.onMenu)}>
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

function foldersTo(root: string, path: string) {
  const folders = [root];
  for (const name of path.slice(root.length + 1).split('/').filter(Boolean)) folders.push(`${folders.at(-1)}/${name}`);
  return folders;
}

function copyEntryPath({ path }: Entry) {
  void copyText(path).then(() => toast(`已复制路径 ${path}`), () => toast('浏览器拒绝了复制，请重试。', { tone: 'error' }));
}

type FoldState = { key: string; paths: readonly string[] };
let foldState: FoldState = { key: '', paths: [] };
const foldListeners = new Set<() => void>();

function subscribeFolds(listener: () => void) {
  foldListeners.add(listener);
  return () => { foldListeners.delete(listener); };
}

function updateFolds(key: string, update: (paths: readonly string[]) => readonly string[]) {
  const current = foldState.key === key ? foldState.paths : [];
  const next = update(current);
  if (foldState.key === key && next === current) return;
  foldState = { key, paths: next };
  for (const listener of foldListeners) listener();
}

export type FileTreeProps = {
  places: readonly FilesWorkspace[];
  roots: readonly FilesWorkspace[];
  unread?: string;
  session?: { id: string; cwd: string };
  revision: string;
  icon: FileTreeIcon;
  activePath?: string;
  expanded: readonly string[];
  onExpandedChange: (paths: readonly string[]) => void;
  downloading: ReadonlySet<string>;
  onDownload: (path: string) => void;
  onOpenFile: (path: string) => void;
  onOpenTerminal: (place: FilesWorkspace, folder: string) => void;
  onRenamed?: (from: string, to: string) => void;
  onDeleted?: (path: string) => void;
  reveal?: FileReveal;
  onRevealDone?: (serial: number) => void;
};

export function FileTree({
  places, roots, unread, session, revision, icon: Icon, activePath, expanded: paths, onExpandedChange,
  downloading, onDownload, onOpenFile, onOpenTerminal, onRenamed, onDeleted, reveal, onRevealDone,
}: FileTreeProps) {
  const [localRevision, setLocalRevision] = useState(0);
  const [menu, setMenu] = useState<MenuAt>();
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<{ entry: Entry; busy: boolean }>();
  const [entryNote, setEntryNote] = useState<{ text: string; serial: number }>();
  const [, setRevealed] = useState(0);
  const revealRow = useRef<string>(undefined);
  const focusRow = useRef<string>(undefined);
  const applied = useRef<number>(undefined);
  const dirty = useDirtyFiles();

  const rootOf = (path: string) => matchWorkspace(roots, path);
  const at = (path: string) => locateFile(places, path);
  const cwd = session?.cwd.replace(/\/+$/, '') || undefined;
  const home = cwd && rootOf(cwd);
  const here = home && cwd ? foldersTo(home, cwd) : [];
  const foldKey = `${session?.id ?? ''}\0${cwd ?? ''}`;
  const storedFolds = useSyncExternalStore(subscribeFolds, () => foldState, () => foldState);
  const folded = storedFolds.key === foldKey ? storedFolds.paths : [];
  const expanded = new Set([...paths, ...here].filter(path => !folded.includes(path)));

  const unfold = (folders: readonly string[]) => {
    updateFolds(foldKey, list => {
      const next = list.filter(path => !folders.includes(path));
      return next.length === list.length ? list : next;
    });
    const added = folders.filter(path => !expanded.has(path));
    if (added.length) onExpandedChange(withFileTree([...paths, ...added]));
  };
  const toggle = (path: string, isOpen: boolean) => {
    if (isOpen) return unfold([path]);
    if (here.includes(path)) updateFolds(foldKey, list => list.includes(path) ? list : [...list, path]);
    if (paths.includes(path)) onExpandedChange(paths.filter(item => item !== path));
  };

  useEffect(() => {
    if (foldState.key !== foldKey) updateFolds(foldKey, () => []);
    revealRow.current = cwd;
    setRevealed(value => value + 1);
  }, [foldKey, cwd]);

  useEffect(() => {
    if (!reveal || !at(reveal.path) || applied.current === reveal.serial) return;
    applied.current = reveal.serial;
    const root = rootOf(reveal.path);
    const folders = root ? foldersTo(root, reveal.path) : [];
    unfold(reveal.kind === 'file' ? folders.slice(0, -1) : folders);
    revealRow.current = reveal.path;
    setRevealed(value => value + 1);
    onRevealDone?.(reveal.serial);
  });

  const announce = (text: string) => setEntryNote(last => ({ text, serial: (last?.serial ?? 0) + 1 }));
  const folderOf = (target: Entry) => target.kind === 'directory' ? target.path : parentPath(target.path);

  function startCreate(parent: string, kind: EntryKind) {
    unfold([parent]);
    setEditing({ mode: 'create', parent, kind });
  }

  async function createEntry(parent: string, kind: EntryKind, name: string) {
    const folder = at(parent)!;
    const made = await changeFileEntry(folder.place.id, { op: 'create', parent: folder.path, name, kind });
    focusRow.current = `${folder.place.path}/${made.path}`;
    setLocalRevision(value => value + 1);
    announce(`已新建${kind === 'directory' ? '文件夹' : '文件'} ${made.path}`);
  }

  async function renameEntry(entry: Entry, name: string) {
    if (name === entry.name) return;
    if (dirty.some(path => within(path, entry.path))) throw new Error('有未保存的改动：先保存或关闭这些文件再重命名。');
    const from = at(entry.path)!;
    const moved = await changeFileEntry(from.place.id, { op: 'rename', path: from.path, name });
    const to = `${from.place.path}/${moved.path}`;
    const move = (path: string) => within(path, entry.path) ? to + path.slice(entry.path.length) : path;
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.map(move));
    onRenamed?.(entry.path, to);
    focusRow.current = to;
    setLocalRevision(value => value + 1);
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
    for (const path of dirty) {
      if (within(path, entry.path)) fileEdits.discard(path);
    }
    if (paths.some(path => within(path, entry.path))) onExpandedChange(paths.filter(path => !within(path, entry.path)));
    onDeleted?.(entry.path);
    focusRow.current = parentPath(entry.path);
    setLocalRevision(value => value + 1);
    announce(`已删除 ${entry.path}`);
  }

  const menuItems = (target: Entry): ContextMenuItem[] => [
    { label: '新建文件', run: () => startCreate(folderOf(target), 'file') },
    { label: '新建文件夹', run: () => startCreate(folderOf(target), 'directory') },
    ...places.some(place => place.path === target.path) ? [] : [
      { label: '重命名', run: () => setEditing({ mode: 'rename', path: target.path }) },
      { label: '删除', danger: true, run: () => setDeleting({ entry: target, busy: false }) },
    ],
    { label: '复制路径', focusBack: true, run: () => copyEntryPath(target) },
    { label: '在终端打开', run: () => {
      const folder = at(folderOf(target))!;
      onOpenTerminal(folder.place, folder.path);
    } },
  ];

  const reading = `${revision}:${localRevision}:${session?.id ?? ''}`;
  const note = unread ?? (roots.length ? undefined : '此主机暂无工作空间。');
  const editingIn = editing && rootOf(editing.mode === 'create' ? editing.parent : editing.path);

  return <>
    <nav className="file-explorer-tree" aria-label="项目文件树">
      {note ? <p className="file-explorer-note" role="status">{note}</p> : <ul className="file-explorer-list" role="list">
        {roots.map(root => <Folder key={root.path} entry={{ name: root.name, path: root.path, kind: 'directory' }} depth={0}
          root={root.path} rootOf={rootOf} at={at} cwd={cwd} revision={reading} icon={Icon} activePath={activePath}
          onOpen={onOpenFile} expanded={expanded} onToggle={toggle} downloading={downloading} onDownload={onDownload}
          reveal={revealRow} onMenu={setMenu} focus={focusRow} menuPath={menu?.target.path}
          editing={editingIn === root.path ? editing : undefined} onCreate={createEntry} onRename={renameEntry}
          onEditDone={focus => {
            if (focus !== undefined) focusRow.current = focus;
            setEditing(undefined);
          }} />)}
      </ul>}
    </nav>
    {menu && <ContextMenu className="file-explorer-menu" at={menu} opener={menu.opener} items={menuItems(menu.target)}
      label={`${menu.target.name} 的操作`} onClose={focus => {
        if (focus) menu.origin?.focus({ preventScroll: true });
        setMenu(undefined);
      }} />}
    {deleting && <Dialog size="small" title={`删除 ${deleting.entry.name}？`}
      onClose={() => { if (!deleting.busy) setDeleting(undefined); }}
      footer={<>
        <Button autoFocus disabled={deleting.busy} onClick={() => setDeleting(undefined)}>取消</Button>
        <Button kind="danger" disabled={deleting.busy} aria-busy={deleting.busy || undefined}
          onClick={() => void deleteEntry(deleting.entry)}>{deleting.busy ? '正在删除…' : '删除'}</Button>
      </>}>
      <p className="desktop-dialog-message">将删除 <code>{deleting.entry.path}</code>
        {deleting.entry.kind === 'directory' ? '，会删除文件夹里的全部内容' : ''}。删除后无法恢复，不会放进回收站。</p>
    </Dialog>}
    <span className="shell-visually-hidden" role="status">
      {entryNote && <span key={entryNote.serial}>{entryNote.text}</span>}
    </span>
  </>;
}
