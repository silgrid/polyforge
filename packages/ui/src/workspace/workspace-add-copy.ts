// Copy and state rules for 添加工作空间's directory picker: the host judges every directory and registers its real path.
import type { WorkspaceBrowse, WorkspaceBrowseEntry, WorkspaceDirectoryVerdict, WorkspaceFolder, WorkspaceProtectedReason } from '@polyforge/contract';
import { validNativeWorkspacePath } from '@polyforge/contract';

const protectedTags = {
  root: '主机根目录', system: '系统目录', home: '家目录本身', 'host-install': '含主机程序',
  'host-state': '主机状态目录', 'pf-config': 'pf 配置/数据', library: '系统资源库', 'mac-home': '家目录之外', 'name-invalid': '名称不支持',
} satisfies Record<WorkspaceProtectedReason | 'name-invalid', string>;
const protectedVerdicts = {
  root: '× 不能登记主机根目录。请选它下面的某个项目文件夹，或新建一个。', system: '× 这是系统目录，不能登记。请选其他文件夹。',
  home: '× 不能登记账户的家目录本身。请选它下面的某个项目文件夹，或新建一个。', 'host-install': '× 这里包含主机程序，不能登记。请选其他文件夹。',
  'host-state': '× 这是主机状态目录，不能登记。请选其他文件夹。', 'pf-config': '× 这是 pf 的配置或数据目录，不能登记。请选其他文件夹。',
  library: '× 这是系统资源库目录，不能登记。请选其他文件夹。', 'mac-home': '× Mac 上只能选家目录下的文件夹。',
  'name-invalid': '× 这个目录名不能登记，名称含不支持的字符或超过 64 个字符。请换一个文件夹。',
} satisfies Record<WorkspaceProtectedReason | 'name-invalid', string>;

export const WORKSPACE_ADD_COPY = {
  title: '添加工作空间', cancel: '取消', close: '关闭', done: '完成', footerHint: '登记后会在目录里建 scratch/ 和 www/，不改动已有文件，也不绑定项目',
  pathLabel: '目录路径', parent: '上级目录', go: '转到', crumbsLabel: '路径', newFolder: '＋ 新建文件夹', create: '新建', cancelCreate: '取消',
  folderLabel: '新文件夹名称', hidden: '显示隐藏目录', listLabel: '子目录', emptyDirs: '没有子目录。', truncated: '子目录较多，仅列出前 1000 个。',
  loading: '正在读取目录…', add: '添加此目录', adding: '正在登记…', enter: (name: string) => `进入 ${name}`, selectPrompt: '选择一个目录，或在上方输入路径后转到。',
  registeredTag: '已登记', insideTag: '已登记空间内', protectedTags, protectedVerdicts,
  verdict: {
    ok: '✓ 可以登记', registered: '× 这个目录已登记为工作空间。', protected: protectedVerdicts,
    'inside-registered': (name: string) => `× 它位于已登记的工作空间 ${name} 内，不能重复登记或嵌套。请选其他文件夹。`,
    'contains-registered': (names: string) => `! 已包含已登记的工作空间 ${names}，不能整个登记`,
  },
  errors: {
    pathInvalid: '请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。', nameRequired: '请输入文件夹名称。',
    nameInvalid: '名称不能为空，不能含 /、"、\\ 或控制字符，且不超过 64 个字符。', nameDot: '名称不能以 . 开头，打开「显示隐藏目录」后可以新建隐藏文件夹。',
  },
  added: (name: string) => `已登记工作空间 ${name}。`, registeredToast: (name: string) => `已登记工作空间 ${name}`, location: '主机位置：',
} as const;

export type WorkspaceSelection = { path: string; name?: string; verdict: WorkspaceDirectoryVerdict };
export function verdictOf(value: WorkspaceDirectoryVerdict): WorkspaceDirectoryVerdict {
  if (value.state === 'protected') return { state: 'protected', reason: value.reason };
  if (value.state === 'registered' || value.state === 'inside-registered') return { state: value.state, workspace: value.workspace };
  return value.state === 'contains-registered' ? { state: 'contains-registered', workspaces: value.workspaces } : { state: 'ok' };
}
export function verdictNote(verdict: WorkspaceDirectoryVerdict): string {
  if (verdict.state === 'registered') return WORKSPACE_ADD_COPY.verdict.registered;
  if (verdict.state === 'protected') return WORKSPACE_ADD_COPY.verdict.protected[verdict.reason];
  if (verdict.state === 'inside-registered') return WORKSPACE_ADD_COPY.verdict['inside-registered'](verdict.workspace.name);
  if (verdict.state === 'contains-registered') return WORKSPACE_ADD_COPY.verdict['contains-registered'](verdict.workspaces.map(row => row.name).join('、'));
  return WORKSPACE_ADD_COPY.verdict.ok;
}
export const verdictTone = (verdict: WorkspaceDirectoryVerdict): 'ok' | 'warn' | 'bad' =>
  verdict.state === 'ok' ? 'ok' : verdict.state === 'contains-registered' ? 'warn' : 'bad';
