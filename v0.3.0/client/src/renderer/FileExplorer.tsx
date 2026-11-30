import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { errorText } from '../shared/contract.ts';
import './file-explorer.css';

type Entry = { name: string; path: string; kind: 'directory' | 'file' };
type Listing = { path: string; entries: Entry[]; truncated: boolean };
type Preview = { path: string; text: string; truncated: boolean };
type Resource<T> = { value: T } | { error: string };
type Icon = ComponentType<{ name: 'folder' | 'chevron' | 'arrow' | 'terminal' | 'close' }>;
type Selection = { entry: Entry; button: HTMLButtonElement };

function isEntry(value: unknown): value is Entry {
  return Boolean(value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' &&
    'path' in value && typeof value.path === 'string' && 'kind' in value && (value.kind === 'directory' || value.kind === 'file'));
}

function useFileResource<T>(sessionId: string, endpoint: 'files' | 'file-preview', path: string, decode: (body: unknown) => T | undefined) {
  const [resource, setResource] = useState<Resource<T>>();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ path });
    async function load() {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${endpoint}?${query}`, {
        credentials: 'same-origin', redirect: 'error', signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const detail = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : undefined;
        throw new Error(detail || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
      }
      const value = decode(body);
      if (!value) throw new Error('工作站返回了无效的文件数据。');
      if (!controller.signal.aborted) setResource({ value });
    }
    void load().catch(error => {
      if (!controller.signal.aborted) setResource({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [sessionId, endpoint, path, decode]);
  return resource;
}

function decodeListing(body: unknown): Listing | undefined {
  if (body && typeof body === 'object' && 'path' in body && typeof body.path === 'string' &&
      'entries' in body && Array.isArray(body.entries) && body.entries.every(isEntry) &&
      'truncated' in body && typeof body.truncated === 'boolean') {
    return { path: body.path, entries: body.entries, truncated: body.truncated };
  }
}

function decodePreview(body: unknown): Preview | undefined {
  if (body && typeof body === 'object' && 'path' in body && typeof body.path === 'string' &&
      'text' in body && typeof body.text === 'string' && 'truncated' in body && typeof body.truncated === 'boolean') {
    return { path: body.path, text: body.text, truncated: body.truncated };
  }
}

type TreeProps = {
  sessionId: string;
  icon: Icon;
  activePath?: string;
  onSelect: (selection: Selection) => void;
  expanded: ReadonlySet<string>;
  onToggle: (path: string, open: boolean) => void;
};

function Directory({ path, depth = 0, ...tree }: TreeProps & { path: string; depth?: number }) {
  const Icon = tree.icon;
  const listing = useFileResource(tree.sessionId, 'files', path, decodeListing);
  if (!listing) return <p className="file-explorer-note" role="status">正在读取目录…</p>;
  if ('error' in listing) return <p className="file-explorer-note" role="alert">{listing.error}</p>;
  const { entries, truncated } = listing.value;
  return <>
    {entries.length ? <ul className="file-explorer-list" role="list">
      {entries.map(entry => entry.kind === 'directory'
        ? <Folder key={entry.path} entry={entry} depth={depth} {...tree} />
        : <li key={entry.path}><button type="button" className="shell-button file-explorer-row" title={entry.path}
          style={{ paddingInlineStart: 9 + depth * 12 }} aria-current={tree.activePath === entry.path ? 'true' : undefined}
          onClick={event => tree.onSelect({ entry, button: event.currentTarget })}>
          <Icon name="terminal" /><span>{entry.name}</span>
        </button></li>)}
    </ul> : <p className="file-explorer-note">此目录为空。</p>}
    {truncated && <p className="file-explorer-note" role="status">目录列表已截断。</p>}
  </>;
}

function Folder({ entry, depth, ...tree }: TreeProps & { entry: Entry; depth: number }) {
  const Icon = tree.icon;
  const open = tree.expanded.has(entry.path);
  const id = useId();
  return <li>
    <button type="button" className="shell-button file-explorer-row" aria-expanded={open} aria-controls={id}
      style={{ paddingInlineStart: 9 + depth * 12 }} title={entry.path} onClick={() => tree.onToggle(entry.path, !open)}>
      <Icon name={open ? 'chevron' : 'arrow'} /><Icon name="folder" /><span>{entry.name}</span>
    </button>
    <div id={id} hidden={!open}>
      {open && <Directory path={entry.path} depth={depth + 1} {...tree} />}
    </div>
  </li>;
}

function FilePreview({ sessionId, entry, icon: Icon, onClose, onInsert }: {
  sessionId: string; entry: Entry; icon: Icon; onClose: () => void; onInsert: (reference: string) => void;
}) {
  const preview = useFileResource(sessionId, 'file-preview', entry.path, decodePreview);
  const heading = useRef<HTMLHeadingElement>(null);
  const [inserted, setInserted] = useState(0);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <section className="file-explorer-preview" aria-label="文件预览">
    <div className="file-explorer-preview-bar">
      <h3 ref={heading} tabIndex={-1} title={entry.path}>{entry.name}</h3>
      <button type="button" className="file-explorer-insert" onClick={() => {
        const path = /[\s"\\]/.test(entry.path) ? JSON.stringify(entry.path) : entry.path;
        onInsert(`@${path}`);
        setInserted(count => count + 1);
      }}>插入草稿</button>
      <button type="button" className="shell-button shell-icon-button file-explorer-preview-close" aria-label="关闭文件预览"
        title="关闭文件预览" onClick={onClose}><Icon name="close" /></button>
    </div>
    {!preview ? <p className="file-explorer-note" role="status">正在读取文件…</p>
      : 'error' in preview ? <p className="file-explorer-note" role="alert">{preview.error}</p>
      : <>
        {preview.value.text ? <pre tabIndex={0}>{preview.value.text}</pre> : <p className="file-explorer-note">此文件为空。</p>}
        {preview.value.truncated && <p className="file-explorer-note" role="status">文件预览已截断。</p>}
      </>}
    <span className="shell-visually-hidden" role="status">{inserted > 0 && <span key={inserted}>已插入草稿。</span>}</span>
  </section>;
}

// The expanded folders of a session's tree, with `''` for its root. A session seen for the first
// time shows its root open; the App keeps the list with the page's UI state.
const rootOnly: readonly string[] = [''];

// The App keys this subtree by connection, selected pane, and active session, and keeps it
// mounted while the panel is collapsed so the preview survives a reopen.
function SessionFiles({ session, icon: Icon, onInsert, expanded: paths = rootOnly, onExpandedChange }: {
  session: { id: string; cwd: string; label: string }; icon: Icon; onInsert: (reference: string) => void;
  expanded?: readonly string[]; onExpandedChange: (paths: string[]) => void;
}) {
  const expanded = new Set(paths);
  const toggle = (path: string, open: boolean) => onExpandedChange([...paths.filter(item => item !== path), ...open ? [path] : []]);
  const open = expanded.has('');
  const [selection, setSelection] = useState<Selection>();
  const root = useRef<HTMLButtonElement>(null);
  const id = useId();
  return <div className="file-explorer-body">
    <button ref={root} type="button" className="shell-button file-explorer-row file-explorer-root" aria-expanded={open}
      aria-controls={id} onClick={() => { toggle('', !open); setSelection(undefined); }}>
      <Icon name={open ? 'chevron' : 'arrow'} /><Icon name="folder" /><span>{session.label}</span>
    </button>
    <div id={id} className="file-explorer-root-body" hidden={!open}>
      {open && <>
        <p className="file-explorer-directory" aria-label="当前目录" title={session.cwd}>{session.cwd || '工作站未提供当前目录'}</p>
        <nav aria-label="项目文件树"><Directory path="" sessionId={session.id} icon={Icon}
          activePath={selection?.entry.path} onSelect={setSelection} expanded={expanded} onToggle={toggle} /></nav>
        {selection && <FilePreview key={selection.entry.path} sessionId={session.id} entry={selection.entry} icon={Icon} onInsert={onInsert}
          onClose={() => {
            setSelection(undefined);
            (selection.button.isConnected ? selection.button : root.current)?.focus({ preventScroll: true });
          }} />}
      </>}
    </div>
  </div>;
}

export function FileExplorer({ session, hidden = false, icon: Icon, onClose, onInsert, expanded, onExpandedChange }: {
  session?: { id: string; cwd: string; label: string }; hidden?: boolean; icon: Icon; onClose: () => void; onInsert: (reference: string) => void;
  expanded?: readonly string[]; onExpandedChange: (paths: string[]) => void;
}) {
  return <aside className="shell-sidepanel shell-files-panel" aria-label="文件" hidden={hidden}>
    <header><h2>文件</h2><button type="button" className="shell-button shell-icon-button" aria-label="关闭文件栏"
      title="关闭文件栏" onClick={onClose}><Icon name="close" /></button></header>
    {session ? <SessionFiles session={session} icon={Icon} onInsert={onInsert} expanded={expanded} onExpandedChange={onExpandedChange} />
      : <div className="shell-panel-empty"><Icon name="folder" /><p>当前窗格没有打开会话。</p></div>}
  </aside>;
}
