import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { maxFileTabs } from '../kit/client-state.ts';
import type { FileTabs } from '../kit/client-state.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { SidebarResize } from '../kit/SidebarResize.tsx';
import { SidePanelTabs, sidePanelTabId } from '../kit/SidePanelTabs.tsx';
import type { SidePanelTab } from '../kit/SidePanelTabs.tsx';
import { Button, Dialog, EmptyState, toast } from '../kit/ui/index.ts';
import { useFileDownload } from './file-download-state.ts';
import { fileEdits, isDirty, useDirtyFiles } from './file-edit.ts';
import type { FileAt } from './file-edit.ts';
import { within } from './file-entry.ts';
import { fileIdeLayout } from './file-ide-layout.ts';
import { fileIcon } from './file-types.ts';
import { FileTree, FileTypeIcon, locateFile } from './FileTree.tsx';
import type { FileTreeIcon } from './FileTree.tsx';
import { FileView } from './FileView.tsx';
import './file-explorer.css';

const tree = '';
const gone = '这个文件所在的目录已经不在此主机上。';

function TreeToggleIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"
    aria-hidden="true"><path d="M2 3h12v10H2zM6 3v10" /></svg>;
}

function tabLabel(path: string, paths: readonly string[]) {
  const parts = path.split('/');
  const name = parts.at(-1)!;
  const twins = paths.filter(other => other !== path).map(other => other.split('/')).filter(other => other.at(-1) === name);
  if (!twins.length) return name;
  const apart = parts.slice(1, -1).findLast((folder, index, folders) => twins.every(twin => twin.at(index - folders.length - 1) !== folder));
  return `${name} · ${apart ?? parts.at(-2)}`;
}

function useElementWidth(node: RefObject<HTMLElement | null>, initial = 0) {
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    const measure = () => {
      const next = element.getBoundingClientRect().width;
      if (next > 0) setWidth(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [node]);
  return width;
}

function fileReference(path: string, cwd?: string) {
  const name = cwd && within(path, cwd) ? path.slice(cwd.length + 1) : path;
  return `@${/[\s"\\]/.test(name) ? JSON.stringify(name) : name}`;
}

export function FileExplorer({ places, roots, unread, session, hidden, icon: Icon, onClose, onRefresh, onInsert, expanded: paths, onExpandedChange,
  tabs, onTabsChange, viewport, width: expectedWidth, treeWidth, onTreeWidthChange, treeHidden = false, onTreeHiddenChange, reveal,
  onRevealDone, onOpenTerminal }: {
  places: readonly FilesWorkspace[]; roots: readonly FilesWorkspace[]; unread?: string;
  session?: { id: string; cwd: string }; hidden: boolean; icon: FileTreeIcon; onClose: () => void; onRefresh: () => void;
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
  const { downloading, downloadNotice, downloadFailure, download, clearDownloadFailure } = useFileDownload();
  const viewed = useRef(new Map<string, number>());
  const viewSerial = useRef(0);
  const focusTab = useRef(false);
  const [revision, setRevision] = useState(0);
  const dirty = useDirtyFiles();
  const open: FileTabs = { paths: [...tabs.paths, ...dirty.filter(path => !tabs.paths.includes(path))], active: tabs.active };
  const opened = open.paths.includes(open.active) ? open.active : tree;

  const panelWidth = useElementWidth(aside, expectedWidth);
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
    } else if (!layout.split) {
      onTabsChange({ paths: open.paths, active: tree });
    }
    onRevealDone(reveal.serial);
  });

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

  const fileTabs: SidePanelTab[] = open.paths.map(path => {
    const label = tabLabel(path, open.paths);
    return {
      id: path, label, title: path, icon: <FileTypeIcon name={fileIcon(path)} />, closeLabel: `关闭 ${label}`,
      badge: dirty.includes(path) ? <span className="file-tab-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span> : undefined,
    };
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
  const treeNav = <FileTree places={places} roots={roots} unread={unread} session={session} revision={String(revision)} icon={Icon}
    activePath={active !== tree ? active : lastOpen} expanded={paths} onExpandedChange={onExpandedChange} downloading={downloading}
    onDownload={downloadPath} onOpenFile={path => {
      setLinked(undefined);
      openFile(path);
    }} onOpenTerminal={onOpenTerminal} reveal={reveal} onRenamed={(from, to) => {
      const move = (path: string) => within(path, from) ? to + path.slice(from.length) : path;
      if (open.paths.some(path => within(path, from))) onTabsChange({ paths: open.paths.map(move), active: move(open.active) });
    }} onDeleted={deletedPath => {
      const removed = open.paths.filter(path => within(path, deletedPath));
      for (const path of removed) fileEdits.discard(path);
      if (removed.length) {
        onTabsChange({
          paths: open.paths.filter(path => !removed.includes(path)),
          active: removed.includes(open.active) ? tree : open.active,
        });
      }
    }} />;
  const fileView = active !== tree && <FileView key={active} path={active} place={at(active)?.place} missing={missing} revision={reading}
    onSave={overwrite => void save(active, overwrite)} onInsert={session && (() => onInsert(fileReference(active, cwd)))}
    downloading={downloading.has(active)} onDownload={() => downloadPath(active)}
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
        <div className="file-explorer-body" hidden={active !== tree}>{treeNav}</div>
        {fileView}
      </div>
    </> : <>
      {header(refresh)}
      {panel(<>
        <div className="file-explorer-body" hidden={active !== tree}>{treeNav}</div>
        {fileView}
      </>)}
    </>}
    {downloadFailure && <div className="file-explorer-download-failure" role="alert">
      <span>{downloadFailure.text}</span>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭提示" title="关闭提示"
        onClick={clearDownloadFailure}><Icon name="close" /></button>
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
    <span className="shell-visually-hidden" role="status">
      {evicted && <span key={evicted.serial}>已关闭最久未看的 {evicted.name}（最多同时打开 {maxFileTabs} 个文件）。</span>}
      {downloadNotice && <span key={`download-${downloadNotice.serial}`}>{downloadNotice.text}</span>}
    </span>
  </aside>;
}
