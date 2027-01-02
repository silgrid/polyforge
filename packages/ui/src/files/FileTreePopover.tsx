import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { positionPopoverRight } from '../kit/menu.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { FileTree, FileTypeIcon } from './FileTree.tsx';
import type { FileTreeIcon } from './FileTree.tsx';
import './file-explorer.css';

export type FileTreePopoverClose = 'escape' | 'outside' | 'button';

export type FileTreePopoverProps = {
  anchor: HTMLElement;
  places: readonly FilesWorkspace[];
  roots: readonly FilesWorkspace[];
  unread?: string;
  session?: { id: string; cwd: string };
  activePath?: string;
  expanded: readonly string[];
  onExpandedChange: (paths: readonly string[]) => void;
  folded: readonly string[];
  onFoldedChange: (paths: readonly string[]) => void;
  downloading: ReadonlySet<string>;
  onDownload: (path: string) => void;
  onOpenFile: (path: string) => void;
  onOpenTerminal: (place: FilesWorkspace, folder: string) => void;
  onRefresh: () => void;
  onRenamed?: (from: string, to: string) => void;
  onDeleted?: (path: string) => void;
  reveal?: FileReveal;
  onRevealDone?: (serial: number) => void;
  revision?: number | string;
  icon: FileTreeIcon;
  onClose: (how: FileTreePopoverClose) => void;
};

const popoverMargin = 8;
const popoverWidth = 296;
const popoverOptions = { gap: 6, maxWidth: popoverWidth };

function clampPopover(popup: HTMLElement) {
  const right = window.innerWidth - popoverMargin;
  const bottom = window.innerHeight - popoverMargin;
  const width = Math.max(0, Math.min(popoverWidth, right - popoverMargin));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${Math.max(0, bottom - popoverMargin)}px`;
  const left = parseFloat(popup.style.left) || popoverMargin;
  const top = parseFloat(popup.style.top) || popoverMargin;
  popup.style.left = `${Math.round(Math.max(popoverMargin, Math.min(left, right - popup.offsetWidth)))}px`;
  popup.style.top = `${Math.round(Math.max(popoverMargin, Math.min(top, bottom - popup.offsetHeight)))}px`;
}

function placeTreePopover(popup: HTMLElement, anchor: HTMLElement) {
  if (anchor.getClientRects().length > 0) positionPopoverRight(popup, anchor, popoverOptions);
  else clampPopover(popup);
}

export function FileTreePopover({
  anchor, places, roots, unread, session, activePath, expanded, onExpandedChange, folded, onFoldedChange,
  downloading, onDownload, onOpenFile, onOpenTerminal, onRefresh, onRenamed, onDeleted,
  reveal, onRevealDone, revision = 0, icon: Icon, onClose,
}: FileTreePopoverProps) {
  const popup = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [localRevision, setLocalRevision] = useState(0);

  function dismiss(how: FileTreePopoverClose) {
    if (how !== 'outside' && anchor.isConnected && anchor.getClientRects().length > 0) {
      anchor.focus({ preventScroll: true });
    }
    closeRef.current(how);
  }

  useLayoutEffect(() => {
    const box = popup.current;
    if (!box) return;
    const place = () => {
      if (!anchor.isConnected) {
        closeRef.current('outside');
        return;
      }
      placeTreePopover(box, anchor);
    };
    box.showPopover();
    place();
    closeButton.current?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(anchor);
    resize.observe(box);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [anchor]);

  useLayoutEffect(() => {
    if (!anchor.isConnected) {
      closeRef.current('outside');
      return;
    }
    const box = popup.current;
    if (box) placeTreePopover(box, anchor);
  });

  useEffect(() => {
    // Bubble phase: ContextMenu and InlineField consume Escape before the popover does.
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('dialog:modal')) return;
      if (event.target instanceof Element && event.target.closest('.file-explorer-name')) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss('escape');
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (popup.current?.contains(target) || anchor.contains(target)) return;
      if (target.closest('dialog')) return;
      dismiss('outside');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor]);

  return <div ref={popup} popover="manual" role="dialog" aria-label="文件" className="file-tree-pop">
    <header className="file-tree-pop-head">
      <span className="file-tree-pop-title">
        <FileTypeIcon name="folder" />
        <strong>文件</strong>
      </span>
      <button type="button" className="shell-button shell-icon-button" aria-label="刷新文件" title="刷新文件"
        onClick={() => {
          setLocalRevision(value => value + 1);
          onRefresh();
        }}><Icon name="refresh" /></button>
      <button ref={closeButton} type="button" className="shell-button shell-icon-button" aria-label="关闭文件树" title="关闭"
        onClick={() => dismiss('button')}><Icon name="close" /></button>
    </header>
    <div className="file-explorer-body">
      <FileTree places={places} roots={roots} unread={unread} session={session} revision={`${revision}:${localRevision}`}
        icon={Icon} activePath={activePath} expanded={expanded} onExpandedChange={onExpandedChange}
        folded={folded} onFoldedChange={onFoldedChange} downloading={downloading} onDownload={onDownload}
        onOpenFile={onOpenFile} onOpenTerminal={onOpenTerminal} onRenamed={onRenamed} onDeleted={onDeleted}
        reveal={reveal} onRevealDone={onRevealDone} />
    </div>
  </div>;
}
