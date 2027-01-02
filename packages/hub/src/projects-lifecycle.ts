import type { ProjectsIssue } from '@polyforge/contract';
import { PfRefusal } from '@polyforge/contract/host';
import { failure as problem } from '@polyforge/kernel';
import { isProject, rejected, type Data } from './service/accounts.ts';
import { projectsDeactivate, projectsDelete, projectsRestore, type OpContext } from './verbs/admin/ops.ts';

export const projectsText = {
  lastMaintainer: '项目至少要保留一名维护者。',
  keyRejected: 'AIHub 不接受此连接的 AIHub 密钥。',
  daemon: '无法连接 Polyforge 服务（pf daemon），请稍后重试。',
  busy: '此 AIHub 正有一项项目操作进行中，请稍后再试。',
  writeUnknown: '无法确认操作是否已生效，请刷新核对。',
  registry: '无法读取 AIHub 列表',
  inactive: '此 AIHub 当前未运行，无法读取项目。',
  repoUnwritable: '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。',
  repoUnreadable: '无法识别此项目的仓库列表，暂不能在此修改仓库。',
} as const;

export type LifecycleAction = 'deactivate' | 'restore' | 'delete';
export type LifecycleWrite = { action: LifecycleAction; profile: string; project: string };
export type ProjectReadAction = 'whoami' | 'list' | 'detail' | 'search' | 'jira';
export type ProjectWriteAction = 'create' | 'member-add' | 'member-role' | 'member-remove' | 'max-running' | 'repo-add' | 'repo-edit'
  | 'repo-remove' | 'jira-set' | 'jira-unset' | LifecycleAction;
export type ProjectAction = ProjectReadAction | ProjectWriteAction;

export function isLifecycleAction(action: unknown): action is LifecycleAction {
  return action === 'deactivate' || action === 'restore' || action === 'delete';
}

export function refusedProjectInput(message: string, field?: 'name' | 'url' | 'description' | 'maxRunning') {
  return problem(400, message, { ok: false, outcome: 'refused', ...(field ? { field } : {}) });
}

export function lifecycleInput(input: Data, action: LifecycleAction, profile: string, keys: string): LifecycleWrite {
  if (keys !== 'action,profile,project') throw refusedProjectInput('项目状态操作的请求无效。');
  const { project } = input;
  if (!isProject(project)) throw refusedProjectInput('项目名称无效。');
  return { action, profile, project };
}

export function lifecycleCall(input: LifecycleWrite): { op: string; run: (ctx: OpContext) => Promise<Buffer | null> } {
  if (input.action === 'deactivate') {
    return { op: 'projects deactivate', run: ctx => projectsDeactivate(ctx, { project: input.project }) };
  }
  if (input.action === 'delete') {
    return { op: 'projects delete', run: ctx => projectsDelete(ctx, { project: input.project }) };
  }
  return { op: 'projects restore', run: ctx => projectsRestore(ctx, { project: input.project }) };
}

function lifecycleRefusalText(action: LifecycleAction, result: PfRefusal): string | undefined {
  const { code } = result;
  if (code === 'CORE-409') {
    const reason = result.extra?.reason;
    if (reason === 'NON_TERMINAL_WORK_ITEMS' || Array.isArray(result.extra?.work_items)) {
      const items = Array.isArray(result.extra?.work_items)
        ? result.extra.work_items.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : [];
      const verb = action === 'delete' ? '删除' : '停用';
      return items.length ? `还有未结束的工单（${items.join('、')}），请先处理完再${verb}。` : `还有未结束的工单，请先处理完再${verb}。`;
    }
    if (reason === 'ALREADY_DEACTIVATED') return '此项目已停用。';
    if (reason === 'NOT_DEACTIVATED') return '此项目当前处于启用状态，无需恢复。';
  }
  if (code === 'AUTH-403') {
    if (action === 'delete') return '只有 AIHub 管理员能删除项目。';
    if (action === 'deactivate') return '只有项目维护者或管理员能停用项目。';
    return /deleted/i.test(result.detail) ? '只有 AIHub 管理员能恢复已删除的项目。' : '只有项目维护者或管理员能恢复项目。';
  }
  if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员，请刷新后重试。';
}

