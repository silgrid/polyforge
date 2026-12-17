// 添加工作空间, the sidebar's 「+」 dialog (设置 › 工作空间 opens it too): lists the host's real directories, shows each
// verdict and registers the selected real path. Closing on ×, Esc or 取消 lets a register it started finish with a toast.
import { Fragment, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { CellRef, InitResult, Workspace, WorkspaceBrowse, WorkspaceBrowseEntry, WorkspaceFolder, Transport } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText, validBrowseWorkspacePath } from '@polyforge/contract';
import { aihubName, call } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, toast, useClosed } from '@polyforge/ui/kit/components';
import {
  WORKSPACE_ADD_COPY, breadcrumbs, canAdd, closedFolderCreate, createdFolderSelection, currentSelection, entrySelection, entryTag,
  folderCreateFailed, folderCreateStarted, folderCreateSucceeded, folderNameProblem, initialBrowseRequest, keepSelection,
  openedFolderCreate, selectionFromBrowse, verdictNote, verdictTone, type FolderCreateState, type WorkspaceSelection,
} from './workspace-add-copy.ts';
import './workspace-add.css';

type Connected = { transport: Transport; connectionKey: string };
const policyText: Record<Extract<InitResult, { ok: true }>['memoryPolicy'], string> = {
  inserted: '已初始化，并写入默认记忆策略。',
  unchanged: '已初始化，记忆策略未变。',
  unmapped: '已初始化；配置项目后会补写记忆策略。',
};

