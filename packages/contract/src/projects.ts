export const hubNamePattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const projectNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type ProjectRole = 'viewer' | 'writer' | 'maintainer';
export type ProjectsMe = { id: string; displayName: string; kind: 'human' | 'machine'; admin: boolean; projectScope?: string };
export type ProjectsIssue = { reason: 'unavailable' | 'inactive'; error: string; code?: string; detail?: string };
export type ProjectRow = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  myRole: ProjectRole | null; memberCount: number; canManage: boolean; canDelete: boolean;
  deletedAt?: string;
  maxRunning?: number;
};
export type ProjectMemberRow = { id: string; displayName: string; kind: 'human' | 'machine' | 'unknown'; role: ProjectRole; me: boolean };
export type ProjectsHub = {
  profile: string; state: string; server?: string; me?: ProjectsMe;
  builtin?: true;
  canCreate: boolean; createBlock?: string;
  projects?: ProjectRow[]; deletedProjects?: ProjectRow[]; issue?: ProjectsIssue; deletedIssue?: ProjectsIssue;
};
export type ProjectsList = { cells: ProjectsHub[]; unavailable?: string };
export type ProjectRepoRow = { name: string; url: string; description?: string };
export type ProjectDetail = {
  profile: string; project: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[];
  reposBlock?: string;
  issue?: ProjectsIssue;
};
export type ProjectUser = { id: string; displayName: string };
export type JiraProject = { cloud_id: string; site_url: string; jira_id: string; jira_key: string; jira_name: string };
export type JiraOptions = { types: { id: string; name: string }[]; done: { id: string; name: string }[] };
/** `jira_id` '' is not synced; `done_id` '' is the status AIHub picks. */
export type ProjectJira = JiraProject & { type_id: string; type_name: string; done_id: string; done_name: string };
export type ProjectWrite =
  | { action: 'create'; profile: string; name: string; description?: string }
  | { action: 'member-add' | 'member-role'; profile: string; project: string; user: string; role: ProjectRole }
  | { action: 'member-remove'; profile: string; project: string; user: string }
  | { action: 'max-running'; profile: string; project: string; maxRunning: number }
  | { action: 'repo-add'; profile: string; project: string; name: string; url: string; description?: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; url: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; description: string; wasDescription: string }
  | { action: 'repo-remove'; profile: string; project: string; name: string; was: string }
  | { action: 'jira-set'; profile: string; project: string; jira: ProjectJira }
  | { action: 'jira-unset'; profile: string; project: string }
  | { action: 'deactivate' | 'restore' | 'delete'; profile: string; project: string };

/** AIHub's own rule: internal/aihub/core/admin.go. */
export const newProjectName = /^[a-z0-9][a-z0-9-_]{0,39}$/;
const repoNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
export const descriptionChars = 500;
const repoUrlChars = 2048;

export function repoNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !repoNamePattern.test(name) || name.includes('..') || name.endsWith('.lock')) {
    return '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。';
  }
}

export function repoUrlProblem(url: unknown): string | undefined {
  const text = typeof url === 'string' ? url.trim() : '';
  if (!text) return '请填写仓库地址。';
  if (text.length > repoUrlChars || /\s/.test(text) || controls.test(text) || text.startsWith('-')) {
    return `仓库地址不能含空白或控制字符，不能以 - 开头，最多 ${repoUrlChars} 个字符。`;
  }
  if (/^https?:\/\/[^/]*@/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(text)) {
    return '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。';
  }
}

export function repoDescriptionProblem(description: unknown): string | undefined {
  if (typeof description !== 'string' || controls.test(description) || description.trim().length > descriptionChars) {
    return `仓库说明最多 ${descriptionChars} 个字符，不能换行或含控制字符。`;
  }
}
