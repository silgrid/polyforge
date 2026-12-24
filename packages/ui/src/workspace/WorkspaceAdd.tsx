// 添加工作空间: the host's real folders, each to register as a workspace. The sidebar's 「+」 opens them as a dialog, a tree
// whose rows also rename, create a child or delete an empty folder; 设置 shows them as a page. Leaving either lets a
// register it started finish with a toast.
import { Fragment, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { CellRef, InitResult, Workspace, WorkspaceBrowse, WorkspaceDirectoryVerdict, Transport } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText, validBrowseWorkspacePath } from '@polyforge/contract';
import { aihubName, call } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, GroupField, ReadState, ScrollList, SettingBlock, SettingsCard, toast, useClosed } from '@polyforge/ui/kit/components';
import { AddRow } from '../kit/settings/unfold.tsx';
import {
  WORKSPACE_ADD_COPY, breadcrumbs, canCreateInside, canFixFolder, canModifyFolder, editSubmitLabel, editTitle, fixLabel,
  folderBaseName, folderDeleteFailed, folderDeleteStarted, folderDeleteSucceeded, folderEditFailed, folderEditStarted,
  folderEditSucceeded, folderNameProblem, initialBrowseRequest, openedFolderCreate, openedFolderDelete, openedFolderRename,
  verdictNote, verdictTag, type FolderDeleteState, type FolderEditState,
} from './workspace-add-copy.ts';
import './workspace-add.css';

