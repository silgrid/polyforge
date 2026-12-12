// 添加工作空间, the sidebar's 「+」 dialog (设置 › 工作空间 opens it too); renaming, 停用, initializing again and deleting a
// workspace are 设置 › 工作空间's rows (Q6). Add takes a first-level folder of the workstation root, a new one or an
// existing one, optionally mapped to AIHub projects. The workstation checks it all before it writes — a project the AIHub
// already maps to another workspace is refused with that workspace's name — then makes the folder, registers it, maps the
// projects and runs pf init there; a failed pf init keeps the registration and offers a retry, pf's own text folded under
// 「详情」. The dialog closes on ×, Esc and 取消 at any time (owner 12-03): its reads stop there, a write it started (the
// add, a pf init) goes on, and once the dialog is gone a toast says how it ended.
import { useEffect, useRef, useState } from 'react';
import { takenProjects } from '@polyforge/shared';
import type { Binding, CellRef, InitResult, WorkspaceFolder, WorkspaceFolders, WorkspaceIndex } from '@polyforge/shared';
import { CommandOutcomeUnknown, errorText } from '../shared/contract.ts';
import type { ProjectCandidates, Transport, WorkspaceAdded } from '../shared/contract.ts';
import { validFolderName, validNativeWorkspacePath } from '../shared/workspace-wire.ts';
import { aihubName, projectLabel } from './aihub-label.ts';
import type { HostDirectories, SshResult, WorkstationId } from '../shared/client-app-bridge.ts';
import { remoteInstallBridge, settleRemote, workstationsBridge } from './client-workstations.ts';
import { localBridge } from './LocalUpdateStatus.tsx';
import { call } from './transport.ts';
import { settingsPath } from './settings/terms.ts';
import { Button, Dialog, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import './workspace-add.css';

type Connected = { transport: Transport; connectionKey: string };
/** Where the workspaces live and the Cells they map (the workspace index); undefined until it is read. */
type Place = Pick<WorkspaceIndex, 'root' | 'hostRoot' | 'cells'>;
const policyText: Record<Extract<InitResult, { ok: true }>['memoryPolicy'], string> = {
  inserted: '已初始化，并写入默认记忆策略。',
  unchanged: '已初始化，记忆策略未变。',
  unmapped: '已初始化；配置项目后会补写记忆策略。',
};

const childPrefix = (root: string) => root === '/' ? '/' : `${root}/`;

/** The first-level folder `path` names under `root`; undefined for the root itself or a deeper path. */
export function topFolder(root: string, path: string): string | undefined {
  const prefix = childPrefix(root);
  const name = path.startsWith(prefix) ? path.slice(prefix.length) : '';
  return name && !name.includes('/') ? name : undefined;
}

/**
 * Where a path below the root lives for the owner: under hostRoot (the installer's workspace directory) when the
 * workstation names it, else under the root itself (the Mac app's own workstation keeps it in its Kiri volume).
 */
export function hostLocation(index: Pick<WorkspaceIndex, 'root' | 'hostRoot'>, path: string): string {
  const base = index.hostRoot ?? index.root;
  if (path === index.root) return base;
  const prefix = childPrefix(index.root);
  return path.startsWith(prefix) ? `${childPrefix(base)}${path.slice(prefix.length)}` : path;
}

/**
 * 「在访达中显示」: the Mac app's own workstation shows a workspace folder (a first-level name, or the whole
 * workspace directory for null) in Finder. Absent everywhere else, so nothing renders.
 */
export function RevealInFinder({ name }: { name: string | null }) {
  const bridge = localBridge();
  const [pending, setPending] = useState(false);
  if (typeof bridge?.revealWorkspace !== 'function') return null;
  return <Button kind="plain" size="small" className="workspace-reveal" disabled={pending} onClick={() => {
    setPending(true);
    bridge.revealWorkspace!(name).then(shown => shown, () => false).then(shown => {
      if (!shown) toast('访达里暂时看不到这个文件夹，请确认本机正在运行。', { tone: 'error' });
    }).finally(() => setPending(false));
  }}>在访达中显示</Button>;
}

function RetryButton({ retry }: { retry: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  return <Button size="small" disabled={pending} onClick={() => {
    setPending(true);
    void retry().finally(() => setPending(false));
  }}>{pending ? '正在重试…' : '重试初始化'}</Button>;
}

/** One line per pf init (per Cell of `cells`); a failure folds pf's text under 「详情」 and, with onRetry, offers a retry. */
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

/** Runs pf init again for one result's Cell; a refused request reads as a failed init. */
async function initAgain({ transport, connectionKey }: Connected, path: string, profile: string | null): Promise<InitResult> {
  try { return await call(transport, 'initWorkspace', { key: connectionKey, path, profile }); }
  catch (error) { return { ok: false, profile, error: errorText(error) }; }
}

/** How a pf init of workspace `name` ended, for a toast once its dialog is gone. */
function initText(name: string, cells: readonly CellRef[] | undefined, result: InitResult): string {
  const hub = result.profile ? `（${aihubName(cells, result.profile)}）` : '';
  return result.ok ? `工作空间 ${name}${hub}：${policyText[result.memoryPolicy]}` : `工作空间 ${name}${hub} 初始化失败：${result.error}`;
}

/** How an add ended, for a toast once its dialog is gone: what the result page would have shown, in one line. */
function addedText({ workspace, init, bindingErrors }: WorkspaceAdded): string {
  return `已添加工作空间 ${workspace.name}${init.some(result => !result.ok) ? `，部分初始化失败，可在「${settingsPath('工作空间')}」重新初始化` : ''}${
    bindingErrors?.length ? `，部分 AIHub · 项目未关联，可在「${settingsPath('工作空间')}」重新绑定` : ''}`;
}

/** Where a project is mapped already, in the owner's words. */
export const takenText = (place: { path: string; name: string | null }) => `已绑定到工作空间 ${place.name ?? place.path}`;

const folderReasons: Record<Exclude<WorkspaceFolder['state'], 'free'>, string> = {
  readonly: '主机无写权限', contains: '内含工作空间或已映射目录',
};

/** Why a typed folder name cannot be taken; empty when it can or nothing is typed. Case is ignored, as on APFS. */
function nameProblem(name: string, taken: readonly string[]): string {
  if (!name) return '';
  if (name.startsWith('.')) return '名称不能以 . 开头。';
  if (/["/\\\p{Cc}]/u.test(name)) return '名称不能包含斜杠、反斜杠、引号或控制字符。';
  if (name.length > 64) return '名称最多 64 个字符。';
  if (taken.some(other => other.toLowerCase() === name.toLowerCase())) return '已有同名文件夹。';
  return validFolderName(name) ? '' : '名称无效。';
}

/** pf's unset placeholder never links; the host's built-in AIHub only while it runs (as the index last saw it). */
const linkable = (cell: CellRef) => (cell.state === 'serving' || cell.state === 'degraded') && !cell.unreadable && !cell.placeholder &&
  (!cell.builtin || cell.builtin === 'running' || cell.builtin === 'unknown');
const pick = (profile: string, project: string) => `${profile}\u0000${project}`;

/**
 * 「关联 AIHub · 项目」: one checkbox per project of each writable AIHub, labelled as projectLabel; the lists load when it opens.
 * A project the AIHub maps to another workspace says which: the add would be refused (one directory per project and AIHub).
 */
function ProjectPicker({ connected, index, path, picked, busy, onPick }: {
  connected: Connected; index: WorkspaceIndex; path: string; picked: ReadonlySet<string>; busy: boolean; onPick: (key: string, on: boolean) => void;
}) {
  // The built-in AIHub first.
  const cells = index.cells.filter(linkable).sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
  const [lists, setLists] = useState<Record<string, ProjectCandidates | { error: string }>>({});
  useEffect(() => {
    // The picker closing (or its dialog) stops the reads (XDLG3): each may wait up to 65 s for its AIHub.
    const reads = new AbortController();
    for (const { profile } of cells) {
      call(connected.transport, 'workspaceProjects', { key: connected.connectionKey, profile }, reads.signal).then(
        value => { if (!reads.signal.aborted) setLists(all => ({ ...all, [profile]: value })); },
        failure => { if (!reads.signal.aborted) setLists(all => ({ ...all, [profile]: { error: errorText(failure) } })); });
    }
    return () => reads.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per opened picker
  const later = `添加后可在「${settingsPath('工作空间')}」里填写。`;
  if (index.unavailable) return <ErrorDetail className="workspace-add-note" role="status" detail={index.unavailable}>
    无法读取 AIHub 配置，{later}</ErrorDetail>;
  if (!cells.length) return <p className="workspace-add-note">暂无可用的 AIHub，{later}</p>;
  return <div className="workspace-add-projects" role="group" aria-label="AIHub · 项目">
    {cells.map(({ profile }) => {
      const list = lists[profile];
      const hub = aihubName(index.cells, profile);
      if (!list) return <p key={profile} className="workspace-add-note" role="status">正在读取 {hub} 的项目…</p>;
      if (!('candidates' in list) || !list.candidates) {
        return <p key={profile} className="workspace-add-note">{hub} 未提供项目列表，{later}</p>;
      }
      if (!list.candidates.length) return <p key={profile} className="workspace-add-note">{hub} 暂无可见项目。</p>;
      const taken = takenProjects(index, profile, path);
      return list.candidates.map(({ name, description }) => {
        const place = taken.get(name);
        const label = projectLabel(index.cells, profile, name);
        return <label key={pick(profile, name)} className="workspace-add-option" data-taken={place ? true : undefined}>
          <input type="checkbox" checked={picked.has(pick(profile, name))} disabled={busy}
            onChange={event => onPick(pick(profile, name), event.target.checked)} />
          <span title={label}>{label}</span>
          {place ? <small className="workspace-add-taken" title={place.path}>{takenText(place)}</small>
            : description && <small title={description}>{description}</small>}
        </label>;
      });
    })}
  </div>;
}

/** The picked projects as the add request's bindings, one per AIHub, in the index's Cell order. */
function bindingsOf(index: WorkspaceIndex | undefined, picked: ReadonlySet<string>): Binding[] {
  return (index?.cells ?? []).flatMap(({ profile }) => {
    const projects = [...picked].filter(key => key.startsWith(`${profile}\u0000`)).map(key => key.slice(profile.length + 1));
    return projects.length ? [{ profile, projects }] : [];
  });
}

/** The directory above `path` ('/' stays '/'), and `name` inside `path`. */
export const parentDirectory = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0)) || '/';
export const childDirectory = (path: string, name: string) => `${path === '/' ? '' : path}/${name}`;

/**
 * The remote host this page shows, when the Mac app saved its SSH target and can list its folders over SFTP; the
 * host checks the chosen directory against its protected list when it registers it.
 */
type ListFolders = (path: string) => Promise<SshResult<HostDirectories>>;
function useFolderSource(): ListFolders | undefined {
  const [source, setSource] = useState<{ host: WorkstationId }>();
  useEffect(() => {
    const remote = remoteInstallBridge(), hosts = workstationsBridge();
    if (!remote?.listDirectories || !hosts) return;
    let active = true;
    void Promise.all([hosts.list(), remote.targets()]).then(([rows, targets]) => {
      const row = rows.find(item => item.current && !item.local);
      if (active && row && Object.hasOwn(targets, row.id)) setSource({ host: row.id });
    }, () => {});
    return () => { active = false; };
  }, []);
  const list = remoteInstallBridge()?.listDirectories;
  return source && list ? path => list(source.host, path) : undefined;
}

/** 「浏览主机文件夹」: any directory under / of the Linux host except / itself; one SFTP read per step. */
function HostFolderBrowser({ list, onPick }: { list: ListFolders; onPick: (path: string) => void }) {
  const [view, setView] = useState<HostDirectories>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function open(path: string) {
    setBusy(true);
    const result = await settleRemote(() => list(path));
    setBusy(false);
    if (!result.ok) { setError(result.message); return; }
    setError('');
    setView(result);
  }
  useEffect(() => { void open('.'); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the home once per opened browser
  return <div className="workspace-add-folders" role="group" aria-label="主机文件夹" aria-busy={busy || undefined}>
    {view && <p className="workspace-add-note"><code>{view.path}</code></p>}
    <div>
      <Button size="small" disabled={busy || !view || view.path === '/'} onClick={() => view && void open(parentDirectory(view.path))}>上一级</Button>{' '}
      <Button size="small" disabled={busy || !view} onClick={() => view && void open(view.home)}>家目录</Button>{' '}
      <Button size="small" kind="primary" disabled={busy || !view || view.path === '/'} onClick={() => view && onPick(view.path)}>选这个目录</Button>
    </div>
    {view?.directories.map(name => <button type="button" key={name} className="workspace-add-folder" disabled={busy}
      onClick={() => void open(childDirectory(view.path, name))}><span>{name}</span></button>)}
    {view && !view.directories.length && <p className="workspace-add-note">没有子目录。</p>}
    {view?.truncated && <p className="workspace-add-note">子目录较多，仅列出前 1000 个。</p>}
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </div>;
}

export function NativeWorkspaceAdd({ transport, connectionKey, initialPath, onAdded, onUnknown, onClose }: Connected & {
  initialPath?: string;
  onAdded: (workspace: WorkspaceAdded['workspace'], closed: boolean) => void;
  onUnknown: () => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState(initialPath ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<WorkspaceAdded['workspace']>();
  const closed = useClosed();
  const folders = useFolderSource();
  const [browsing, setBrowsing] = useState(false);
  const ready = validNativeWorkspacePath(path) && !busy;
  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const workspace = await call(transport, 'registerWorkspace', { key: connectionKey, path });
      if (closed.current) toast(`已登记工作空间 ${workspace.name}`);
      else setAdded(workspace);
      onAdded(workspace, closed.current);
    } catch (failure) {
      if (closed.current) toast(errorText(failure), { tone: 'error' });
      else setError(errorText(failure));
      if (failure instanceof CommandOutcomeUnknown) onUnknown();
    } finally { setBusy(false); }
  }

  if (added) return <Dialog title="添加工作空间" onClose={onClose} className="workspace-add"
    footer={<Button kind="primary" onClick={onClose}>完成</Button>}>
    <p role="status">已登记工作空间 <strong>{added.name}</strong>。</p>
    <p className="workspace-add-location">主机位置：<code>{added.path}</code></p>
  </Dialog>;
  return <Dialog title="添加工作空间" onClose={onClose} className="workspace-add" onSubmit={() => void submit()} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={!ready}>{busy ? '正在登记…' : '登记'}</Button>
  </>}>
    <Field label="主机目录的绝对路径" error={path && !validNativeWorkspacePath(path) ? '请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。' : undefined}>
      <input value={path} maxLength={4096} spellCheck={false} autoComplete="off" autoCapitalize="off" disabled={busy} data-autofocus=""
        placeholder="例如 /srv/projects/my-project" onChange={event => { setPath(event.target.value); setError(''); }} />
    </Field>
    {folders && !browsing && <Button size="small" disabled={busy} onClick={() => setBrowsing(true)}>浏览主机文件夹…</Button>}
    {folders && browsing && <HostFolderBrowser list={folders} onPick={picked => { setPath(picked); setError(''); setBrowsing(false); }} />}
    <p className="workspace-add-note">请{folders ? '选择或' : ''}填写此 Linux 主机上已存在且主机服务有权限访问和写入的目录，不是客户端电脑上的路径。</p>
    <p className="workspace-add-note">不能选 /、服务账户的家目录本身，或与安装、状态、pf 配置和数据、/proc、/sys、/dev、~/Library 等受保护目录重叠的路径。不能重复登记，也不能与现有工作空间或 pf 映射目录互相嵌套。主机核验并登记真实路径。</p>
    <p className="workspace-add-note">仅登记目录，不创建文件夹、不运行初始化，也不更改项目绑定。</p>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
}

export function WorkspaceAdd({ transport, connectionKey, root, initialPath, onAdded, onClose }: Connected & {
  root: string;
  /** A directory to add, e.g. one the sidebar lists under 未初始化目录: a first-level folder opens selected. */
  initialPath?: string;
  /**
   * `closed`: the dialog closed before the add finished; a toast has said how it ended. `importData`: 「从旧环境导入数据」
   * was checked (the caller opens the new workspace's 数据迁移; a toast says how the add ended).
   */
  onAdded: (workspace: WorkspaceAdded['workspace'], closed: boolean, importData: boolean) => void;
  onClose: () => void;
}) {
  const initialFolder = initialPath ? topFolder(root, initialPath) : undefined;
  const [mode, setMode] = useState<'create' | 'existing'>(initialFolder ? 'existing' : 'create');
  const [typed, setTyped] = useState('');
  const [selected, setSelected] = useState(initialFolder);
  const [index, setIndex] = useState<WorkspaceIndex>();
  const [folders, setFolders] = useState<WorkspaceFolders>();
  const [loadError, setLoadError] = useState('');
  const [linking, setLinking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [importData, setImportData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<WorkspaceAdded>();
  const request = useRef(0);
  const closed = useClosed();
  // The dialog's reads: closing it stops them (XDLG3); its write goes on.
  const reads = useRef<AbortController>(undefined);
  useEffect(() => () => reads.current?.abort(), []);
  const connected = { transport, connectionKey };

  /** Reads the index (host root, Cells, registered names) and the folders; a failure keeps what was read before. */
  async function load() {
    const id = ++request.current;
    reads.current?.abort();
    const controller = new AbortController();
    reads.current = controller;
    try {
      const [nextIndex, nextFolders] = await Promise.all([call(transport, 'workspaces', { key: connectionKey }, controller.signal),
        call(transport, 'workspaceFolders', { key: connectionKey }, controller.signal)]);
      if (id !== request.current || controller.signal.aborted) return;
      setIndex(nextIndex);
      setFolders(nextFolders);
      setLoadError('');
      setSelected(current => nextFolders.folders.some(folder => folder.name === current && folder.state === 'free') ? current : undefined);
    } catch (failure) {
      if (id === request.current && !controller.signal.aborted) setLoadError(errorText(failure));
    }
  }

  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per dialog; it remounts for another connection

  const title = '添加工作空间';
  const place: Place = index ?? { root, hostRoot: null, cells: [] };
  if (added) {
    const failed = added.init.some(result => !result.ok);
    const errors = added.bindingErrors ?? [];
    return <Dialog title={title} onClose={onClose} className="workspace-add"
      footer={<Button kind="primary" onClick={onClose}>完成</Button>}>
      <p role="status">已添加工作空间 <strong>{added.workspace.name}</strong>。{failed && ' 部分初始化失败，可重试。'}</p>
      <p className="workspace-add-location">主机位置：<code>{hostLocation(place, added.workspace.path)}</code></p>
      {errors.length > 0 && <section className="workspace-add-binding-errors" aria-label="未关联的项目">
        <p>以下 AIHub 的项目未能关联，原因见各行；处理后可在「{settingsPath('工作空间')}」重新绑定：</p>
        {errors.map(item => <ErrorDetail key={item.profile} detail={item.code ? `${item.code}: ${item.error}` : item.error}>
          {aihubName(place.cells, item.profile)} 未关联。</ErrorDetail>)}
      </section>}
      <InitResults results={added.init} cells={place.cells} onRetry={async at => {
        const result = await initAgain(connected, added.workspace.path, added.init[at].profile);
        if (closed.current) toast(initText(added.workspace.name, place.cells, result), { tone: result.ok ? 'info' : 'error' });
        setAdded(current => current && { ...current, init: current.init.map((item, i) => i === at ? result : item) });
      }} />
    </Dialog>;
  }

  const taken = [...(folders?.folders.map(folder => folder.name) ?? []),
    ...(index?.workspaces.flatMap(space => topFolder(index.root, space.path) ?? []) ?? [])];
  const name = mode === 'create' ? typed.trim() : selected ?? '';
  const problem = mode === 'create' ? nameProblem(name, taken) : '';
  const bindings = linking ? bindingsOf(index, picked) : [];
  const ready = Boolean(index && folders) && !busy && validFolderName(name) && !problem;

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const result = await call(transport, 'addWorkspace', { key: connectionKey, name, create: mode === 'create', bindings });
      if (closed.current || importData) {
        const partial = result.init.some(item => !item.ok) || Boolean(result.bindingErrors?.length);
        toast(addedText(result), { tone: partial ? 'error' : 'info' });
      }
      setAdded(result);
      onAdded(result.workspace, closed.current, importData);
    } catch (failure) {
      if (closed.current) toast(`添加工作空间 ${name} 出错：${errorText(failure)}`, { tone: 'error' });
      else {
        setError(errorText(failure));
        // The folder may have been made or registered: the lists are read again.
        if (failure instanceof CommandOutcomeUnknown) void load();
      }
    } finally { setBusy(false); }
  }

  function choose(next: 'create' | 'existing') {
    setMode(next);
    setError('');
  }

  return <Dialog title={title} onClose={onClose} className="workspace-add" onSubmit={() => void submit()} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={!ready}>{busy ? '正在添加…' : '添加'}</Button>
  </>}>
    <div className="workspace-add-modes" role="group" aria-label="添加方式">
      <button type="button" aria-pressed={mode === 'create'} disabled={busy} onClick={() => choose('create')}>新建文件夹</button>
      <button type="button" aria-pressed={mode === 'existing'} disabled={busy} onClick={() => choose('existing')}>选择已有文件夹</button>
    </div>
    {mode === 'create'
      ? <Field label="名称" error={problem || undefined}>
        <input value={typed} maxLength={80} spellCheck={false} autoComplete="off" disabled={busy} placeholder="例如 polyforge"
          onChange={event => { setTyped(event.target.value); setError(''); }} />
      </Field>
      : <Field label="名称"><input value={name} readOnly placeholder="在下方选择文件夹" tabIndex={-1} /></Field>}
    {mode === 'existing' && <div className="workspace-add-folders" role="radiogroup" aria-label="已有文件夹" aria-busy={!folders || undefined}>
      {folders?.folders.map(folder => <label key={folder.name} className="workspace-add-folder" data-state={folder.state}>
        <input type="radio" name="workspace-add-folder" checked={selected === folder.name} disabled={busy || folder.state !== 'free'}
          onChange={() => { setSelected(folder.name); setError(''); }} />
        <span>{folder.name}</span>{folder.state !== 'free' && <small>{folderReasons[folder.state]}</small>}
      </label>)}
      {folders && !folders.folders.length && <p className="workspace-add-note">没有可添加的文件夹，可改用「新建文件夹」。</p>}
      {folders?.truncated && <p className="workspace-add-note">文件夹较多，仅列出前 500 个。</p>}
      {!folders && !loadError && <p className="workspace-add-note" role="status">正在读取文件夹…</p>}
    </div>}
    {loadError && <ErrorDetail detail={loadError}>无法读取主机上的文件夹。</ErrorDetail>}
    <div className="workspace-add-link">
      <label className="workspace-add-option">
        <input type="checkbox" checked={linking} disabled={busy || !index} onChange={event => setLinking(event.target.checked)} />
        <span>关联 AIHub · 项目</span><small>可选</small>
      </label>
      {linking && index && <ProjectPicker connected={connected} index={index} path={`${childPrefix(index.root)}${name}`} picked={picked} busy={busy}
        onPick={(key, on) => setPicked(current => {
          const next = new Set(current);
          if (on) next.add(key); else next.delete(key);
          return next;
        })} />}
    </div>
    <label className="workspace-add-option workspace-add-import">
      <input type="checkbox" checked={importData} disabled={busy} onChange={event => setImportData(event.target.checked)} />
      <span>从旧环境导入数据</span><small>添加后打开「数据迁移」</small>
    </label>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
    <p className="workspace-add-location">
      <span>主机位置：<code>{`${childPrefix(place.hostRoot ?? place.root)}${validFolderName(name) ? name : ''}`}</code></span>
      <RevealInFinder name={mode === 'existing' ? selected ?? null : null} />
    </p>
  </Dialog>;
}
