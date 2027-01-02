import { useState } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import * as filesUi from '@polyforge/ui/files';
import { useFileFolds } from '@polyforge/ui/files/model';
import type { FilesWorkspace } from '@polyforge/ui/kit/browser';
import { useDocumentTheme } from '@polyforge/ui/kit/components';
import { Icon } from '../src/renderer/pages/ShellIcon.tsx';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

type PopoverProps = {
  anchor: HTMLElement;
  places: readonly FilesWorkspace[];
  roots: readonly FilesWorkspace[];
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
  onClose: (how: 'escape' | 'outside' | 'button') => void;
  icon: typeof Icon;
};

const Popover = (filesUi as { FileTreePopover?: ComponentType<PopoverProps> }).FileTreePopover;
const places: readonly FilesWorkspace[] = [
  { id: 'ws-work', name: 'work', path: '/fixture/work' },
  { id: 'ws-side', name: 'side', path: '/fixture/side' },
];
const sessions = {
  work: { id: 'ws-work', cwd: '/fixture/work' },
  side: { id: 'ws-side', cwd: '/fixture/side' },
} as const;
const downloading = new Set<string>();

function Fixture() {
  useDocumentTheme('light');
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [sessionKey, setSessionKey] = useState<'work' | 'side'>('work');
  const [activePath, setActivePath] = useState<string>();
  const [opened, setOpened] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const { folded, setFolded } = useFileFolds(sessions[sessionKey]);
  return <div style={{ display: 'flex', height: '100vh' }}>
    <aside style={{ width: 220, padding: 16, display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', borderRight: '1px solid var(--line)' }}>
      <button type="button" className="shell-button shell-icon-button" aria-label="文件" aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)} onClick={event => {
          const target = event.currentTarget;
          setAnchor(current => current ? null : target);
        }}>
        <Icon name="folder" />
      </button>
    </aside>
    <main style={{ flex: 1, padding: 24, display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: 12 }}>
      <output aria-label="已打开文件">{opened.join(',')}</output>
      <button type="button" onClick={() => setSessionKey(current => current === 'work' ? 'side' : 'work')}>切换会话</button>
      <button type="button">外部区域</button>
    </main>
    {anchor && Popover && <Popover anchor={anchor} places={places} roots={places} session={sessions[sessionKey]}
      activePath={activePath} expanded={expanded} onExpandedChange={setExpanded} folded={folded} onFoldedChange={setFolded}
      downloading={downloading} onDownload={() => undefined} onOpenFile={path => {
        setActivePath(path);
        setOpened(list => [...list, path]);
      }} onOpenTerminal={() => undefined} onRefresh={() => undefined} onClose={() => setAnchor(null)} icon={Icon} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