export function refusalText(action: ProjectAction, result: PfRefusal): string | undefined {
  const { code } = result;
  if (code === 'CORE-409' && result.extra?.reason === 'LAST_MAINTAINER') return projectsText.lastMaintainer;
  if (result.extra?.reason === 'JIRA') return result.detail;
  if (code === 'AUTH-401') return projectsText.keyRejected;
  if (code?.startsWith('DAEMON-')) return projectsText.daemon;
  if (isLifecycleAction(action)) return lifecycleRefusalText(action, result);
  switch (action) {
    case 'create':
      if (code === 'CORE-409' && result.extra?.reason === 'PROJECT_DELETED') return '这个名字属于一个已删除的项目，可以恢复它。';
      if (code === 'CORE-409') return '项目名已被占用，请换一个名称。';
      if (code === 'CORE-400') return '项目名或描述不符合 AIHub 的要求。';
      if (code === 'AUTH-403') return '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。';
      break;
    case 'search':
      if (code === 'AUTH-403') return '只有项目维护者或管理员能搜索用户。';
      break;
    case 'jira':
    case 'jira-set':
    case 'jira-unset':
      if (code === 'AUTH-403') return '只有项目维护者或管理员能改 Jira 的设置。';
      if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员，请刷新后重试。';
      break;
    case 'detail':
      if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员。';
      if (code === 'AUTH-403') return '无权查看此项目。';
      break;
    case 'list':
      if (code === 'AUTH-403') return '无权读取此 AIHub 的项目列表。';
      break;
    case 'max-running':
      if (code === 'AUTH-403') return '只有项目维护者或管理员能修改最大并发。';
      if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员，请刷新后重试。';
      if (code === 'CORE-400') return '最大并发须为 1–1000 的整数。';
      break;
    case 'whoami':
      break;
    case 'repo-add':
    case 'repo-edit':
    case 'repo-remove':
      if (code === 'AUTH-403') return '只有项目维护者或管理员能管理仓库。';
      if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员，请刷新后重试。';
      if (code === 'CORE-400') return '仓库信息不符合 AIHub 的要求。';
      break;
    default:
      if (code === 'AUTH-403') return '只有项目维护者或管理员能管理成员。';
      if (code === 'CORE-404') return '项目或用户不存在，请刷新后重试。';
      if (!code && /is not a member/.test(result.detail)) return '该用户已不是此项目的成员，请刷新后重试。';
  }
}

function projectFailure(action: ProjectAction, result: PfRefusal, write: boolean) {
  const extra: Data = {
    detail: result.reason(),
    ...(typeof result.extra?.reason === 'string' ? { reason: result.extra.reason } : {}),
    ...(Array.isArray(result.extra?.work_items) ? { work_items: result.extra.work_items } : {}),
  };
  if (action === 'delete' && (result.code === 'HTTP-404' || result.code === 'HTTP-405')) {
    return problem(501, '这台 AIHub 版本太旧，还不能删除项目，请先升级。', {
      ...extra, ok: false, outcome: 'refused', code: result.code,
    });
  }
  const text = refusalText(action, result);
  if (result.declined) {
    return rejected(result, text ?? `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`, { write, extra });
  }
  return rejected(result, write ? projectsText.writeUnknown : text ?? '无法读取项目信息。', { write, extra });
}

export function projectReadFailure(action: ProjectReadAction, result: PfRefusal) {
  return projectFailure(action, result, false);
}

export function projectWriteFailure(action: ProjectWriteAction, result: PfRefusal) {
  return projectFailure(action, result, true);
}

export function projectIssue(action: ProjectReadAction, result: PfRefusal): ProjectsIssue {
  return {
    reason: 'unavailable',
    error: projectReadFailure(action, result).detail,
    ...(result.code && { code: result.code }),
    detail: result.reason(),
  };
}
