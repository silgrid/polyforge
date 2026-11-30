// Workspace dialogs of the sidebar: add (browse /workspace, pick or create a folder, run pf init),
// rename, remove, and initialize again. The workstation registers the directory and runs pf;
// a failed pf init keeps the registration and shows pf's own text with a retry.
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Transport, WorkspaceAdded, WorkspaceDirectories, WorkspaceDirectory, WorkspaceRemoval } from '../shared/contract.ts';
import type { InitResult, Workspace, WorkspaceIndex } from '../shared/workspaces.ts';
import { call } from './transport.ts';
import './workspace-add.css';

type Connected = { transport: Transport; connectionKey: string };

const glyphs = {
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  open: 'm6 4 4 4-4 4',
  up: 'M8 13V3.5M4 7l4-4 4 4',
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="workspace-add-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

const stateLabels: Record<WorkspaceDirectory['state'], string> = {
  free: '', workspace: '已是工作空间', inside: '位于工作空间内', readonly: '只读',
};

const cellLabel = (profile: string | null) => profile ? `Cell ${profile}` : 'pf init';
const folderNameLimit = 64;
const policyText: Record<Extract<InitResult, { ok: true }>['memoryPolicy'], string> = {
  inserted: '已初始化，并写入默认记忆策略。',
  unchanged: '已初始化，记忆策略未变。',
  unmapped: '已初始化。尚未配置项目：配置项目后会补写记忆策略。',
};

/** The parent of path inside the root; the root itself lists from the root. */
function parentOf(path: string, root: string) {
  if (path === root || !path.startsWith(`${root}/`)) return root;
  return path.slice(0, path.lastIndexOf('/')) || root;
}

function RetryButton({ retry }: { retry: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  return <button type="button" disabled={pending} onClick={() => {
    setPending(true);
    void retry().finally(() => setPending(false));
  }}>{pending ? '正在重试…' : '重试初始化'}</button>;
}

/** One line per pf init (per Cell); a failure shows pf's text and, with onRetry, a retry. */
export function InitResults({ results, onRetry }: { results: readonly InitResult[]; onRetry?: (index: number) => Promise<void> }) {
  return <ul className="workspace-init-results" aria-label="初始化结果">
    {results.map((result, index) => <li key={`${result.profile}-${index}`} data-ok={result.ok}>
      <strong>{cellLabel(result.profile)}</strong>
      {result.ok ? <span>{policyText[result.memoryPolicy]}</span> : <>
        <span>初始化失败，pf 返回：</span>
        <pre className="workspace-init-error">{result.error}</pre>
        {onRetry && <RetryButton retry={() => onRetry(index)} />}
      </>}
    </li>)}
  </ul>;
}

/** Runs pf init again for one result's Cell; a refused request reads as a failed init. */
async function initAgain({ transport, connectionKey }: Connected, path: string, profile: string | null): Promise<InitResult> {
  try { return await call(transport, 'initWorkspace', { key: connectionKey, path, profile }); }
  catch (error) { return { ok: false, profile, error: errorText(error) }; }
}

export function WorkspaceAdd({ transport, connectionKey, root, initialPath, onAdded, onClose }: Connected & {
  root: string;
  /** A directory to add, e.g. one the sidebar lists under 未初始化目录. */
  initialPath?: string;
  onAdded: (workspace: Workspace) => void;
  onClose: () => void;
}) {
  // undefined lists the workstation root, wherever the service has it.
  const [dir, setDir] = useState(initialPath ? parentOf(initialPath, root) : undefined);
  const [listing, setListing] = useState<{ dir?: string; value?: WorkspaceDirectories; error?: string }>();
  const [mode, setMode] = useState<'existing' | 'create'>('existing');
  const [chosen, setChosen] = useState(initialPath);
  const [folder, setFolder] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<WorkspaceAdded>();
  const connected = { transport, connectionKey };

  useEffect(() => {
    let current = true;
    setListing(undefined);
    call(transport, 'workspaceDirectories', { key: connectionKey, ...(dir ? { path: dir } : {}) }).then(
      value => { if (current) setListing({ dir, value }); },
      failure => { if (current) setListing({ dir, error: errorText(failure) }); },
    );
    return () => { current = false; };
  }, [transport, connectionKey, dir]);

  const here = listing?.value;
  const name = folder.trim();
  // The workstation takes a folder name of 1–64 characters (workspaces.ts validName).
  const folderError = !name ? '' : name === '.' || name === '..' || /[/\\]/.test(name) || /\p{Cc}/u.test(name)
    ? '文件夹名称不能包含斜杠或控制字符，也不能是 . 或 ..。' : name.length > folderNameLimit ? `文件夹名称最多 ${folderNameLimit} 个字符。` : '';
  const createPath = here && name && !folderError ? `${here.path === '/' ? '' : here.path}/${name}` : undefined;
  const path = mode === 'create' ? createPath : chosen;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!path || pending) return;
    setPending(true);
    setError('');
    try {
      const result = await call(transport, 'addWorkspace', { key: connectionKey, path, create: mode === 'create' });
      setAdded(result);
      onAdded(result.workspace);
    } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }

  if (added) {
    const failed = added.init.some(result => !result.ok);
    return <div className="settings-form workspace-add">
      <p role="status">已添加工作空间 <strong>{added.workspace.name}</strong>（<code>{added.workspace.path}</code>）。
        {failed && ' 初始化未全部成功：登记已保留，可重试初始化。'}</p>
      <InitResults results={added.init} onRetry={async index => {
        const result = await initAgain(connected, added.workspace.path, added.init[index].profile);
        setAdded(current => current && { ...current, init: current.init.map((item, at) => at === index ? result : item) });
      }} />
      <footer><button type="button" className="primary" onClick={onClose}>完成</button></footer>
    </div>;
  }

  return <form className="settings-form workspace-add" aria-label="添加工作空间" onSubmit={event => void submit(event)}>
    <p className="muted">在工作站根目录 <code>{root}</code> 下选择已有目录，或新建文件夹。添加后工作站会在其中运行 pf init。</p>
    <div className="workspace-add-modes" role="group" aria-label="添加方式">
      <button type="button" aria-pressed={mode === 'existing'} onClick={() => { setMode('existing'); setError(''); }}>选择已有目录</button>
      <button type="button" aria-pressed={mode === 'create'} onClick={() => { setMode('create'); setError(''); }}>新建文件夹</button>
    </div>
    <div className="workspace-add-browser">
      <div className="workspace-add-location">
        <button type="button" aria-label="上一级目录" title="上一级目录" disabled={!here?.parent}
          onClick={() => here?.parent && setDir(here.parent)}><Glyph name="up" /></button>
        <code title={here?.path}>{here?.path ?? listing?.dir ?? root}</code>
      </div>
      {!listing ? <p className="muted" role="status">正在读取目录…</p>
        : listing.error ? <p className="notice" role="alert">无法读取目录：{listing.error}</p>
          : <ul className="workspace-add-entries" aria-label="目录列表">
            {here?.entries.map(entry => {
              const selectable = mode === 'existing' && entry.state === 'free';
              return <li key={entry.path}>
                <button type="button" className="workspace-add-entry" aria-pressed={mode === 'existing' && chosen === entry.path}
                  disabled={!selectable} onClick={() => { setChosen(entry.path); setError(''); }}>
                  <Glyph name="folder" /><span>{entry.name}</span>{stateLabels[entry.state] && <small>{stateLabels[entry.state]}</small>}
                </button>
                {(entry.state === 'free' || entry.state === 'readonly') && <button type="button" className="workspace-add-open"
                  aria-label={`打开 ${entry.name}`} title="打开目录" onClick={() => setDir(entry.path)}><Glyph name="open" /></button>}
              </li>;
            })}
            {here && !here.entries.length && <li className="muted">此目录下没有子目录。</li>}
            {here?.truncated && <li className="muted">目录较多，仅列出一部分。</li>}
          </ul>}
    </div>
    {mode === 'create' && <label>新文件夹名称<input value={folder} maxLength={folderNameLimit} spellCheck={false} autoFocus
      placeholder="例如 my-project" onChange={event => { setFolder(event.target.value); setError(''); }} /></label>}
    {folderError && <p className="notice" role="alert">{folderError}</p>}
    <p className="workspace-add-target">{path ? <>将添加：<code>{path}</code></> : mode === 'create' ? '填写新文件夹名称。' : '选择一个目录。'}</p>
    {error && <p className="notice" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={pending} onClick={onClose}>取消</button>
      <button className="primary" disabled={!path || pending}>{pending ? '正在添加…' : mode === 'create' ? '新建并添加' : '添加'}</button>
    </footer>
  </form>;
}

export function WorkspaceRename({ transport, connectionKey, workspace, onRenamed, onClose }: Connected & {
  workspace: { path: string; name: string };
  onRenamed: (index: WorkspaceIndex) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(workspace.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  return <form className="settings-form" aria-label="重命名工作空间" onSubmit={event => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    call(transport, 'renameWorkspace', { key: connectionKey, path: workspace.path, name: name.trim() })
      .then(onRenamed, failure => setError(errorText(failure))).finally(() => setPending(false));
  }}>
    <label>名称<input value={name} required maxLength={64} autoFocus onChange={event => setName(event.target.value)} /></label>
    <p className="muted">只改侧栏显示的名称；目录 <code>{workspace.path}</code> 不变。</p>
    {error && <p className="notice" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={pending} onClick={onClose}>取消</button>
      <button className="primary" disabled={pending || !name.trim() || name.trim() === workspace.name}>{pending ? '正在保存…' : '保存'}</button>
    </footer>
  </form>;
}

export function WorkspaceRemove({ transport, connectionKey, workspace, onRemoved, onConfigure, onClose }: Connected & {
  workspace: { path: string; name: string };
  onRemoved: () => void;
  onConfigure: () => void;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [refused, setRefused] = useState<Exclude<WorkspaceRemoval, { kind: 'removed' }>>();
  return <div className="settings-form">
    <p>移除后，侧栏不再把 <strong>{workspace.name}</strong>（<code>{workspace.path}</code>）列为工作空间。目录和其中的文件都保留。</p>
    {refused && <div className="notice" role="alert">
      <p>{refused.kind === 'mapped'
        ? `仍有 Cell 映射这个目录：${refused.profiles.join('、')}。请先在设置中清空它在这些 Cell 中的项目，再移除。`
        : `无法读取这些 Cell 的 pf 配置，不能确认它们已不再映射这个目录：${refused.profiles.join('、')}。请修复 Cell 配置后再移除。`}</p>
      {refused.error && <p>{refused.error}</p>}
      {refused.kind === 'mapped' && <button type="button" className="primary" onClick={onConfigure}>配置项目</button>}
    </div>}
    {error && <p className="notice" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={pending} onClick={onClose}>取消</button>
      <button type="button" className="primary" disabled={pending} onClick={() => {
        setPending(true);
        setError('');
        setRefused(undefined);
        call(transport, 'removeWorkspace', { key: connectionKey, path: workspace.path }).then(result => {
          if (result.kind === 'removed') onRemoved();
          else setRefused(result);
        }, failure => setError(errorText(failure))).finally(() => setPending(false));
      }}>{pending ? '正在移除…' : '移除'}</button>
    </footer>
  </div>;
}

/** Runs pf init once per Cell that maps the workspace (no Cell: one init without --profile). */
export function WorkspaceInit({ transport, connectionKey, path, profiles, onInitialized, onClose }: Connected & {
  path: string;
  profiles: readonly string[];
  /** A pf init succeeded: the workspace's notes and memory policy may have changed. */
  onInitialized: () => void;
  onClose: () => void;
}) {
  const [results, setResults] = useState<InitResult[]>([]);
  const [done, setDone] = useState(false);
  const started = useRef(false);
  const connected = { transport, connectionKey };
  const targets = profiles.length ? profiles : [null];

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      let initialized = false;
      for (const profile of targets) {
        const result = await initAgain(connected, path, profile);
        initialized ||= result.ok;
        setResults(current => [...current, result]);
      }
      setDone(true);
      if (initialized) onInitialized();
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per dialog; it remounts for another workspace

  return <div className="settings-form">
    <p className="muted">在 <code>{path}</code> 运行 pf init：建立 scratch/、更新 AGENTS.md 中的托管段，并为已配置的项目补写记忆策略。</p>
    {!done && <p role="status">正在初始化（{results.length}/{targets.length}）…</p>}
    <InitResults results={results} onRetry={done ? async index => {
      const result = await initAgain(connected, path, results[index].profile);
      setResults(current => current.map((item, at) => at === index ? result : item));
      if (result.ok) onInitialized();
    } : undefined} />
    <footer><button type="button" className="primary" disabled={!done} onClick={onClose}>完成</button></footer>
  </div>;
}
