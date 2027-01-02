import { useEffect, useLayoutEffect, useRef } from 'react';
import { fileIcon, fileIconPaths } from '@polyforge/ui/files/model';
import type { DownloadFailure } from '@polyforge/ui/files/model';
import { positionPopoverRight } from '@polyforge/ui/kit/browser';
import { Button, Dialog } from '@polyforge/ui/kit/components';
import { isFileTab } from '@polyforge/ui/session/model';
import type { FileTab, Tab } from '@polyforge/ui/session/model';
import { lazyView, loadCopy, LoadState } from '../lazy-view.tsx';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

function FileTreeStandin({ anchor, failed, onClose }: {
  anchor: HTMLElement; failed: boolean; onClose: (how: 'escape' | 'outside' | 'button') => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = popup.current;
    if (!box) return;
    box.showPopover();
    if (anchor.getClientRects().length > 0) positionPopoverRight(box, anchor, { gap: 6, maxWidth: 296 });
    return () => { if (box.matches(':popover-open')) box.hidePopover(); };
  }, [anchor]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose('escape');
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (popup.current?.contains(target) || anchor.contains(target)) return;
      onClose('outside');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, onClose]);
  return <div ref={popup} popover="manual" role="dialog" aria-label={loadCopy.name('文件', failed)} className="file-tree-pop">
    <header className="file-tree-pop-head">
      <span className="file-tree-pop-title"><strong>文件</strong></span>
      <button type="button" className="shell-button shell-icon-button" aria-label="关闭文件树" title="关闭"
        onClick={() => onClose('button')}><Icon name="close" /></button>
    </header>
    <LoadState className="lazy-load-state" what="文件" failed={failed} />
  </div>;
}

const FileTreePopover = lazyView(
  () => import('@polyforge/ui/files').then(module => module.FileTreePopover),
  ({ anchor, onClose }, failed) => <FileTreeStandin anchor={anchor} failed={failed} onClose={onClose} />,
);

const FileView = lazyView(
  () => import('@polyforge/ui/files').then(module => module.FileView),
  (_props, failed) => <LoadState className="lazy-load-state" what="文件" failed={failed} />,
);

export function fileTabMark(tab: Tab, dirtyFiles: readonly string[]) {
  if (!isFileTab(tab)) return undefined;
  const kind = fileIcon(tab.path);
  return <>
    <svg className="shell-icon file-type-icon" data-icon={kind} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={fileIconPaths[kind]} /></svg>
    {dirtyFiles.includes(tab.path) && <span className="file-tab-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span>}
  </>;
}

export function DesktopFileTabView({ tab, state }: { tab: FileTab; state: ReturnType<typeof useDesktop> }) {
  const { desktopFiles } = state;
  return <FileView key={tab.path} path={tab.path} place={desktopFiles.placeOf(tab.path)}
    missing={desktopFiles.missing} revision={desktopFiles.viewRevision}
    onSave={overwrite => void desktopFiles.saveFile(tab.path, overwrite)}
    onInsert={desktopFiles.canInsert ? () => desktopFiles.insertReference(tab.path) : undefined}
    downloading={desktopFiles.downloading.has(tab.path)} onDownload={() => desktopFiles.downloadPath(tab.path)}
    target={desktopFiles.fileTarget?.path === tab.path ? desktopFiles.fileTarget : undefined} />;
}

function DownloadFailureToast({ failure, onClose }: { failure: DownloadFailure; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showPopover();
    return () => { if (element.matches(':popover-open')) element.hidePopover(); };
  }, []);
  return <div ref={ref} popover="manual" className="desktop-toast desktop-file-download-failure" data-tone="error" role="alert">
    <span>{failure.text}</span>
    <button type="button" className="shell-button shell-icon-button" aria-label="关闭提示" title="关闭提示" onClick={onClose}>
      <Icon name="close" />
    </button>
  </div>;
}

export function DesktopFiles({ state }: { state: ReturnType<typeof useDesktop> }) {
  const { connection, clientState, clientStore, desktopFiles } = state;
  const {
    anchor, filePlaces, fileRoots, unread, fileSession, activeFilePath, folded, setFolded,
    downloading, downloadNotice, downloadFailure, clearDownloadFailure, downloadPath,
    openFileTab, openTerminalAt, refreshFiles, onRenamed, onDeleted, fileReveal, clearFileReveal,
    fileRevision, closeTree, closingFile, cancelClosingFile, discardClosingFile, saveClosingFile,
  } = desktopFiles;

  return <>
    {anchor && <FileTreePopover anchor={anchor} places={filePlaces} roots={fileRoots} unread={unread}
      session={connection && fileSession} activePath={activeFilePath} expanded={clientState.fileTrees}
      onExpandedChange={fileTrees => clientStore.update({ fileTrees })} folded={folded} onFoldedChange={setFolded}
      downloading={downloading} onDownload={downloadPath} onOpenFile={path => openFileTab(path)}
      onOpenTerminal={openTerminalAt} onRefresh={refreshFiles} onRenamed={onRenamed} onDeleted={onDeleted}
      reveal={fileReveal} onRevealDone={clearFileReveal} revision={fileRevision} icon={Icon} onClose={closeTree} />}
    {downloadFailure && <DownloadFailureToast key={downloadFailure.serial} failure={downloadFailure} onClose={clearDownloadFailure} />}
    {closingFile && <Dialog size="small" title={`关闭 ${closingFile.label}？`} onClose={cancelClosingFile}
      footer={<>
        <Button onClick={cancelClosingFile}>取消</Button>
        <Button kind="danger" disabled={closingFile.saving} onClick={discardClosingFile}>不保存</Button>
        <Button kind="primary" autoFocus disabled={closingFile.saving} aria-busy={closingFile.saving || undefined}
          onClick={() => void saveClosingFile()}>{closingFile.saving ? '正在保存…' : '保存'}</Button>
      </>}>
      <p className="desktop-dialog-message">{closingFile.path} 有未保存的改动。不保存就关闭会丢掉这些改动。</p>
    </Dialog>}
    <span className="shell-visually-hidden" role="status">
      {downloadNotice && <span key={`download-${downloadNotice.serial}`}>{downloadNotice.text}</span>}
    </span>
  </>;
}
