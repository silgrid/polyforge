// Workspace dialogs of the sidebar: add, rename, remove, and initialize again. Add is Pi Web's directory picker over
// the workstation root: go to a typed path or browse, create, rename or delete plain folders, add a folder (pf init
// runs there), and rename or remove the workspaces already added. The workstation registers the directory and runs
// pf; a failed pf init keeps the registration and shows pf's own text with a retry.
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { CommandOutcomeUnknown, errorText } from '../shared/contract.ts';
import type { Transport, WorkspaceAdded, WorkspaceDirectories, WorkspaceDirectory, WorkspaceRemoval } from '../shared/contract.ts';
import type { InitResult, Workspace, WorkspaceIndex } from '../shared/workspaces.ts';
import { call } from './transport.ts';
import { Button, ConfirmDialog, Dialog, Field } from './ui/index.ts';
import './workspace-add.css';

type Connected = { transport: Transport; connectionKey: string };

const glyphs = {
  folder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8z',
  up: 'm4 9.8 4-4 4 4',
  newFolder: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8zM8 7.3v3.8M6.1 9.2h3.8',
  rename: 'm10.4 3 2.6 2.6-7.3 7.3H3.1v-2.6zM8.8 4.6l2.6 2.6',
  trash: 'M3 4.6h10M6.4 4.6V3h3.2v1.6M4.4 4.6l.6 8.4h6l.6-8.4',
  add: 'M2.6 2.6h10.8v10.8H2.6zM8 5.3v5.4M5.3 8h5.4',
  workspace: 'M1.8 4h4.4l1.3 1.5h6.7v6.9H1.8zM5 9h6',
  remove: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2ZM5.4 8h5.2',
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="workspace-add-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[name]} /></svg>;
}

const stateLabels: Record<WorkspaceDirectory['state'], string> = {
  free: '', workspace: '已是工作空间', inside: '位于工作空间内', contains: '包含工作空间', readonly: '只读',
};

const cellLabel = (profile: string | null) => profile ? `Cell ${profile}` : 'pf init';
const folderNameLimit = 64;
const policyText: Record<Extract<InitResult, { ok: true }>['memoryPolicy'], string> = {
  inserted: '已初始化，并写入默认记忆策略。',
  unchanged: '已初始化，记忆策略未变。',
  unmapped: '已初始化。尚未配置项目：配置项目后会补写记忆策略。',
};

/** Why the listed directory cannot be added; empty when it can (the workstation checks again). */
function addBlocker(here: WorkspaceDirectories): string {
  if (here.parent === null) return '工作站根目录本身不能作为工作空间：进入或新建一个子文件夹。';
  if (here.state === 'workspace') return '此目录已是工作空间。';
  if (here.state === 'inside') return '此目录位于工作空间（或 pf 已映射的目录）内，不能单独添加。';
  if (here.state === 'contains') return '此目录包含工作空间，不能作为工作空间。';
  if (here.state === 'readonly') return '此目录不可写，不能作为工作空间。';
  return '';
}