export const canAdd = (verdict: WorkspaceDirectoryVerdict | undefined) => verdict?.state === 'ok';
export const entryTag = (entry: WorkspaceBrowseEntry): string | undefined => entry.state === 'registered' ? WORKSPACE_ADD_COPY.registeredTag
  : entry.state === 'inside-registered' ? WORKSPACE_ADD_COPY.insideTag : entry.state === 'protected' ? WORKSPACE_ADD_COPY.protectedTags[entry.reason] : undefined;
export const entrySelection = (entry: WorkspaceBrowseEntry): WorkspaceSelection => ({ path: entry.path, name: entry.name, verdict: verdictOf(entry) });
export const currentSelection = (browse: WorkspaceBrowse): WorkspaceSelection => ({ path: browse.path, verdict: verdictOf(browse) });
export function selectionFromBrowse(browse: WorkspaceBrowse, target: { name?: string; path?: string } = {}): WorkspaceSelection {
  const entry = (target.name !== undefined && browse.entries.find(item => item.name === target.name)) ||
    (target.path !== undefined ? browse.entries.find(item => item.path === target.path) : undefined);
  return entry ? entrySelection(entry) : currentSelection(browse);
}
export function keepSelection(browse: WorkspaceBrowse, previous?: WorkspaceSelection): WorkspaceSelection {
  if (!previous) return currentSelection(browse);
  const named = previous.name === undefined ? undefined : browse.entries.find(item => item.name === previous.name && item.path === previous.path);
  if (named) return entrySelection(named);
  if (previous.path === browse.path) return currentSelection(browse);
  const byPath = previous.name === undefined ? browse.entries.find(item => item.path === previous.path) : undefined;
  return byPath ? entrySelection(byPath) : currentSelection(browse);
}
export function createdFolderSelection(browse: WorkspaceBrowse | undefined, folder: WorkspaceFolder): WorkspaceSelection {
  const entry = browse?.entries.find(item => item.path === folder.path);
  return { path: folder.path, name: entry?.name ?? folder.path.slice(folder.path.lastIndexOf('/') + 1), verdict: verdictOf(folder) };
}
export const parentDirectory = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0)) || '/';
export function breadcrumbs(path: string): { name: string; path: string }[] {
  if (!path) return [];
  const crumbs = [{ name: '/', path: '/' }]; let at = '';
  for (const part of path.split('/').filter(Boolean)) crumbs.push({ name: part, path: at += `/${part}` });
  return crumbs;
}
export function initialBrowseRequest(initialPath?: string): { path?: string; hidden: boolean; selectName?: string } {
  if (!initialPath || !validNativeWorkspacePath(initialPath)) return { hidden: false };
  if (initialPath === '/') return { path: '/', hidden: false };
  const name = initialPath.slice(initialPath.lastIndexOf('/') + 1);
  return { path: parentDirectory(initialPath), hidden: name.startsWith('.'), selectName: name };
}
export function folderNameProblem(rawName: string, hidden: boolean): string | undefined {
  const name = rawName.trim();
  if (!name) return WORKSPACE_ADD_COPY.errors.nameRequired;
  if (name === '.' || name === '..' || !name.isWellFormed() || name.length > 64 || /[/"\\]/.test(name) || /\p{Cc}/u.test(name) ||
      new TextEncoder().encode(name).length > 255) {
    return WORKSPACE_ADD_COPY.errors.nameInvalid;
  }
  return name.startsWith('.') && !hidden ? WORKSPACE_ADD_COPY.errors.nameDot : undefined;
}
export type FolderCreateState = { open: boolean; name: string; busy: boolean };
export const closedFolderCreate: FolderCreateState = { open: false, name: '', busy: false };
export const openedFolderCreate: FolderCreateState = { open: true, name: '', busy: false };
export const folderCreateStarted = (state: FolderCreateState): FolderCreateState => ({ ...state, busy: true });
export const folderCreateFailed = (state: FolderCreateState): FolderCreateState => ({ ...state, busy: false });
export const folderCreateSucceeded = (): FolderCreateState => closedFolderCreate;