function RetryButton({ retry }: { retry: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  return <Button size="small" disabled={pending} onClick={() => {
    setPending(true);
    void retry().finally(() => setPending(false));
  }}>{pending ? '正在重试…' : '重试初始化'}</Button>;
}

/** A failure stays local to its AIHub so only that initialization needs a retry. */
export function InitResults({ results, cells, onRetry }: {
  results: readonly InitResult[]; cells: readonly CellRef[] | undefined; onRetry?: (index: number) => Promise<void>;
}) {
  return <ul className="workspace-init-results" aria-label="初始化结果">
    {results.map((result, index) => <li key={`${result.profile}-${index}`} data-ok={result.ok}>
      <strong>{result.profile ? aihubName(cells, result.profile) : '无 AIHub'}</strong>
      {result.ok ? <span>{policyText[result.memoryPolicy]}</span> : <>
        <ErrorDetail className="workspace-init-error" detail={result.error}>初始化失败。</ErrorDetail>
        {onRetry && <RetryButton retry={() => onRetry(index)} />}
      </>}
    </li>)}
  </ul>;
}

/** Where a project is mapped already, in the owner's words. */
export const takenText = (place: { path: string; name: string | null }) => `已绑定到工作空间 ${place.name ?? place.path}`;

type SelectionMode = { kind: 'default' } | { kind: 'name'; name: string } | { kind: 'keep'; previous?: WorkspaceSelection } | { kind: 'folder'; folder: WorkspaceFolder };
type BrowseFallback = { target: undefined; hidden: boolean; mode: SelectionMode };
const sameSelection = (selected: WorkspaceSelection | undefined, entry: WorkspaceBrowseEntry) =>
  selected !== undefined && selected.path === entry.path && (selected.name === undefined || selected.name === entry.name);

export function WorkspaceAdd({ transport, connectionKey, initialPath, onAdded, onUnknown, onClose }: Connected & {
  initialPath?: string; onAdded: (workspace: Workspace, closed: boolean) => void; onUnknown: () => void; onClose: () => void;
}) {
  const [initial] = useState(() => initialBrowseRequest(initialPath));
  const [browse, setBrowse] = useState<WorkspaceBrowse>(); const [selected, setSelected] = useState<WorkspaceSelection>();
  const [pathInput, setPathInput] = useState(initial.path ?? ''); const [hidden, setHidden] = useState(initial.hidden);
  const [browsing, setBrowsing] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [folder, setFolder] = useState<FolderCreateState>(closedFolderCreate); const [added, setAdded] = useState<Workspace>();
  const closed = useClosed(); const alive = useRef(true); const request = useRef(0); const pathEdit = useRef(0);
  const listRef = useRef<HTMLUListElement>(null); const itemRefs = useRef<(HTMLLIElement | null)[]>([]);
  const selectionFor = (result: WorkspaceBrowse, mode: SelectionMode): WorkspaceSelection =>
    mode.kind === 'name' ? selectionFromBrowse(result, { name: mode.name }) : mode.kind === 'keep' ? keepSelection(result, mode.previous)
      : mode.kind === 'folder' ? createdFolderSelection(result, mode.folder) : currentSelection(result);

  async function browseDirectory(target: string | undefined, nextHidden: boolean, mode: SelectionMode, fallback?: BrowseFallback): Promise<boolean> {
    const ticket = ++request.current, edits = pathEdit.current;
    setBrowsing(true); setError('');
    try {
      const result = await call(transport, 'browseWorkspace', { key: connectionKey, ...(target !== undefined && { path: target }), hidden: nextHidden });
      if (!alive.current || ticket !== request.current) return false;
      setBrowse(result); setHidden(result.hidden); if (pathEdit.current === edits) setPathInput(result.path);
      setSelected(selectionFor(result, mode));
      return true;
    } catch (failure) {
      if (!alive.current || ticket !== request.current) return false;
      if (fallback) return await browseDirectory(fallback.target, fallback.hidden, fallback.mode);
      setError(errorText(failure)); return false;
    } finally { if (alive.current && ticket === request.current) setBrowsing(false); }
  }
  useEffect(() => {
    alive.current = true;
    const mode: SelectionMode = initial.selectName ? { kind: 'name', name: initial.selectName } : { kind: 'default' };
    const fallback: BrowseFallback | undefined = initial.path !== undefined
      ? { target: undefined, hidden: false, mode: { kind: 'default' } } : undefined;
    void browseDirectory(initial.path, initial.hidden, mode, fallback);
    return () => { alive.current = false; request.current++; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the dialog opens once on its initial directory

  function chooseEntry(entry: WorkspaceBrowseEntry, focusList = false) {
    if (busy) return;
    setSelected(entrySelection(entry)); setError('');
    if (focusList) listRef.current?.focus({ preventScroll: true });
  }
  const enterEntry = (entry: WorkspaceBrowseEntry) => {
    if (!busy && !browsing && entry.enterable) void browseDirectory(entry.path, hidden, { kind: 'default' });
  };
  function moveListSelection(delta: number) {
    const entries = browse?.entries ?? [];
    if (!entries.length) return;
    const at = selected ? entries.findIndex(entry => sameSelection(selected, entry)) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : entries.length - 1) : Math.max(0, Math.min(entries.length - 1, at + delta));
    chooseEntry(entries[next]); itemRefs.current[next]?.scrollIntoView({ block: 'nearest' });
  }
  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); moveListSelection(event.key === 'ArrowDown' ? 1 : -1); }
    else if (event.key === 'Enter' && selected) {
      const entry = browse?.entries.find(item => sameSelection(selected, item));
      if (!entry) return;
      event.preventDefault(); enterEntry(entry);
    }
  }
  async function goPath() {
    if (busy) return;
    if (!validBrowseWorkspacePath(pathInput)) { setError(WORKSPACE_ADD_COPY.errors.pathInvalid); return; }
    await browseDirectory(pathInput, hidden, { kind: 'default' });
  }
  async function changeHidden(next: boolean) {
    if (!browse || busy) return;
    const previous = hidden; setHidden(next);
    if (!await browseDirectory(browse.path, next, { kind: 'keep', previous: selected }) && alive.current) setHidden(previous);
  }
  function cancelFolderCreate() {
    if (folder.busy) return;
    setFolder(closedFolderCreate); setError('');
  }
  async function createFolder() {
    if (!browse || folder.busy || busy) return;
    const problem = folderNameProblem(folder.name, hidden);
    if (problem) { setError(problem); return; }
    const name = folder.name.trim(), parent = browse.path;
    setFolder(folderCreateStarted); setError('');
    try {
      const created = await call(transport, 'createWorkspaceFolder', { key: connectionKey, parent, name, ...(hidden && { hidden: true }) });
      if (!alive.current) return;
      setFolder(folderCreateSucceeded()); setSelected(createdFolderSelection(undefined, created));
      await browseDirectory(parent, hidden, { kind: 'folder', folder: created });
    } catch (failure) {
      if (!alive.current) return;
      setFolder(folderCreateFailed); setError(errorText(failure));
    }
  }
  const ready = canAdd(selected?.verdict) && !busy;
  async function submit() {
    if (!ready || !selected) return;
    const path = selected.path; setBusy(true); setError('');
    try {
      const workspace = await call(transport, 'registerWorkspace', { key: connectionKey, path });
      if (closed.current) toast(WORKSPACE_ADD_COPY.registeredToast(workspace.name)); else setAdded(workspace);
      onAdded(workspace, closed.current);
    } catch (failure) {
      if (closed.current) toast(errorText(failure), { tone: 'error' }); else setError(errorText(failure));
      if (failure instanceof CommandOutcomeUnknown) onUnknown();
    } finally { setBusy(false); }
  }

  if (added) return <Dialog title={WORKSPACE_ADD_COPY.title} onClose={onClose} className="workspace-add workspace-add-done"
    closeLabel={WORKSPACE_ADD_COPY.close} footer={<Button kind="primary" onClick={onClose}>{WORKSPACE_ADD_COPY.done}</Button>}>
    <p role="status">{WORKSPACE_ADD_COPY.added(added.name)}</p>
    <p className="workspace-add-location">{WORKSPACE_ADD_COPY.location}<code>{added.path}</code></p></Dialog>;
  const noteTone = selected ? verdictTone(selected.verdict) : undefined;
  return <Dialog title={WORKSPACE_ADD_COPY.title} onClose={onClose} className="workspace-add" size="large" closeLabel={WORKSPACE_ADD_COPY.close}
    footer={<>
      {error && <p className="workspace-add-error desktop-form-error" role="alert">{error}</p>}
      <span className="workspace-add-hint">{WORKSPACE_ADD_COPY.footerHint}</span>
      <div className="workspace-add-actions"><Button onClick={onClose}>{WORKSPACE_ADD_COPY.cancel}</Button>
        <Button kind="primary" disabled={!ready} aria-busy={busy || undefined} onClick={() => void submit()}>
          {busy ? <><span className="workspace-add-spinner" aria-hidden="true" />{WORKSPACE_ADD_COPY.adding}</> : WORKSPACE_ADD_COPY.add}</Button></div>
    </>}>
    <div className="workspace-add-picker" aria-busy={browsing || undefined}>
      <form className="workspace-add-pathbar" onSubmit={event => { event.preventDefault(); void goPath(); }}>
        <Button className="workspace-add-up" size="small" aria-label={WORKSPACE_ADD_COPY.parent} title={WORKSPACE_ADD_COPY.parent}
          disabled={busy || browsing || !browse?.parent} onClick={() => { if (browse?.parent) void browseDirectory(browse.parent, hidden, { kind: 'default' }); }}>↑</Button>
        <input aria-label={WORKSPACE_ADD_COPY.pathLabel} value={pathInput} maxLength={4096} spellCheck={false} autoComplete="off"
          autoCapitalize="off" disabled={busy} onChange={event => { pathEdit.current++; setPathInput(event.target.value); setError(''); }} />
        <Button size="small" type="submit" disabled={busy}>{WORKSPACE_ADD_COPY.go}</Button>
      </form>
      {browse && <nav className="workspace-add-crumbs" aria-label={WORKSPACE_ADD_COPY.crumbsLabel}>
        {breadcrumbs(browse.path).map((crumb, index, all) => <Fragment key={crumb.path}>
          {index > 0 && <span className="workspace-add-crumb-sep" aria-hidden="true">›</span>}
          <button type="button" className={`workspace-add-crumb${index === all.length - 1 ? ' is-current' : ''}`} aria-current={index === all.length - 1 ? 'location' : undefined}
            disabled={busy || browsing} onClick={() => void browseDirectory(crumb.path, hidden, { kind: 'default' })}>{crumb.name}</button>
        </Fragment>)}</nav>}
      {folder.open && <form className="workspace-add-create" onSubmit={event => { event.preventDefault(); void createFolder(); }}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); cancelFolderCreate(); } }}>
        <input aria-label={WORKSPACE_ADD_COPY.folderLabel} placeholder={WORKSPACE_ADD_COPY.folderLabel} value={folder.name} maxLength={255}
          spellCheck={false} autoComplete="off" autoCapitalize="off" disabled={folder.busy || busy} autoFocus
          onChange={event => { setFolder(current => ({ ...current, name: event.target.value })); setError(''); }} />
        <Button size="small" kind="primary" type="submit" disabled={folder.busy || busy}>{WORKSPACE_ADD_COPY.create}</Button>
        <Button size="small" disabled={folder.busy} onClick={cancelFolderCreate}>{WORKSPACE_ADD_COPY.cancelCreate}</Button>
      </form>}
      {browse ? <ul ref={listRef} className="workspace-add-dirs" role="listbox" aria-label={WORKSPACE_ADD_COPY.listLabel}
        tabIndex={0} onKeyDown={onListKeyDown} aria-busy={browsing || undefined}>
        {browse.entries.map((entry, index) => {
          const tag = entryTag(entry), active = sameSelection(selected, entry);
          return <li key={entry.name} ref={element => { itemRefs.current[index] = element; }} role="option" aria-selected={active}
            className={`workspace-add-dir${active ? ' is-selected' : ''}${tag ? ' has-tag' : ''}`} data-state={entry.state}
            data-enterable={entry.enterable ? undefined : false} onClick={() => chooseEntry(entry, true)} onDoubleClick={() => enterEntry(entry)}>
            <span className="workspace-add-dir-icon" aria-hidden="true">📁</span><span className="workspace-add-dir-name">{entry.name}</span>
            {tag && <span className="workspace-add-dir-tag">{tag}</span>}
            {entry.enterable && <button type="button" tabIndex={-1} className="workspace-add-chev" aria-label={WORKSPACE_ADD_COPY.enter(entry.name)}
              onClick={event => { event.stopPropagation(); enterEntry(entry); }} onDoubleClick={event => event.stopPropagation()}>›</button>}</li>;
        })}
      </ul> : (browsing || !error) && <p className="workspace-add-loading" role="status">{WORKSPACE_ADD_COPY.loading}</p>}
      {browse && !browse.entries.length && <p className="workspace-add-empty">{WORKSPACE_ADD_COPY.emptyDirs}</p>}
      {browse?.truncated && <p className="workspace-add-truncated">{WORKSPACE_ADD_COPY.truncated}</p>}
      <div className="workspace-add-tools">
        <Button size="small" disabled={busy || browsing || folder.open} onClick={() => { setFolder(openedFolderCreate); setError(''); }}>{WORKSPACE_ADD_COPY.newFolder}</Button>
        <label className="workspace-add-check"><input type="checkbox" checked={hidden} disabled={busy || browsing}
          onChange={event => void changeHidden(event.target.checked)} />{WORKSPACE_ADD_COPY.hidden}</label>
      </div>
      <div className={`workspace-add-selected${noteTone ? ` is-${noteTone}` : ''}`} data-tone={noteTone} data-verdict={selected?.verdict.state}>
        {selected ? <><div className="workspace-add-sel-path"><code>{selected.path}</code></div>
          <div className="workspace-add-sel-note">{verdictNote(selected.verdict)}</div></>
          : <div className="workspace-add-sel-note">{WORKSPACE_ADD_COPY.selectPrompt}</div>}
      </div>
    </div>
  </Dialog>;
}
