import { useRef, useState } from 'react';
import { useRightPopover } from '../kit/menu.ts';
import type { RightPopoverClose } from '../kit/menu.ts';
import type { FileReveal, FilesWorkspace } from '../kit/open-in-files.ts';
import { FileTree, FileTypeIcon } from './FileTree.tsx';
import type { FileTreeIcon } from './FileTree.tsx';
import './file-explorer.css';

export type FileTreePopoverClose = RightPopoverClose;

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
  onSave?: () => void;
  onRenamed?: (from: string, to: string) => void;
  onDeleted?: (path: string) => void;
  reveal?: FileReveal;
  onRevealDone?: (serial: number) => void;
  revision?: number | string;
  icon: FileTreeIcon;
  onClose: (how: FileTreePopoverClose) => void;
};

export function FileTreePopover({
  anchor, places, roots, unread, session, activePath, expanded, onExpandedChange, folded, onFoldedChange,
  downloading, onDownload, onOpenFile, onOpenTerminal, onRefresh, onSave, onRenamed, onDeleted,
  reveal, onRevealDone, revision = 0, icon: Icon, onClose,
}: FileTreePopoverProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [localRevision, setLocalRevision] = useState(0);
  const { popup, dismiss } = useRightPopover(anchor, onClose, {
    gap: 6, maxWidth: 296, ignoreEscape: target => Boolean(target.closest('.file-explorer-name')), focusOnOpen: closeButton,
  });

  return <div ref={popup} popover="manual" role="dialog" aria-label="文件" className="file-tree-pop" onKeyDown={event => {
    if (!onSave || event.defaultPrevented) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    onSave();
  }}>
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