/** The absolute path a typed location names: relative to the listed directory, `.` and `..` resolved, no trailing slash. */
function resolvePath(input: string, base: string) {
  const parts: string[] = [];
  for (const part of (input.startsWith('/') ? input : `${base}/${input}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

const childPath = (parent: string, name: string) => `${parent === '/' ? '' : parent}/${name}`;

/** A folder name the workstation takes (workspaces.ts validFolder); empty when it does. */
function folderProblem(name: string) {
  if (!name) return '';
  if (name === '.' || name === '..' || /["/\\]/.test(name) || /\p{Cc}/u.test(name)) {
    return '文件夹名称不能包含斜杠、反斜杠、引号或控制字符，也不能是 . 或 ..。';
  }
  return name.length > folderNameLimit ? `文件夹名称最多 ${folderNameLimit} 个字符。` : '';
}

/** Escape ends the inline step, not the dialog. */
function escapeCancels(cancel: () => void) {
  return (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };
}

function RetryButton({ retry }: { retry: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  return <Button size="small" disabled={pending} onClick={() => {
    setPending(true);
    void retry().finally(() => setPending(false));
  }}>{pending ? '正在重试…' : '重试初始化'}</Button>;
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

/** Why the workstation kept a workspace: Cells still map it, or their config cannot be read. */
function RemovalRefusal({ refused, onConfigure }: { refused: Exclude<WorkspaceRemoval, { kind: 'removed' }>; onConfigure?: () => void }) {
  return <div className="desktop-form-error workspace-remove-refused" role="alert">
    <p>{refused.kind === 'mapped'
      ? `仍有 Cell 映射这个目录：${refused.profiles.join('、')}。请先在设置中清空它在这些 Cell 中的项目，再移除。`
      : `无法读取这些 Cell 的 pf 配置，不能确认它们已不再映射这个目录：${refused.profiles.join('、')}。请修复 Cell 配置后再移除。`}</p>
    {refused.error && <p>{refused.error}</p>}
    {refused.kind === 'mapped' && onConfigure && <Button size="small" onClick={onConfigure}>配置项目</Button>}
  </div>;
}

/** An inline step under a row: a name to type, or a question to confirm. Enter confirms, Escape cancels. */
function InlineStep({ label, value, onChange, problem = '', unchanged = false, message, action, danger, busy, error, children, onConfirm, onCancel }: {
  label: string;
  /** With a value the step asks for a name; `problem` says why it cannot be taken, `unchanged` that it is the old one. */
  value?: string;
  onChange?: (value: string) => void;
  problem?: string;
  unchanged?: boolean;
  message?: ReactNode;
  action: string;
  danger?: boolean;
  busy: boolean;
  error?: string;
  /** Shown under the step, e.g. why the workstation refused it. */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const named = value !== undefined;
  const ready = !busy && (!named || (Boolean(value.trim()) && !problem && !unchanged));
  return <div className="workspace-add-step" role="group" aria-label={label} onKeyDown={escapeCancels(onCancel)}>
    {message && <p>{message}</p>}
    <div className="workspace-add-step-controls">
      {named && <input aria-label={label} value={value} autoFocus spellCheck={false} autoComplete="off" maxLength={folderNameLimit}
        aria-invalid={problem ? true : undefined} onChange={event => onChange?.(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (ready) onConfirm(); } }} />}
      <Button size="small" kind={danger ? 'danger' : 'primary'} autoFocus={!named} disabled={!ready} onClick={onConfirm}>
        {busy ? '正在处理…' : action}</Button>
      <Button size="small" disabled={busy} onClick={onCancel}>取消</Button>
    </div>
    {(problem || error) && <p className="workspace-add-step-error" role="alert">{problem || error}</p>}
    {children}
  </div>;
}

/** A display name the workstation takes (workspaces.ts validName); empty when it does. */
const nameProblem = (name: string) => /\p{Cc}/u.test(name) ? '名称不能包含控制字符。' : name.length > 64 ? '名称最多 64 个字符。' : '';

type FolderStep =
  | { kind: 'create'; parent: string; name: string }
  | { kind: 'rename'; path: string; from: string; name: string }
  | { kind: 'delete'; path: string; name: string };
type SpaceStep = { kind: 'rename'; path: string; name: string } | { kind: 'remove'; path: string };

export function WorkspaceAdd({ transport, connectionKey, root, initialPath, onAdded, onChanged, onClose }: Connected & {
  root: string;
  /** A directory to add, e.g. one the sidebar lists under 未初始化目录: the picker opens in it. */
  initialPath?: string;
  onAdded: (workspace: Workspace) => void;
  /** A workspace was renamed or removed in the list below: the sidebar reads the workspaces again. */
  onChanged?: () => void;
  onClose: () => void;
}) {
  const [here, setHere] = useState<WorkspaceDirectories>();
  const [pathInput, setPathInput] = useState(initialPath ?? root);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [step, setStep] = useState<FolderStep>();
  const [stepError, setStepError] = useState('');
  const [spaces, setSpaces] = useState<{ list?: readonly Workspace[]; error?: string }>({});
  const [spaceStep, setSpaceStep] = useState<SpaceStep>();
  const [spaceError, setSpaceError] = useState('');
  const [refused, setRefused] = useState<Exclude<WorkspaceRemoval, { kind: 'removed' }>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<WorkspaceAdded>();
  const request = useRef(0);
  const connected = { transport, connectionKey };

  /** Lists a directory; a failure keeps the listed one and says why. */
  async function open(path: string | undefined, showHidden = hidden) {
    const id = ++request.current;
    setLoading(true);
    setNotice('');
    try {
      const value = await call(transport, 'workspaceDirectories', { key: connectionKey, ...(path ? { path } : {}), ...(showHidden ? { hidden: true } : {}) });
      if (id !== request.current) return;
      if (value.path !== here?.path) setStep(undefined);
      setHere(value);
      setPathInput(value.path);
      setLoadError('');
    } catch (failure) {
      if (id === request.current) setLoadError(`无法打开 ${path ?? root}：${errorText(failure)}`);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  async function loadSpaces() {
    try { setSpaces({ list: (await call(transport, 'workspaces', { key: connectionKey })).workspaces }); }
    catch (failure) { setSpaces(current => ({ list: current.list, error: errorText(failure) })); }
  }

  useEffect(() => {
    void open(initialPath);
    void loadSpaces();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per dialog; it remounts for another connection

  /** One write at a time; a refusal shows its reason, an unknown outcome reads the directory again. */
  async function write(run: () => Promise<void>, fail: (text: string) => void) {
    if (busy) return;
    setBusy(true);
    try { await run(); }
    catch (failure) {
      fail(errorText(failure));
      if (failure instanceof CommandOutcomeUnknown && here) void open(here.path);
    } finally { setBusy(false); }
  }

  function startStep(next: FolderStep) {
    setStep(next);
    setStepError('');
    setNotice('');
  }

  function confirmStep() {
    if (!step) return;
    const name = step.kind === 'delete' ? step.name : step.name.trim();
    void write(async () => {
      if (step.kind === 'create') {
        const path = childPath(step.parent, name);
        await call(transport, 'createWorkspaceFolder', { key: connectionKey, path });
        setStep(undefined);
        await open(path);
        setNotice(`已新建文件夹 ${name}。`);
      } else if (step.kind === 'rename') {
        await call(transport, 'renameWorkspaceFolder', { key: connectionKey, path: step.path, name });
        setStep(undefined);
        await open(here?.path);
        setNotice(`已将 ${step.from} 重命名为 ${name}。`);
      } else {
        await call(transport, 'deleteWorkspaceFolder', { key: connectionKey, path: step.path });
        setStep(undefined);
        await open(here?.path);
        setNotice(`已删除 ${name}。`);
      }
    }, setStepError);
  }

  function add(path: string) {
    setError('');
    void write(async () => {
      const result = await call(transport, 'addWorkspace', { key: connectionKey, path });
      setAdded(result);
      onAdded(result.workspace);
    }, setError);
  }

  function startSpaceStep(next: SpaceStep) {
    setSpaceStep(next);
    setSpaceError('');
    setRefused(undefined);
  }

  function confirmSpace() {
    if (!spaceStep) return;
    const target = spaceStep;
    setSpaceError('');
    setRefused(undefined);
    void write(async () => {
      if (target.kind === 'rename') {
        const index = await call(transport, 'renameWorkspace', { key: connectionKey, path: target.path, name: target.name.trim() });
        setSpaces({ list: index.workspaces });
      } else {
        // The workstation's removal rules: a Cell that still maps it (or its only workspace) keeps it registered.
        const result = await call(transport, 'removeWorkspace', { key: connectionKey, path: target.path });
        if (result.kind !== 'removed') {
          setRefused(result);
          return;
        }
        await loadSpaces();
        if (here) await open(here.path);
      }
      setSpaceStep(undefined);
      onChanged?.();
    }, setSpaceError);
  }

  const title = '添加工作空间';
  if (added) {
    const failed = added.init.some(result => !result.ok);
    return <Dialog title={title} onClose={onClose} className="workspace-add"
      footer={<Button kind="primary" onClick={onClose}>完成</Button>}>
      <p role="status">已添加工作空间 <strong>{added.workspace.name}</strong>（<code>{added.workspace.path}</code>）。
        {failed && ' 初始化未全部成功：登记已保留，可重试初始化。'}</p>
      <InitResults results={added.init} onRetry={async index => {
        const result = await initAgain(connected, added.workspace.path, added.init[index].profile);
        setAdded(current => current && { ...current, init: current.init.map((item, at) => at === index ? result : item) });
      }} />
    </Dialog>;
  }

  const typed = here !== undefined && pathInput.trim() !== here.path;
  const blocker = here ? addBlocker(here) : '';
  const canAdd = Boolean(here) && !blocker && !typed && !loading && !busy;
  const go = (event: FormEvent) => {
    event.preventDefault();
    const typedPath = pathInput.trim();
    if (typedPath) void open(resolvePath(typedPath, here?.path ?? root));
  };
  const stepFor = (key: string) => {
    if (!step) return null;
    const at = step.kind === 'create' ? step.parent : step.path;
    if (at !== key) return null;
    if (step.kind === 'delete') {
      return <InlineStep label="删除目录" action="删除" danger busy={busy} error={stepError}
        message={<>删除空目录 <code>{step.name}</code>？删除后不可恢复；目录里有任何内容时工作站会拒绝。</>}
        onConfirm={confirmStep} onCancel={() => setStep(undefined)} />;
    }
    return <InlineStep label={step.kind === 'create' ? '新文件夹名称' : '新的目录名称'} value={step.name}
      problem={folderProblem(step.name.trim())} unchanged={step.kind === 'rename' && step.name.trim() === step.from}
      onChange={name => { setStep({ ...step, name }); setStepError(''); }} action={step.kind === 'create' ? '新建' : '重命名'}
      busy={busy} error={stepError} onConfirm={confirmStep} onCancel={() => setStep(undefined)} />;
  };

  return <Dialog title={title} size="large" onClose={onClose} className="workspace-add" footer={<>
    <label className="workspace-add-hidden">
      <input type="checkbox" checked={hidden} disabled={loading} onChange={event => {
        setHidden(event.target.checked);
        void open(here?.path, event.target.checked);
      }} />显示隐藏目录
    </label>
    <Button disabled={busy} onClick={onClose}>取消</Button>
    <Button kind="primary" disabled={!canAdd} title={typed ? '请先转到输入的路径' : blocker || '把当前目录添加为工作空间'}
      onClick={() => here && add(here.path)}>{busy && !step && !spaceStep ? '正在添加…' : '添加此文件夹'}</Button>
  </>}>
    <form className="workspace-add-bar" onSubmit={go}>
      <Button kind="icon" aria-label="上级目录" title="转到上级目录" disabled={loading || !here?.parent}
        onClick={() => here?.parent && void open(here.parent)}><Glyph name="up" /></Button>
      <input aria-label="目录路径" value={pathInput} spellCheck={false} autoComplete="off" placeholder={root}
        onChange={event => { setPathInput(event.target.value); setLoadError(''); }} />
      <Button type="submit" disabled={loading || !pathInput.trim()}>转到</Button>
      <Button kind="icon" aria-label="在此新建文件夹" title="在当前目录新建文件夹" disabled={!here || busy}
        onClick={() => here && startStep({ kind: 'create', parent: here.path, name: '' })}><Glyph name="newFolder" /></Button>
    </form>
    {here && stepFor(here.path)}
    <ul className="workspace-add-list workspace-add-entries" aria-label="目录列表" aria-busy={loading || undefined}>
      {here?.parent && <li><div className="workspace-add-row">
        <button type="button" className="workspace-add-entry" disabled={loading} onClick={() => here.parent && void open(here.parent)}>
          <Glyph name="up" /><span>转到上级目录</span></button>
      </div></li>}
      {!here && !loadError && <li className="workspace-add-note" role="status">正在读取目录…</li>}
      {here?.entries.map(entry => <li key={entry.path} data-state={entry.state}>
        <div className="workspace-add-row">
          <button type="button" className="workspace-add-entry" title={entry.path} disabled={loading} onClick={() => void open(entry.path)}>
            <Glyph name="folder" /><span>{entry.name}</span>{stateLabels[entry.state] && <small>{stateLabels[entry.state]}</small>}
          </button>
          {entry.state === 'free' && <span className="workspace-add-actions">
            <Button kind="icon" size="small" aria-label={`在 ${entry.name} 中新建文件夹`} title="在其中新建子文件夹" disabled={busy}
              onClick={() => startStep({ kind: 'create', parent: entry.path, name: '' })}><Glyph name="newFolder" /></Button>
            <Button kind="icon" size="small" aria-label={`重命名 ${entry.name}`} title="重命名" disabled={busy}
              onClick={() => startStep({ kind: 'rename', path: entry.path, from: entry.name, name: entry.name })}><Glyph name="rename" /></Button>
            <Button kind="icon" size="small" className="workspace-add-danger" aria-label={`删除 ${entry.name}`} title="删除空目录" disabled={busy}
              onClick={() => startStep({ kind: 'delete', path: entry.path, name: entry.name })}><Glyph name="trash" /></Button>
            <Button kind="icon" size="small" aria-label={`将 ${entry.name} 添加为工作空间`} title="添加为工作空间" disabled={busy}
              onClick={() => add(entry.path)}><Glyph name="add" /></Button>
          </span>}
        </div>
        {stepFor(entry.path)}
      </li>)}
      {here && !here.entries.length && <li className="workspace-add-note">此目录下没有子目录。</li>}
      {here?.truncated && <li className="workspace-add-note">目录较多，仅列出一部分。</li>}
    </ul>
    {loadError && <p className="desktop-form-error" role="alert">{loadError}</p>}
    {notice && <p className="workspace-add-notice" role="status">{notice}</p>}
    <section className="workspace-add-spaces" aria-label="已添加的工作空间">
      <h3>已添加的工作空间</h3>
      <ul className="workspace-add-list">
        {spaces.list?.map(space => <li key={space.path}>
          <div className="workspace-add-row">
            <span className="workspace-add-space" title={space.path}><Glyph name="workspace" /><strong>{space.name}</strong>
              <code>{space.path}</code></span>
            <span className="workspace-add-actions">
              <Button kind="icon" size="small" aria-label={`重命名工作空间 ${space.name}`} title="重命名（只改显示名）" disabled={busy}
                onClick={() => startSpaceStep({ kind: 'rename', path: space.path, name: space.name })}>
                <Glyph name="rename" /></Button>
              <Button kind="icon" size="small" className="workspace-add-danger" aria-label={`移除工作空间 ${space.name}`}
                title="移除登记（目录保留）" disabled={busy}
                onClick={() => startSpaceStep({ kind: 'remove', path: space.path })}><Glyph name="remove" /></Button>
            </span>
          </div>
          {spaceStep?.path === space.path && (spaceStep.kind === 'rename'
            ? <InlineStep label="显示名称" value={spaceStep.name} problem={nameProblem(spaceStep.name.trim())}
              unchanged={spaceStep.name.trim() === space.name} action="保存" busy={busy} error={spaceError}
              message={<>只改显示名；目录 <code>{space.path}</code> 不变。</>}
              onChange={name => { setSpaceStep({ ...spaceStep, name }); setSpaceError(''); }}
              onConfirm={confirmSpace} onCancel={() => setSpaceStep(undefined)} />
            : <InlineStep label="移除工作空间" action="移除" danger busy={busy} error={spaceError}
              message={<>移除后侧栏不再把 <strong>{space.name}</strong> 列为工作空间；目录和其中的文件都保留。</>}
              onConfirm={confirmSpace} onCancel={() => setSpaceStep(undefined)}>
              {refused && <RemovalRefusal refused={refused} />}
            </InlineStep>)}
        </li>)}
        {spaces.list && !spaces.list.length && <li className="workspace-add-note">尚未添加工作空间。</li>}
        {!spaces.list && !spaces.error && <li className="workspace-add-note">正在读取工作空间…</li>}
      </ul>
      {spaces.error && <p className="desktop-form-error" role="alert">无法读取工作空间：{spaces.error}</p>}
    </section>
    <p className="workspace-add-target">{!here ? '选择一个目录。' : typed ? '按「转到」打开输入的路径后再添加。'
      : blocker || <>将添加：<code>{here.path}</code></>}</p>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
}

export function WorkspaceRename({ transport, connectionKey, workspace, onRenamed, onClose }: Connected & {
  workspace: { path: string; name: string };
  onRenamed: (index: WorkspaceIndex) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(workspace.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  return <Dialog title="重命名工作空间" onClose={onClose} onSubmit={() => {
    if (pending || !name.trim() || name.trim() === workspace.name) return;
    setPending(true);
    setError('');
    call(transport, 'renameWorkspace', { key: connectionKey, path: workspace.path, name: name.trim() })
      .then(onRenamed, failure => setError(errorText(failure))).finally(() => setPending(false));
  }} footer={<>
    <Button disabled={pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={pending || !name.trim() || name.trim() === workspace.name}>{pending ? '正在保存…' : '保存'}</Button>
  </>}>
    <Field label="名称" hint={<>只改侧栏显示的名称；目录 <code>{workspace.path}</code> 不变。</>}>
      <input value={name} required maxLength={64} autoFocus onChange={event => setName(event.target.value)} /></Field>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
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
  return <ConfirmDialog title="移除工作空间" confirmLabel={pending ? '正在移除…' : '移除'} danger busy={pending} onCancel={onClose} onConfirm={() => {
    setPending(true);
    setError('');
    setRefused(undefined);
    call(transport, 'removeWorkspace', { key: connectionKey, path: workspace.path }).then(result => {
      if (result.kind === 'removed') onRemoved();
      else setRefused(result);
    }, failure => setError(errorText(failure))).finally(() => setPending(false));
  }} message={<>
    <p>移除后，侧栏不再把 <strong>{workspace.name}</strong>（<code>{workspace.path}</code>）列为工作空间。目录和其中的文件都保留。</p>
    {refused && <RemovalRefusal refused={refused} onConfigure={onConfigure} />}
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </>} />;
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

  return <Dialog title="重新初始化工作空间" onClose={onClose} footer={<Button kind="primary" disabled={!done} onClick={onClose}>完成</Button>}>
    <p className="muted">在 <code>{path}</code> 运行 pf init：建立 scratch/、更新 AGENTS.md 中的托管段，并为已配置的项目补写记忆策略。</p>
    {!done && <p role="status">正在初始化（{results.length}/{targets.length}）…</p>}
    <InitResults results={results} onRetry={done ? async index => {
      const result = await initAgain(connected, path, results[index].profile);
      setResults(current => current.map((item, at) => at === index ? result : item));
      if (result.ok) onInitialized();
    } : undefined} />
  </Dialog>;
}