type Connected = { transport: Transport; connectionKey: string };
const policyText: Record<Extract<InitResult, { ok: true }>['memoryPolicy'], string> = {
  unchanged: '已初始化。',
  unmapped: '已初始化。',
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

type DirectoryRow =
  | { kind: 'current'; key: 'current'; name: string; path: string; verdict: WorkspaceDirectoryVerdict; tag?: string }
  | { kind: 'parent'; key: 'parent'; name: string; parent: string | null }
  | { kind: 'entry'; key: string; name: string; path: string; verdict: WorkspaceDirectoryVerdict; tag?: string; enterable: boolean; link?: true };

type FoldersInput = Connected & {
  initialPath?: string; onAdded: (workspace: Workspace, closed: boolean) => void; onUnknown: () => void;
};

/** The folder shown, its rows and what can be done to them. */
function useFolders({ transport, connectionKey, initialPath, onAdded, onUnknown }: FoldersInput) {
  const [initial] = useState(() => initialBrowseRequest(initialPath));
  const [browse, setBrowse] = useState<WorkspaceBrowse>(); const [pathInput, setPathInput] = useState(initial.path ?? '');
  const [hidden, setHidden] = useState(initial.hidden); const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false); const [fixing, setFixing] = useState<string>(); const [error, setError] = useState('');
  const [edit, setEdit] = useState<FolderEditState>(); const [remove, setRemove] = useState<FolderDeleteState>();
  const [added, setAdded] = useState<Workspace>(); const [activeKey, setActiveKey] = useState('current'); const [menu, setMenu] = useState<string>();
  const closed = useClosed(); const alive = useRef(true); const request = useRef(0); const pathEdit = useRef(0);
  const listRef = useRef<HTMLUListElement>(null); const itemRefs = useRef<(HTMLLIElement | null)[]>([]);

  async function browseDirectory(target: string | undefined, nextHidden: boolean, fallback?: { hidden: boolean }): Promise<boolean> {
    const ticket = ++request.current, edits = pathEdit.current;
    setBrowsing(true); setError(''); setMenu(undefined);
    try {
      const result = await call(transport, 'browseWorkspace', { key: connectionKey, ...(target !== undefined && { path: target }), hidden: nextHidden });
      if (!alive.current || ticket !== request.current) return false;
      setBrowse(result); setHidden(result.hidden); if (pathEdit.current === edits) setPathInput(result.path);
      setActiveKey('current');
      return true;
    } catch (failure) {
      if (!alive.current || ticket !== request.current) return false;
      if (fallback) return await browseDirectory(undefined, fallback.hidden);
      setError(errorText(failure)); return false;
    } finally { if (alive.current && ticket === request.current) setBrowsing(false); }
  }
  useEffect(() => {
    alive.current = true;
    void browseDirectory(initial.path, initial.hidden, initial.path !== undefined ? { hidden: false } : undefined);
    return () => { alive.current = false; request.current++; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- it opens once on its initial directory

  const rows: DirectoryRow[] = browse ? [
    { kind: 'current', key: 'current', name: WORKSPACE_ADD_COPY.current, path: browse.path, verdict: browse, tag: verdictTag(browse) },
    { kind: 'parent', key: 'parent', name: WORKSPACE_ADD_COPY.parent, parent: browse.parent },
    ...browse.entries.map((entry): DirectoryRow => ({
      kind: 'entry', key: `entry:${entry.name}`, name: entry.name, path: entry.path, verdict: entry, tag: verdictTag(entry), enterable: entry.enterable, ...(entry.link && { link: true }),
    })),
  ] : [];
  useEffect(() => {
    const at = rows.findIndex(row => row.key === activeKey);
    if (at >= 0) itemRefs.current[at]?.scrollIntoView({ block: 'nearest' });
  }, [activeKey, browse]); // eslint-disable-line react-hooks/exhaustive-deps -- rows follow browse

  const actionsDisabled = !browse || busy || browsing || edit !== undefined || remove !== undefined;
  function moveRow(delta: number) {
    if (!rows.length) return;
    const at = rows.findIndex(row => row.key === activeKey);
    const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + delta));
    setActiveKey(rows[next].key); itemRefs.current[next]?.scrollIntoView({ block: 'nearest' });
  }
  function openRow(row: DirectoryRow) {
    if (busy || browsing) return;
    const at = browse?.path;
    if (row.kind === 'parent') { if (browse?.parent) void browseDirectory(browse.parent, hidden); }
    else if (row.kind === 'current') { if (at !== undefined) void browseDirectory(at, hidden); }
    else if (row.enterable) void browseDirectory(row.path, hidden);
  }
  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); moveRow(event.key === 'ArrowDown' ? 1 : -1); }
    else if (event.key === 'Enter') {
      const row = rows.find(item => item.key === activeKey);
      if (!row) return;
      event.preventDefault(); openRow(row);
    }
  }
  async function goPath() {
    if (busy) return;
    if (!validBrowseWorkspacePath(pathInput)) { setError(WORKSPACE_ADD_COPY.errors.pathInvalid); return; }
    await browseDirectory(pathInput, hidden);
  }
  async function changeHidden(next: boolean) {
    if (!browse || busy) return;
    const previous = hidden; setHidden(next);
    if (!await browseDirectory(browse.path, next) && alive.current) setHidden(previous);
  }
  function closeActions() {
    if (edit?.busy || remove?.busy) return;
    setEdit(undefined); setRemove(undefined); setError('');
  }
  function startRename(row: DirectoryRow) {
    if (row.kind === 'parent' || actionsDisabled || !canModifyFolder(row.verdict) || (row.kind === 'entry' && row.link)) return;
    setMenu(undefined); setRemove(undefined); setError(''); setEdit(openedFolderRename(row.path, folderBaseName(row.path)));
  }
  function startCreate(row: DirectoryRow) {
    if (row.kind === 'parent' || actionsDisabled || !canCreateInside(row.verdict)) return;
    setMenu(undefined); setRemove(undefined); setError(''); setEdit(openedFolderCreate(row.path));
  }
  function startRemove(row: DirectoryRow) {
    if (row.kind === 'parent' || actionsDisabled || !canModifyFolder(row.verdict) || (row.kind === 'entry' && row.link)) return;
    setMenu(undefined); setEdit(undefined); setError(''); setRemove(openedFolderDelete(row.path));
  }
  async function submitEdit() {
    if (!edit || edit.busy || busy) return;
    const problem = folderNameProblem(edit.name, hidden);
    if (problem) { setError(problem); return; }
    const name = edit.name.trim();
    setEdit(folderEditStarted(edit)); setError('');
    try {
      if (edit.mode === 'create') {
        await call(transport, 'createWorkspaceFolder', { key: connectionKey, parent: edit.path, name, ...(hidden && { hidden: true }) });
        if (!alive.current) return;
        setEdit(folderEditSucceeded()); await browseDirectory(edit.path, hidden);
      } else {
        const current = browse;
        const renamed = await call(transport, 'renameWorkspaceFolder', { key: connectionKey, path: edit.path, name, ...(hidden && { hidden: true }) });
        if (!alive.current) return;
        setEdit(folderEditSucceeded());
        if (current) await browseDirectory(current.path === edit.path ? renamed.path : current.path, current.hidden);
      }
    } catch (failure) {
      if (!alive.current) return;
      setEdit(current => current ? folderEditFailed(current) : current);
      setError(errorText(failure));
    }
  }
  async function confirmRemove() {
    if (!remove || remove.busy || busy) return;
    const current = browse, path = remove.path;
    setRemove(folderDeleteStarted(remove)); setError('');
    try {
      await call(transport, 'deleteWorkspaceFolder', { key: connectionKey, path });
      if (!alive.current) return;
      setRemove(folderDeleteSucceeded());
      if (!current) return;
      if (path === current.path) await browseDirectory(current.parent ?? '/', current.hidden);
      else await browseDirectory(current.path, current.hidden);
    } catch (failure) {
      if (!alive.current) return;
      setRemove(current => current ? folderDeleteFailed(current) : current);
      setError(errorText(failure));
    }
  }
  async function fix(row: DirectoryRow) {
    if (row.kind === 'parent' || actionsDisabled || !canFixFolder(row.verdict)) return;
    const path = row.path; setMenu(undefined); setBusy(true); setFixing(path); setError('');
    try {
      const workspace = await call(transport, 'registerWorkspace', { key: connectionKey, path });
      if (closed.current) toast(WORKSPACE_ADD_COPY.registeredToast(workspace.name)); else setAdded(workspace);
      onAdded(workspace, closed.current);
      if (!closed.current && browse) await browseDirectory(browse.path, hidden);
    } catch (failure) {
      if (closed.current) toast(errorText(failure), { tone: 'error' }); else setError(errorText(failure));
      if (failure instanceof CommandOutcomeUnknown) onUnknown();
    } finally { setBusy(false); setFixing(undefined); }
  }

  return { browse, pathInput, hidden, browsing, busy, fixing, error, edit, remove, added, activeKey, menu, rows, actionsDisabled, pathEdit, listRef, itemRefs,
    setPathInput, setError, setEdit, setMenu, browseDirectory, openRow, onListKeyDown, goPath, changeHidden, closeActions, startRename, startCreate,
    startRemove, submitEdit, confirmRemove, fix };
}

