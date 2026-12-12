// 添加工作空间, the sidebar's 「+」 dialog (设置 › 工作空间 opens it too); renaming, 停用, initializing again and removing a
// workspace are 设置 › 工作空间's rows. Add registers an existing directory of the host by its absolute path; the host
// checks it and registers its real path. The dialog closes on ×, Esc and 取消 at any time: a register it
// started goes on, and once the dialog is gone a toast says how it ended.
import { useEffect, useState } from 'react';
import type { CellRef, InitResult, Workspace } from '../../../../packages/contract/src/index.ts';
import { CommandOutcomeUnknown, errorText } from '../../../../packages/contract/src/index.ts';
import type { Transport } from '../../../../packages/contract/src/index.ts';
import { validNativeWorkspacePath } from '../../../../packages/contract/src/index.ts';
import { aihubName } from './aihub-label.ts';
import type { HostDirectories, SshResult, WorkstationId } from '../shared/client-app-bridge.ts';
import { remoteInstallBridge, settleRemote, workstationsBridge } from './client-workstations.ts';
import { call } from './transport.ts';
import { Button, Dialog, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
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

/** Where a project is mapped already, in the owner's words. */
export const takenText = (place: { path: string; name: string | null }) => `已绑定到工作空间 ${place.name ?? place.path}`;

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

export function WorkspaceAdd({ transport, connectionKey, initialPath, onAdded, onUnknown, onClose }: Connected & {
  initialPath?: string;
  onAdded: (workspace: Workspace, closed: boolean) => void;
  onUnknown: () => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState(initialPath ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<Workspace>();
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
