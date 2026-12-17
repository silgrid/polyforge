// Copy and state rules for 添加工作空间's directory tree: the host judges every directory and registers its real path.
import type { WorkspaceDirectoryVerdict, WorkspaceProtectedReason } from '@polyforge/contract';
import { validNativeWorkspacePath } from '@polyforge/contract';

const protectedTags = {
  root: '主机根目录', system: '系统目录', home: '家目录本身', 'host-install': '含主机程序',
  'host-state': '主机状态目录', 'pf-config': 'pf 配置/数据', library: '系统资源库', 'mac-home': '家目录之外', 'name-invalid': '名称不支持',
} satisfies Record<WorkspaceProtectedReason, string>;
const protectedVerdicts = {
  root: '× 不能登记主机根目录。请选它下面的某个项目文件夹，或新建一个。', system: '× 这是系统目录，不能登记。请选其他文件夹。',
  home: '× 不能登记账户的家目录本身。请选它下面的某个项目文件夹，或新建一个。', 'host-install': '× 这里包含主机程序，不能登记。请选其他文件夹。',
  'host-state': '× 这是主机状态目录，不能登记。请选其他文件夹。', 'pf-config': '× 这是 pf 的配置或数据目录，不能登记。请选其他文件夹。',
  library: '× 这是系统资源库目录，不能登记。请选其他文件夹。', 'mac-home': '× Mac 上只能选家目录下的文件夹。',
  'name-invalid': '× 这个目录名不能登记，名称含不支持的字符或超过 64 个字符。请换一个文件夹。',
} satisfies Record<WorkspaceProtectedReason, string>;

export const WORKSPACE_ADD_COPY = {
  title: '添加工作空间', cancel: '取消', close: '关闭', done: '完成', footerHint: '登记后会在目录里建 scratch/ 和 www/，不改动已有文件，也不绑定项目',
  pathLabel: '目录路径', go: '转到', crumbsLabel: '路径', hidden: '显示隐藏目录', listLabel: '目录',
  current: '.', parent: '..', upHint: '上一级', enter: (name: string) => `进入 ${name}`,
  rename: '重命名', create: '新增', remove: '删除', fix: '固定', fixed: '已固定', registering: '正在登记…',
  folderLabel: '新文件夹名称', renameLabel: '重命名文件夹', submitCreate: '新建', submitRename: '保存', cancelCreate: '取消',
  emptyDirs: '没有子目录。', truncated: '子目录较多，仅列出前 1000 个。', loading: '正在读取目录…', deleting: '正在删除…', deleteTitle: '删除空目录',
  registeredTag: '已登记', insideTag: '已登记空间内', protectedTags,
  verdict: {
    ok: '✓ 可以登记', registered: '× 这个目录已登记为工作空间。', protected: protectedVerdicts,
    'inside-registered': (name: string) => `× 它位于已登记的工作空间 ${name} 内，不能重复登记或嵌套。请选其他文件夹。`,
    'contains-registered': (names: string) => `! 已包含已登记的工作空间 ${names}，不能整个登记`,
  },
  errors: {
    pathInvalid: '请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。', nameRequired: '请输入文件夹名称。',
    nameInvalid: '名称不能为空，不能含 /、"、\\ 或控制字符，且不超过 64 个字符。', nameDot: '名称不能以 . 开头，打开「显示隐藏目录」后可以新建隐藏文件夹。',
  },
  deleteConfirm: (path: string) => `确认删除空目录 ${path}？`,
  added: (name: string) => `已登记工作空间 ${name}。`, registeredToast: (name: string) => `已登记工作空间 ${name}`, location: '主机位置：',
} as const;

export function verdictNote(verdict: WorkspaceDirectoryVerdict): string {
  if (verdict.state === 'registered') return WORKSPACE_ADD_COPY.verdict.registered;
  if (verdict.state === 'protected') return WORKSPACE_ADD_COPY.verdict.protected[verdict.reason];
  if (verdict.state === 'inside-registered') return WORKSPACE_ADD_COPY.verdict['inside-registered'](verdict.workspace.name);
  if (verdict.state === 'contains-registered') return WORKSPACE_ADD_COPY.verdict['contains-registered'](verdict.workspaces.map(row => row.name).join('、'));
  return WORKSPACE_ADD_COPY.verdict.ok;
}
export const canModifyFolder = (verdict: WorkspaceDirectoryVerdict) => verdict.state === 'ok';
export const canCreateInside = (verdict: WorkspaceDirectoryVerdict) => verdict.state === 'ok' || verdict.state === 'contains-registered' ||
  (verdict.state === 'protected' && (verdict.reason === 'home' || verdict.reason === 'root'));
export const canFixFolder = (verdict: WorkspaceDirectoryVerdict) => verdict.state === 'ok';
export const fixLabel = (verdict: WorkspaceDirectoryVerdict) => verdict.state === 'registered' ? WORKSPACE_ADD_COPY.fixed : WORKSPACE_ADD_COPY.fix;
export const verdictTag = (verdict: WorkspaceDirectoryVerdict): string | undefined => verdict.state === 'registered' ? WORKSPACE_ADD_COPY.registeredTag
  : verdict.state === 'inside-registered' ? WORKSPACE_ADD_COPY.insideTag : verdict.state === 'protected' ? WORKSPACE_ADD_COPY.protectedTags[verdict.reason] : undefined;

export type FolderEditMode = 'rename' | 'create';
export type FolderEditState = { mode: FolderEditMode; path: string; name: string; busy: boolean };
export const editTitle = (mode: FolderEditMode) => mode === 'rename' ? WORKSPACE_ADD_COPY.renameLabel : WORKSPACE_ADD_COPY.folderLabel;
export const editSubmitLabel = (mode: FolderEditMode) => mode === 'rename' ? WORKSPACE_ADD_COPY.submitRename : WORKSPACE_ADD_COPY.submitCreate;
export const openedFolderCreate = (path: string): FolderEditState => ({ mode: 'create', path, name: '', busy: false });
export const openedFolderRename = (path: string, name: string): FolderEditState => ({ mode: 'rename', path, name, busy: false });
export const folderEditStarted = (state: FolderEditState): FolderEditState => ({ ...state, busy: true });
export const folderEditFailed = (state: FolderEditState): FolderEditState => ({ ...state, busy: false });
export const folderEditSucceeded = (): undefined => undefined;
export type FolderDeleteState = { path: string; busy: boolean };
export const openedFolderDelete = (path: string): FolderDeleteState => ({ path, busy: false });
export const folderDeleteStarted = (state: FolderDeleteState): FolderDeleteState => ({ ...state, busy: true });
export const folderDeleteFailed = (state: FolderDeleteState): FolderDeleteState => ({ ...state, busy: false });
export const folderDeleteSucceeded = (): undefined => undefined;

export const folderBaseName = (path: string) => path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1);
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
