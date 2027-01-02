import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { maxFileTabs } from '../kit/client-state.ts';
import type { FileTabs } from '../kit/client-state.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { useFileDownload } from './file-download-state.ts';
import { fileEdits, useDirtyFiles } from './file-edit.ts';
import type { FileAt } from './file-edit.ts';
import { within } from './file-entry.ts';
import { fileReference, locateFile, useFileFolds } from './file-folds.ts';
import { FileTree } from './FileTree.tsx';
import type { FileTreeIcon } from './FileTree.tsx';
import { FileView } from './FileView.tsx';
import './file-explorer.css';

const tree = '';
const gone = '这个文件所在的目录已经不在此主机上。';

export function FileExplorer({
  places, roots, unread, session, hidden, icon: Icon, onClose, onRefresh, onInsert, expanded: paths, onExpandedChange,
  tabs, onTabsChange, reveal, onRevealDone, onOpenTerminal, onRenamed, onDeleted,
}: {
  places: readonly FilesWorkspace[];
  roots: readonly FilesWorkspace[];
  unread?: string;
  session?: { id: string; cwd: string };
  hidden: boolean;
  icon: FileTreeIcon;
  onClose: () => void;
  onRefresh: () => void;
  onInsert: (reference: string) => void;
  onOpenTerminal: (place: FilesWorkspace, folder: string) => void;
  onRenamed?: (from: string, to: string) => void;
  onDeleted?: (path: string) => void;
  expanded: readonly string[];
  onExpandedChange: (paths: readonly string[]) => void;
  tabs: FileTabs;
  onTabsChange: (tabs: FileTabs) => void;
  reveal?: FileReveal;
  onRevealDone: (serial: number) => void;
}) {
  const panelId = useId();
  const aside = useRef<HTMLElement>(null);
  const { downloading, downloadNotice, downloadFailure, download, clearDownloadFailure } = useFileDownload();
  const { folded, setFolded } = useFileFolds(session);
  const focusTab = useRef(false);
  const [revision, setRevision] = useState(0);
  const dirty = useDirtyFiles();
  const open: FileTabs = { paths: [...tabs.paths, ...dirty.filter(path => !tabs.paths.includes(path))], active: tabs.active };
  const active = open.paths.includes(open.active) ? open.active : tree;

  const [lastFile, setLastFile] = useState<string>();
  const lastOpen = lastFile && open.paths.includes(lastFile) ? lastFile : undefined;
  useEffect(() => {
    if (active !== tree) setLastFile(active);
  }, [active]);
  useLayoutEffect(() => {
    if (!focusTab.current) return;
    focusTab.current = false;
    const target = active === tree ? '.file-explorer-row[aria-current="true"]' : '.file-phone-head button';
    aside.current?.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [active]);

  const missing = unread ?? gone;
  const at = (path: string) => locateFile(places, path);
  const save = (path: string, overwrite = false) => {
    const file = at(path);
    const to: FileAt = file ? { id: file.place.id, path: file.path } : { missing };
    return fileEdits.save(path, to, { overwrite });
  };
  const downloadPath = (path: string) => {
    const file = at(path);
    if (file) void download({ id: file.place.id, path: file.path }, path);
  };

  const cwd = session?.cwd.replace(/\/+$/, '') || undefined;

  function openFile(path: string) {
    const existing = open.paths.includes(path) ? open.paths : [...open.paths, path].slice(-maxFileTabs);
    focusTab.current = true;
    onTabsChange({ paths: existing, active: path });
  }

  const [target, setTarget] = useState<{ path: string; line: number; serial: number }>();
  const applied = useRef<number>(undefined);
  const [linked, setLinked] = useState<string>();
  useEffect(() => { if (hidden) setLinked(undefined); }, [hidden]);
  useEffect(() => {
    if (!reveal || !at(reveal.path) || applied.current === reveal.serial) return;
    applied.current = reveal.serial;
    setLinked(reveal.kind === 'file' ? reveal.path : undefined);
    if (reveal.kind === 'file') {
      openFile(reveal.path);
      setTarget(reveal.line ? { path: reveal.path, line: reveal.line, serial: reveal.serial } : undefined);
    } else {
      onTabsChange({ paths: open.paths, active: tree });
    }
    onRevealDone(reveal.serial);
  });

  const reading = `${revision}:${session?.id ?? ''}`;
  const refresh = <button type="button" className="shell-button shell-icon-button" aria-label="刷新文件" title="刷新文件"
    onClick={() => {
      setRevision(value => value + 1);
      onRefresh();
    }}><Icon name="refresh" /></button>;
  const treeNav = <FileTree places={places} roots={roots} unread={unread} session={session} revision={String(revision)} icon={Icon}
    activePath={active !== tree ? active : lastOpen} expanded={paths} onExpandedChange={onExpandedChange}
    folded={folded} onFoldedChange={setFolded} downloading={downloading} onDownload={downloadPath}
    onOpenFile={path => {
      setLinked(undefined);
      openFile(path);
    }} onOpenTerminal={onOpenTerminal} reveal={reveal} onRenamed={(from, to) => {
      const move = (path: string) => within(path, from) ? to + path.slice(from.length) : path;
      if (open.paths.some(path => within(path, from))) onTabsChange({ paths: open.paths.map(move), active: move(open.active) });
      onRenamed?.(from, to);
    }} onDeleted={deletedPath => {
      const removed = open.paths.filter(path => within(path, deletedPath));
      if (removed.length) {
        onTabsChange({
          paths: open.paths.filter(path => !removed.includes(path)),
          active: removed.includes(open.active) ? tree : open.active,
        });
      }
      onDeleted?.(deletedPath);
    }} />;
  const fileView = active !== tree && <FileView key={active} path={active} place={at(active)?.place} missing={missing} revision={reading}
    onSave={overwrite => void save(active, overwrite)} onInsert={session && (() => onInsert(fileReference(active, cwd)))}
    downloading={downloading.has(active)} onDownload={() => downloadPath(active)}
    target={target?.path === active ? target : undefined} phone={{ active: !hidden, linked: linked === active, back: () => {
      setLinked(undefined);
      focusTab.current = true;
      onTabsChange({ paths: open.paths, active: tree });
    } }} />;

  return <aside ref={aside} className="shell-sidepanel shell-files-panel" aria-label="文件" hidden={hidden} data-phone="true">
    {active === tree && <header className="file-phone-head">
      <div className="file-phone-title"><h2>文件</h2></div>
      {refresh}
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭文件栏" title="关闭文件栏" onClick={onClose}>
        <Icon name="close" /></button>
    </header>}
    <div id={panelId} className="file-explorer-panel">
      <div className="file-explorer-body" hidden={active !== tree}>{treeNav}</div>
      {fileView}
    </div>
    {downloadFailure && <div className="file-explorer-download-failure" role="alert">
      <span>{downloadFailure.text}</span>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭提示" title="关闭提示"
        onClick={clearDownloadFailure}><Icon name="close" /></button>
    </div>}
    <span className="shell-visually-hidden" role="status">
      {downloadNotice && <span key={`download-${downloadNotice.serial}`}>{downloadNotice.text}</span>}
    </span>
  </aside>;
}