function Crumbs({ path, disabled, onPick }: { path: string; disabled: boolean; onPick: (path: string) => void }) {
  return <nav className="workspace-add-crumbs" aria-label={WORKSPACE_ADD_COPY.crumbsLabel}>
    {breadcrumbs(path).map((crumb, index, all) => <Fragment key={crumb.path}>
      {index > 0 && <span className="workspace-add-crumb-sep" aria-hidden="true">›</span>}
      <button type="button" className={`workspace-add-crumb${index === all.length - 1 ? ' is-current' : ''}`} aria-current={index === all.length - 1 ? 'location' : undefined}
        disabled={disabled} onClick={() => onPick(crumb.path)}>{crumb.name}</button>
    </Fragment>)}</nav>;
}

/** 设置's 添加工作空间: the folder shown and the ones in it, each added with one click. */
export function WorkspaceAddPage(input: FoldersInput) {
  const { browse, rows, browsing, busy, fixing, error, browseDirectory, openRow, fix } = useFolders(input);
  const action = (row: Exclude<DirectoryRow, { kind: 'parent' }>, label: string) => row.verdict.state === 'ok'
    ? <Button size="small" kind={row.kind === 'current' ? 'primary' : 'secondary'} disabled={busy || browsing} aria-busy={fixing === row.path || undefined}
      aria-label={row.kind === 'entry' ? `添加 ${row.name}` : undefined} onClick={() => void fix(row)}>{fixing === row.path ? '正在添加…' : label}</Button>
    : <span className="pf-set-value" title={verdictNote(row.verdict).replace(/^. /, '')}>{row.verdict.state === 'registered' ? '已添加' : row.tag ?? '里面已有工作空间'}</span>;
  return <SettingsCard>
    {error && <SettingBlock><ReadState error={error} onRetry={browse ? undefined : () => void browseDirectory(undefined, false)} /></SettingBlock>}
    {!browse ? !error && <SettingBlock><ReadState loading what="目录" /></SettingBlock> : <>
      <div className="pf-set-row pf-workspace-folder">
        <Crumbs path={browse.path} disabled={busy || browsing} onPick={path => void browseDirectory(path, false)} />
        {rows[0].kind === 'current' && action(rows[0], '用这个文件夹')}
      </div>
      <ScrollList tall><ul className="pf-set-list" aria-label={WORKSPACE_ADD_COPY.listLabel} aria-busy={browsing || undefined}>
        {rows.map(row => row.kind === 'entry' && <li key={row.key} className="pf-set-row">
          <button type="button" className="pf-set-fold" disabled={!row.enterable || busy || browsing} onClick={() => openRow(row)}>{row.name}</button>
          {action(row, '添加')}
        </li>)}
      </ul>{!browse.entries.length && <div className="pf-set-row pf-set-value">没有子文件夹</div>}</ScrollList>
      {browse.truncated && <SettingBlock><p className="pf-settings-muted">{WORKSPACE_ADD_COPY.truncated}</p></SettingBlock>}
      {canCreateInside(browse) && <AddRow key={browse.path} label="新建文件夹" disabled={busy || browsing} values={{ name: '' }} onSave={async ({ name }) => {
        await call(input.transport, 'createWorkspaceFolder', { key: input.connectionKey, parent: browse.path, name });
        await browseDirectory(browse.path, false);
      }}>
        <GroupField name="name" label="文件夹名" layout="bare" maxLength={255} placeholder="文件夹名" validate={name => folderNameProblem(name, false)} />
      </AddRow>}
    </>}
  </SettingsCard>;
}

export function WorkspaceAdd({ onClose, ...input }: FoldersInput & { onClose: () => void }) {
  const { browse, pathInput, hidden, browsing, busy, fixing, error, edit, remove, added, activeKey, menu, rows, actionsDisabled, pathEdit, listRef, itemRefs,
    setPathInput, setError, setEdit, setMenu, browseDirectory, openRow, onListKeyDown, goPath, changeHidden, closeActions, startRename, startCreate,
    startRemove, submitEdit, confirmRemove, fix } = useFolders(input);
  return <Dialog title={WORKSPACE_ADD_COPY.title} onClose={onClose} className="workspace-add" size="large" closeLabel={WORKSPACE_ADD_COPY.close}
    footer={<>
      {error && <p className="workspace-add-error desktop-form-error" role="alert">{error}</p>}
      {!added && <span className="workspace-add-hint">{WORKSPACE_ADD_COPY.footerHint}</span>}
      <div className="workspace-add-actions">{added ? <Button kind="primary" onClick={onClose}>{WORKSPACE_ADD_COPY.done}</Button>
        : <Button onClick={onClose}>{WORKSPACE_ADD_COPY.cancel}</Button>}</div>
    </>}>
    <div className="workspace-add-picker" aria-busy={browsing || undefined}>
      <form className="workspace-add-pathbar" onSubmit={event => { event.preventDefault(); void goPath(); }}>
        <input aria-label={WORKSPACE_ADD_COPY.pathLabel} value={pathInput} maxLength={4096} spellCheck={false} autoComplete="off"
          autoCapitalize="off" disabled={busy} onChange={event => { pathEdit.current++; setPathInput(event.target.value); setError(''); }} />
        <Button size="small" type="submit" disabled={busy}>{WORKSPACE_ADD_COPY.go}</Button>
      </form>
      {browse && <Crumbs path={browse.path} disabled={busy || browsing} onPick={path => void browseDirectory(path, hidden)} />}
      {edit && <form className="workspace-add-create" onSubmit={event => { event.preventDefault(); void submitEdit(); }}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeActions(); } }}>
        <input aria-label={editTitle(edit.mode)} placeholder={editTitle(edit.mode)} value={edit.name} maxLength={255}
          spellCheck={false} autoComplete="off" autoCapitalize="off" disabled={edit.busy || busy} autoFocus
          onChange={event => { setEdit(current => current ? { ...current, name: event.target.value } : current); setError(''); }} />
        <Button size="small" kind="primary" type="submit" disabled={edit.busy || busy}>{editSubmitLabel(edit.mode)}</Button>
        <Button size="small" disabled={edit.busy} onClick={closeActions}>{WORKSPACE_ADD_COPY.cancelCreate}</Button>
      </form>}
      {remove && <div className="workspace-add-confirm" role="alertdialog" aria-label={WORKSPACE_ADD_COPY.deleteTitle}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeActions(); } }}>
        <p className="workspace-add-confirm-text">{WORKSPACE_ADD_COPY.deleteConfirm(remove.path)}</p>
        <div className="workspace-add-confirm-actions">
          <Button size="small" kind="danger" disabled={remove.busy || busy} onClick={() => void confirmRemove()}>
            {remove.busy ? WORKSPACE_ADD_COPY.deleting : WORKSPACE_ADD_COPY.remove}</Button>
          <Button size="small" disabled={remove.busy} autoFocus onClick={closeActions}>{WORKSPACE_ADD_COPY.cancelCreate}</Button>
        </div>
      </div>}
      {browse ? <ul ref={listRef} className="workspace-add-dirs" role="listbox" aria-label={WORKSPACE_ADD_COPY.listLabel}
        tabIndex={0} onKeyDown={onListKeyDown} aria-busy={browsing || undefined}>
        {rows.map((row, index) => {
          const active = row.key === activeKey;
          if (row.kind === 'parent') return <li key={row.key} ref={element => { itemRefs.current[index] = element; }} role="option"
            aria-selected={active} className={`workspace-add-dir workspace-add-parent${active ? ' is-active' : ''}`} data-kind="parent"
            data-disabled={row.parent === null ? true : undefined} title={WORKSPACE_ADD_COPY.upHint}
            onClick={() => openRow(row)}>
            <span className="workspace-add-dir-icon" aria-hidden="true">↩</span><span className="workspace-add-dir-name">{row.name}</span>
          </li>;
          const canModify = canModifyFolder(row.verdict), canCreate = canCreateInside(row.verdict), canFix = canFixFolder(row.verdict);
          const fixed = row.verdict.state === 'registered', link = row.kind === 'entry' && row.link === true, open = menu === row.key;
          return <li key={row.key} ref={element => { itemRefs.current[index] = element; }} role="option" aria-selected={active}
            className={`workspace-add-dir${active ? ' is-active' : ''}${row.tag ? ' has-tag' : ''}${open ? ' is-menu-open' : ''}`} data-kind={row.kind}
            data-state={row.verdict.state} data-link={link ? true : undefined} data-enterable={row.kind === 'entry' && !row.enterable ? false : undefined}
            onClick={() => openRow(row)}>
            <span className="workspace-add-dir-icon" aria-hidden="true">📁</span><span className="workspace-add-dir-name">{row.name}</span>
            {row.tag && <span className="workspace-add-dir-tag">{row.tag}</span>}
            <span className="workspace-add-row-actions">
              <Button size="small" className="workspace-add-row-action workspace-add-row-more" aria-label={WORKSPACE_ADD_COPY.more} aria-expanded={open} onClick={event => { event.stopPropagation(); setMenu(open ? undefined : row.key); }}>⋯</Button>
              <span className="workspace-add-row-menu">
                {!link && <Button size="small" className="workspace-add-row-action" disabled={actionsDisabled || !canModify} title={!canModify ? verdictNote(row.verdict) : undefined} onClick={event => { event.stopPropagation(); startRename(row); }}>{WORKSPACE_ADD_COPY.rename}</Button>}
                <Button size="small" className="workspace-add-row-action" disabled={actionsDisabled || !canCreate} title={!canCreate ? verdictNote(row.verdict) : undefined} onClick={event => { event.stopPropagation(); startCreate(row); }}>{WORKSPACE_ADD_COPY.create}</Button>
                {!link && <Button size="small" className="workspace-add-row-action" disabled={actionsDisabled || !canModify} title={!canModify ? verdictNote(row.verdict) : undefined} onClick={event => { event.stopPropagation(); startRemove(row); }}>{WORKSPACE_ADD_COPY.remove}</Button>}
                <Button size="small" className="workspace-add-row-action" kind={canFix ? 'primary' : undefined} disabled={actionsDisabled || !canFix} title={!canFix && !fixed ? verdictNote(row.verdict) : undefined} aria-busy={busy && fixing === row.path || undefined} onClick={event => { event.stopPropagation(); void fix(row); }}>{busy && fixing === row.path ? <><span className="workspace-add-spinner" aria-hidden="true" />{WORKSPACE_ADD_COPY.registering}</> : fixLabel(row.verdict)}</Button>
              </span>
            </span>
          </li>;
        })}
      </ul> : (browsing || !error) && <p className="workspace-add-loading" role="status">{WORKSPACE_ADD_COPY.loading}</p>}
      {browse && !browse.entries.length && <p className="workspace-add-empty">{WORKSPACE_ADD_COPY.emptyDirs}</p>}
      {browse?.truncated && <p className="workspace-add-truncated">{WORKSPACE_ADD_COPY.truncated}</p>}
      <div className="workspace-add-tools">
        <label className="workspace-add-check"><input type="checkbox" checked={hidden} disabled={busy || browsing || edit !== undefined || remove !== undefined}
          onChange={event => void changeHidden(event.target.checked)} />{WORKSPACE_ADD_COPY.hidden}</label>
      </div>
      {added && <div className="workspace-add-added"><p role="status">{WORKSPACE_ADD_COPY.added(added.name)}</p>
        <p className="workspace-add-location">{WORKSPACE_ADD_COPY.location}<code>{added.path}</code></p></div>}
    </div>
  </Dialog>;
}
