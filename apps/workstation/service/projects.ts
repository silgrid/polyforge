import type { OpContext } from '@polyforge/pf-cli/kernel';
import { projectsCreate, projectsGet, projectsList, projectsMembersAdd, projectsMembersRemove, projectsMembersSetRole, projectsPatch, usersSearch,
  whoami as whoamiOp } from '@polyforge/pf-cli/verbs/admin';
import { cellRows, readRegistry, serverUrl } from './cells.ts';
import { isProfile, isProject } from './data-scope.ts';
import type { AihubState, DefaultCell } from './host-aihub.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { jsonOf, pfHttpError, PfRefusal, settled } from './station-pf.ts';
import type { Pf } from './station-pf.ts';
import type { RouteHandler } from './workspace-index.ts';

// 设置 → Polyforge → 项目 (polyforge#286): the AIHub projects, members and repos each of the host's Cells can see, read
// and changed through pf only (`whoami`, `projects list|get|create`, `projects members add|set-role|remove`, `projects
// patch --repos-json`, `users search`), every call naming its Cell with --profile. Unlike the data routes this face is per
// Cell, not per workspace: a project needs no workspace mapping to be managed. AIHub decides every permission; the host
// only derives what the page may offer (canManage, canCreate) from `whoami` and the member rows, and words pf's refusals.
//
// A project's repos are its task-repo inventory (AIHub projects.repos: name, url, description): a claim clones each into
// the work item's capsule as repos/<name>. `pf projects patch <p> --repos-json=-` replaces the whole list with the JSON
// on its stdin, so a repo change reads the list afresh, changes one entry and writes every entry back as AIHub holds it
// (descriptions included); a list pf would not write back as it is (it trims a name or an address, and refuses a blank
// one) is shown read-only with the reason. An edit or a removal names the address the page showed (`was`), a description
// change the description it showed too: one another client changed since is refused for a refresh, not overwritten.

const listTimeoutMs = 30_000;
const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;
// A description change names the new text and the one the page showed (up to 2000 characters).
const bodyBytes = 32 * 1024;
const roles = new Set(['viewer', 'writer', 'maintainer'] as const);
// AIHub's own project name rule (internal/aihub/core/admin.go): checked before pf runs.
const newProjectName = /^[a-z0-9][a-z0-9-_]{0,39}$/;
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const descriptionChars = 500;
const searchChars = 64;
// A new repo's name is its capsule directory (repos/<name>) and a git ref segment (refs/pf-task/<name>).
const repoNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const repoUrlChars = 2048;
const shownChars = 2000;

export type ProjectRole = 'viewer' | 'writer' | 'maintainer';
/** The calling key's user on one AIHub (`pf whoami`); `projectScope` is the project id a scoped key is limited to. */
export type ProjectsMe = { id: string; displayName: string; kind: 'human' | 'machine'; admin: boolean; projectScope?: string };
/**
 * Why a Cell's projects (or a part of them) cannot be shown or changed: `unsupported` an AIHub without project
 * management (no /api/v1/me), `unavailable` pf or AIHub failed, `inactive` a Cell that is not serving, `stopped` the
 * host's built-in AIHub is not running (host-aihub.ts).
 *
 * Transition: `unsupported` and everything that reads an old AIHub (unsupportedAnswer, the HTTP-404/405 refusals, the
 * read-only rows and the 501) keep an AIHub before polyforge#286/#290 readable. Delete them at the v0.3.0 release
 * (v0.3.0 正式版发布时删除), together with the other compat code of the v0.3.0 release list.
 */
export type ProjectsIssue = { reason: 'unsupported' | 'unavailable' | 'inactive' | 'stopped'; error: string; code?: string; detail?: string };
export type ProjectRow = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  /** null: not a member (an admin sees every project). */
  myRole: ProjectRole | null; memberCount: number; canManage: boolean;
};
export type ProjectMemberRow = { id: string; displayName: string; kind: 'human' | 'machine' | 'unknown'; role: ProjectRole; me: boolean };
export type ProjectsCell = {
  profile: string; state: string; server?: string; me?: ProjectsMe;
  /** The default Cell is the host's built-in AIHub: the page names it 「内置 AIHub」 and lists it first. */
  builtin?: true;
  /** Whether the page offers 「新建项目」; `createBlock` says why not. */
  canCreate: boolean; createBlock?: string;
  projects?: ProjectRow[]; issue?: ProjectsIssue;
};
export type ProjectRepoRow = { name: string; url: string; description?: string };
export type ProjectDetail = {
  profile: string; project: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[];
  /** Why the repos cannot be changed here even by a manager: pf would not write the list back as AIHub holds it. */
  reposBlock?: string;
  issue?: ProjectsIssue;
};

const projectsText = {
  lastMaintainer: '项目至少要保留一名维护者。',
  unsupported: 'AIHub 版本过旧，不支持项目管理。',
  keyRejected: 'AIHub 不接受此 AIHub 连接的密钥，请在「AIHub」标签更换 Token。',
  daemon: '无法连接 Polyforge 服务（pf daemon），请稍后重试。',
  busy: '此 AIHub 正有一项项目操作进行中，请稍后再试。',
  writeUnknown: '无法确认操作是否已生效，请刷新核对。',
  originRequired: '请求须来自本主机页面。',
  registry: '无法读取 AIHub 列表',
  inactive: '此 AIHub 当前未运行，无法读取项目。',
  builtinStopped: '内置 AIHub 已停止，启动后可管理项目。',
  builtinStarting: '内置 AIHub 正在启动，就绪后可管理项目。',
  builtinFailed: '内置 AIHub 出现故障，请在「AIHub」标签查看原因。',
  repoUnwritable: '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。',
  repoUnreadable: '无法识别此项目的仓库列表，暂不能在此修改仓库。',
  repoName: '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。',
  repoUrlMissing: '请填写仓库地址。',
  repoUrl: '仓库地址不能含空白或控制字符，不能以 - 开头，最多 2048 个字符。',
  repoDescription: `仓库说明最多 ${descriptionChars} 个字符，不能换行或含控制字符。`,
  repoUrlSecret: '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。',
} as const;

/** The built-in AIHub's states in which pf cannot reach it, and what the 项目 tab says then. */
const builtinDown: Partial<Record<AihubState, string>> = {
  stopped: projectsText.builtinStopped, disabled: projectsText.builtinStopped,
  starting: projectsText.builtinStarting, failed: projectsText.builtinFailed,
};

type Action = 'whoami' | 'list' | 'detail' | 'search' | 'create' | 'member-add' | 'member-role' | 'member-remove'
  | 'repo-add' | 'repo-edit' | 'repo-remove';
type Verify = () => void;

function line(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' || value.length > max || controls.test(value)) return;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRole(value: unknown): value is ProjectRole {
  return typeof value === 'string' && roles.has(value as ProjectRole);
}

function serverAddress(value: unknown): string | undefined {
  const text = line(value, 4096);
  if (!text) return;
  try {
    const url = new URL(serverUrl(text));
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.origin;
  } catch { /* not an address */ }
}

/**
 * Why the user a Cell's key answers for cannot be told: its AIHub has no whoami route (the router's own `404 page not
 * found`, pf's HTTP-404) — an AIHub before polyforge#290. The projects and team-messages pages both say so.
 */
export const whoamiUnsupported = '这个 AIHub 版本不支持识别本人账号（缺 whoami），请升级 AIHub。';

/** `pf whoami` in process: the answer's JSON, or pf's refusal. */
export function readWhoami(pf: Pf, at: { profile: string; cwd: string }, timeoutMs: number): Promise<unknown> {
  return settled(pf.cell('whoami', at, async ctx => jsonOf(await whoamiOp(ctx)), { timeoutMs }));
}

/** `pf whoami`'s answer, as every page reads it: the key's user, `missing` for an AIHub without the route, else unreadable. */
export function whoamiOf(result: unknown): { me: ProjectsMe } | { missing: true } | { unreadable: true } {
  const me = result instanceof PfRefusal ? undefined : meOf(result);
  if (me) return { me };
  return result instanceof PfRefusal && result.code === 'HTTP-404' ? { missing: true } : { unreadable: true };
}

/** Who a Cell's AIHub key answers for (`pf whoami`): the user, or undefined for an answer of another shape. */
export function meOf(value: unknown): ProjectsMe | undefined {
  const doc = record(value);
  const id = doc?.id;
  if (typeof id !== 'string' || !userIdPattern.test(id)) return;
  const scope = line(doc?.project_scope, 128);
  return {
    id, displayName: line(doc?.display_name) ?? id, kind: doc?.user_type === 'machine' ? 'machine' : 'human',
    admin: doc?.role === 'admin', ...(scope ? { projectScope: scope } : {}),
  };
}

function membersOf(value: unknown, me: ProjectsMe | undefined): ProjectMemberRow[] | undefined {
  if (!Array.isArray(value)) return;
  const rows: ProjectMemberRow[] = [];
  for (const raw of value) {
    const row = record(raw);
    const id = row?.user_id;
    if (typeof id !== 'string' || !userIdPattern.test(id) || !isRole(row?.role)) continue;
    const kind = row?.user_type === 'human' || row?.user_type === 'machine' ? row.user_type : 'unknown';
    rows.push({ id, displayName: line(row?.display_name) ?? id, kind, role: row.role, me: id === me?.id });
  }
  return rows;
}

/** What the page may offer on one project: an admin (a scoped key only on its project) or the project's maintainer. */
function canManage(me: ProjectsMe | undefined, projectId: string, myRole: ProjectRole | null): boolean {
  if (!me) return false;
  return (me.admin && (!me.projectScope || me.projectScope === projectId)) || myRole === 'maintainer';
}

/** A repo as AIHub holds it, its description as written: what a write sends back for every entry it does not change. */
type HeldRepo = { name: string; url: string; description?: string };

/** pf's `--repos-json` trims a name and an address and refuses a blank one (repos.ts parseReposJSON); a description it keeps. */
function writable(repo: HeldRepo): boolean {
  return Boolean(repo.name.trim() && repo.url.trim()) && repo.name === repo.name.trim() && repo.url === repo.url.trim();
}

/** A description as the page shows it: on one line, at most shownChars characters. */
function shown(description: string | undefined): string {
  return description ? description.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, shownChars) : '';
}

/**
 * A project's repos as AIHub holds them (`held`), as the page shows them (`repos`, entry for entry), and why pf would
 * not write them back unchanged (undefined: it would).
 */
function reposOf(value: unknown): { held: HeldRepo[]; repos: ProjectRepoRow[]; block?: string } {
  if (!Array.isArray(value)) return { held: [], repos: [], block: projectsText.repoUnreadable };
  const held: HeldRepo[] = [];
  const repos: ProjectRepoRow[] = [];
  let unreadable = false;
  for (const raw of value) {
    const { name, url, description } = record(raw) ?? {};
    if (typeof name !== 'string' || typeof url !== 'string' || (description !== undefined && typeof description !== 'string') ||
      [name, url].some(text => text.length > 4096 || controls.test(text))) {
      unreadable = true;
      continue;
    }
    // AIHub drops an empty description ("" and none are one); any other is kept as written, blanks and line breaks included.
    held.push({ name, url, ...(description ? { description } : {}) });
    const note = shown(description);
    repos.push({ name, url, ...(note ? { description: note } : {}) });
  }
  const block = unreadable ? projectsText.repoUnreadable : held.every(writable) ? undefined : projectsText.repoUnwritable;
  return { held, repos, ...(block ? { block } : {}) };
}

function projectOf(value: unknown, me: ProjectsMe | undefined):
  { row: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[]; reposBlock?: string } | undefined {
  const doc = record(value);
  const id = line(doc?.id, 128);
  const name = doc?.name;
  if (!id || !isProject(name)) return;
  const members = membersOf(doc?.members, me) ?? [];
  const myRole = members.find(member => member.me)?.role ?? null;
  const description = line(doc?.description, 2000);
  const { repos, block } = reposOf(doc?.repos);
  return {
    row: {
      id, name, status: doc?.status === 'deactivated' ? 'deactivated' : 'active',
      ...(description ? { description } : {}), myRole, memberCount: members.length, canManage: canManage(me, id, myRole),
    },
    members, repos, ...(block ? { reposBlock: block } : {}),
  };
}

function createBlock(me: ProjectsMe | undefined, unsupported: boolean): string | undefined {
  if (unsupported) return projectsText.unsupported;
  if (!me) return '无法确认此 AIHub 上的账号。';
  if (me.kind === 'machine') return '机器账号不能新建项目。';
  if (me.projectScope) return '此 AIHub 连接的密钥只限一个项目，不能新建项目。';
}

/**
 * An AIHub without polyforge#286 has no GET /api/v1/me (`HTTP-404`), and an old admin search reads `search` as a user id
 * (`CORE-404`). Transition: delete at the v0.3.0 release (see ProjectsIssue).
 */
function unsupportedAnswer(result: unknown): result is PfRefusal {
  return result instanceof PfRefusal && (result.code === 'HTTP-404' || result.code === 'CORE-404');
}

/** The sentence a refusal shows, by what was asked; undefined for the generic one. */
function refusalText(action: Action, result: PfRefusal): string | undefined {
  const { code } = result;
  if (code === 'CORE-409' && result.extra?.reason === 'LAST_MAINTAINER') return projectsText.lastMaintainer;
  if (code === 'AUTH-401') return projectsText.keyRejected;
  if (code?.startsWith('DAEMON-')) return projectsText.daemon;
  if ((action === 'search' || action === 'list') && unsupportedAnswer(result)) return projectsText.unsupported;
  if (code === 'HTTP-404' || code === 'HTTP-405') return projectsText.unsupported;
  switch (action) {
    case 'create':
      if (code === 'CORE-409') return '项目名已被占用，请换一个名称。';
      if (code === 'CORE-400') return '项目名或描述不符合 AIHub 的要求。';
      if (code === 'AUTH-403') return '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。';
      break;
    case 'search':
      if (code === 'AUTH-403') return '只有项目维护者或管理员能搜索用户。';
      break;
    case 'detail':
      if (code === 'CORE-404') return '项目不存在，或你已不是该项目的成员。';
      if (code === 'AUTH-403') return '无权查看此项目。';
      break;
    case 'list':
      if (code === 'AUTH-403') return '无权读取此 AIHub 的项目列表。';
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

/**
 * A pf failure as the route answers it. A write's error names its outcome: `refused` when nothing was written (AIHub
 * or pf declined with exit 1), `unknown` when pf may have written (a server-class exit 2, a time limit, unreadable
 * output).
 */
function failure(action: Action, result: PfRefusal): HttpError {
  const write = action === 'create' || action.startsWith('member-') || action.startsWith('repo-');
  const extra: Data = { detail: result.reason(), ...(typeof result.extra?.reason === 'string' ? { reason: result.extra.reason } : {}) };
  const text = refusalText(action, result);
  if (text === projectsText.unsupported) extra.unsupported = true;
  if (result.declined) {
    return pfHttpError(result, text ?? `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`,
      { write, extra, ...(text === projectsText.unsupported ? { status: 501 } : {}) });
  }
  return pfHttpError(result, write ? projectsText.writeUnknown : text ?? '无法读取项目信息。', { write, extra });
}

function issueOf(action: Action, result: PfRefusal): ProjectsIssue {
  const error = failure(action, result);
  return { reason: error.extra.unsupported ? 'unsupported' : 'unavailable', error: error.message,
    ...(typeof error.extra.code === 'string' ? { code: error.extra.code } : {}),
    ...(typeof error.extra.detail === 'string' ? { detail: error.extra.detail } : {}) };
}

function byStatusThenName(a: ProjectRow, b: ProjectRow): number {
  if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/**
 * `was`: the address the page showed for the repo an edit or a removal names. An edit changes the address (`url`) or the
 * description (`description`: the new text, '' for none, and `was` the one the page showed).
 */
type RepoWrite =
  | { action: 'repo-add'; profile: string; project: string; name: string; url: string; description?: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; url?: string;
      description?: { text: string; was: string } }
  | { action: 'repo-remove'; profile: string; project: string; name: string; was: string };
type WriteInput =
  | { action: 'create'; profile: string; name: string; description?: string }
  | { action: 'member-add' | 'member-role'; profile: string; project: string; user: string; role: ProjectRole }
  | { action: 'member-remove'; profile: string; project: string; user: string }
  | RepoWrite;

const isRepoWrite = (input: WriteInput): input is RepoWrite => input.action.startsWith('repo-');

/** `field`: the request field the refusal is about, so the page shows it under that field. */
function refusedInput(message: string, field?: 'name' | 'url' | 'description'): HttpError {
  return new HttpError(400, message, { ok: false, outcome: 'refused', ...(field ? { field } : {}) });
}

function newRepoName(value: unknown): value is string {
  return typeof value === 'string' && repoNamePattern.test(value) && !value.includes('..') && !value.endsWith('.lock');
}

/** A repo address the claiming host can clone, on one line; credentials stay out of AIHub. */
function repoUrl(value: unknown): string {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url) throw refusedInput(projectsText.repoUrlMissing, 'url');
  if (url.length > repoUrlChars || /\s/.test(url) || controls.test(url) || url.startsWith('-')) throw refusedInput(projectsText.repoUrl, 'url');
  if (/^https?:\/\/[^/]*@/i.test(url) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(url)) throw refusedInput(projectsText.repoUrlSecret, 'url');
  return url;
}

/** A repo description as entered: one line of at most descriptionChars characters, trimmed ('' for none). */
function repoDescription(value: unknown): string {
  if (typeof value !== 'string' || controls.test(value) || value.trim().length > descriptionChars) {
    throw refusedInput(projectsText.repoDescription, 'description');
  }
  return value.trim();
}

// The request shapes, by their sorted keys: an add with or without a description; an edit of the address or of the
// description; a removal.
const repoShapes: Record<RepoWrite['action'], string[]> = {
  'repo-add': ['action,name,profile,project,url', 'action,description,name,profile,project,url'],
  'repo-edit': ['action,name,profile,project,url,was', 'action,description,name,profile,project,was,wasDescription'],
  'repo-remove': ['action,name,profile,project,was'],
};

function repoInput(input: Data, action: RepoWrite['action'], profile: string, keys: string): RepoWrite {
  if (!repoShapes[action].includes(keys)) throw refusedInput('仓库操作的请求无效。');
  const { project, name } = input;
  if (!isProject(project)) throw refusedInput('项目名称无效。');
  if (action === 'repo-add') {
    if (!newRepoName(name)) throw refusedInput(projectsText.repoName, 'name');
    const url = repoUrl(input.url);
    const description = input.description === undefined ? '' : repoDescription(input.description);
    return { action, profile, project, name, url, ...(description ? { description } : {}) };
  }
  // An existing repo is named, with the address the page showed, as AIHub holds it; the fresh read decides whether it is
  // there and unchanged.
  const held = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !controls.test(value);
  if (!held(name) || !name) throw refusedInput('仓库名称无效。', 'name');
  if (!held(input.was)) throw refusedInput('仓库操作的请求无效。');
  const was = input.was;
  if (action === 'repo-remove') return { action, profile, project, name, was };
  if (input.url !== undefined) return { action, profile, project, name, was, url: repoUrl(input.url) };
  const text = repoDescription(input.description);
  if (typeof input.wasDescription !== 'string' || input.wasDescription.length > shownChars) throw refusedInput('仓库操作的请求无效。');
  return { action, profile, project, name, was, description: { text, was: input.wasDescription } };
}

/** AIHub or pf declined: the write changed nothing. */
function wroteNothing(result: unknown): boolean {
  return result instanceof PfRefusal && result.declined;
}

/** A write's error that names no outcome yet came before pf ran the write: nothing was written. */
function writeError(error: unknown): unknown {
  if (!(error instanceof HttpError) || error.extra.outcome !== undefined) return error;
  return new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'refused' });
}

function writeInput(input: Data): WriteInput {
  const { action, profile } = input;
  const keys = Object.keys(input).sort().join(',');
  if (!isProfile(profile)) throw refusedInput('请指定有效的 AIHub。');
  if (action === 'create') {
    if (keys !== 'action,name,profile' && keys !== 'action,description,name,profile') throw refusedInput('新建项目的请求无效。');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!newProjectName.test(name)) throw refusedInput('项目名只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。');
    const raw = input.description;
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > descriptionChars || controls.test(raw))) {
      throw refusedInput(`描述最多 ${descriptionChars} 个字符，不能换行。`);
    }
    const description = typeof raw === 'string' ? raw.trim() : '';
    return { action, profile, name, ...(description ? { description } : {}) };
  }
  if (action === 'repo-add' || action === 'repo-edit' || action === 'repo-remove') return repoInput(input, action, profile, keys);
  if (action !== 'member-add' && action !== 'member-role' && action !== 'member-remove') throw refusedInput('不支持的项目操作。');
  const expected = action === 'member-remove' ? 'action,profile,project,user' : 'action,profile,project,role,user';
  if (keys !== expected) throw refusedInput('成员操作的请求无效。');
  const { project, user, role } = input;
  if (!isProject(project)) throw refusedInput('项目名称无效。');
  if (typeof user !== 'string' || !userIdPattern.test(user)) throw refusedInput('用户 ID 无效。');
  if (action === 'member-remove') return { action, profile, project, user };
  if (!isRole(role)) throw refusedInput('角色只能是维护者、可写或只读。');
  return { action, profile, project, user, role };
}

/** The pf call of a write. */
/** One project write as its pf op: its name and the op over the Cell's OpContext (the AIHub's answer). */
type ProjectWrite = { op: string; run: (ctx: OpContext) => Promise<Buffer | null> };

function writeCall(input: Exclude<WriteInput, RepoWrite>): ProjectWrite {
  switch (input.action) {
    case 'create':
      return { op: 'projects create', run: ctx => projectsCreate(ctx, { name: input.name, description: input.description ?? '' }) };
    case 'member-add':
      return { op: 'projects members add', run: ctx => projectsMembersAdd(ctx, { project: input.project, user: input.user, role: input.role }) };
    case 'member-role':
      return { op: 'projects members set-role', run: ctx => projectsMembersSetRole(ctx, { project: input.project, user: input.user, role: input.role }) };
    case 'member-remove':
      return { op: 'projects members remove', run: ctx => projectsMembersRemove(ctx, { project: input.project, users: [input.user] }) };
  }
}

/** The search text pf takes as its one argument: trimmed, without the leading dashes pf would read as a flag. */
function searchText(value: string | null): string {
  const text = (value ?? '').trim().replace(/^-+/, '').trim();
  if (!text || text.length > searchChars || controls.test(text)) throw new HttpError(400, `请输入 1–${searchChars} 个字符的显示名。`);
  return text;
}

/**
 * /api/settings/projects[/detail|/users]: GET the Cells' projects, one project's members, or a user search;
 * POST a project write. `cwd` is where pf runs (the workstation root); every write must name the origin the request's
 * Host matched explicitly.
 */
export function createProjectsRoute({ pf, cwd, builtin }: {
  pf: Pf; cwd: string;
  /** The default Cell's identity and the built-in AIHub's state (host-aihub.ts); without it the default Cell is any Cell. */
  builtin?: () => Promise<DefaultCell>;
}): RouteHandler {
  const writing = new Set<string>();
  /** One read of a Cell's AIHub: the answer's JSON, or pf's refusal. */
  const read = (op: string, profile: string, body: (ctx: OpContext) => Promise<Buffer | null>, timeoutMs = readTimeoutMs) =>
    settled(pf.cell(op, { profile, cwd }, async ctx => jsonOf(await body(ctx)), { timeoutMs }));

  async function whoami(profile: string): Promise<{ me?: ProjectsMe; issue?: ProjectsIssue }> {
    const result = await readWhoami(pf, { profile, cwd }, readTimeoutMs);
    const who = whoamiOf(result);
    if ('me' in who) return { me: who.me };
    if (!(result instanceof PfRefusal)) return { issue: { reason: 'unavailable', error: '无法识别此 AIHub 返回的账号信息。' } };
    // An AIHub without whoami: still read (its rows read-only, like an old AIHub), with the reason that names it.
    if ('missing' in who) return { issue: { reason: 'unsupported', error: whoamiUnsupported, code: result.code, detail: result.reason() } };
    if (unsupportedAnswer(result)) return { issue: { reason: 'unsupported', error: projectsText.unsupported, code: result.code, detail: result.reason() } };
    return { issue: issueOf('whoami', result) };
  }

  async function cellProjects(profile: string, state: string, server: string | undefined): Promise<ProjectsCell> {
    const base = { profile, state, ...(server ? { server } : {}) };
    if (state !== 'serving' && state !== 'degraded') {
      return { ...base, canCreate: false, createBlock: projectsText.inactive, issue: { reason: 'inactive', error: projectsText.inactive } };
    }
    const [who, listed] = await Promise.all([whoami(profile), read('projects list', profile, ctx => projectsList(ctx, { showDeactivated: true }), listTimeoutMs)]);
    const unsupported = who.issue?.reason === 'unsupported';
    const block = createBlock(who.me, unsupported);
    const cell: ProjectsCell = { ...base, ...(who.me ? { me: who.me } : {}), canCreate: !block, ...(block ? { createBlock: block } : {}) };
    if (listed instanceof PfRefusal) {
      // An AIHub before polyforge#290 refuses a non-admin's project list (AUTH-403): with no /api/v1/me either, it is old.
      // Transition: delete at the v0.3.0 release (see ProjectsIssue).
      const issue = unsupported ? who.issue! : issueOf('list', listed);
      return { ...cell, issue };
    }
    const items = record(listed)?.items;
    if (!Array.isArray(items)) return { ...cell, issue: who.issue ?? { reason: 'unavailable', error: '无法识别此 AIHub 返回的项目列表。' } };
    const projects = items.flatMap(raw => {
      const parsed = projectOf(raw, who.me);
      if (!parsed) return [];
      // An old AIHub is shown read-only: without whoami nothing can be derived. Transition: delete at the v0.3.0 release.
      return [unsupported ? { ...parsed.row, canManage: false } : parsed.row];
    }).sort(byStatusThenName);
    return { ...cell, projects, ...(who.issue ? { issue: who.issue } : {}) };
  }

  async function list(verify: Verify): Promise<Data> {
    const [listed, defaultCell] = await Promise.all([settled(readRegistry(pf, cwd)), builtin?.()]);
    verify();
    if (listed instanceof PfRefusal) {
      return { cells: [], unavailable: `${projectsText.registry}（${listed.detail}）` };
    }
    const registry = cellRows(listed);
    if (!registry) return { cells: [], unavailable: `${projectsText.registry}（返回结果无法识别）` };
    // pf's unset default Cell (no AIHub listens there) has no projects to show.
    const rows = registry.filter(({ profile }) => profile !== 'default' || defaultCell?.identity !== 'placeholder')
      .map(({ profile, state, row }) => ({ profile, state, server: serverAddress(row.server) }));
    // The built-in AIHub comes first; while it is not running nothing asks pf for its projects.
    const isBuiltin = (profile: string) => profile === 'default' && defaultCell?.identity === 'builtin';
    rows.sort((a, b) => Number(isBuiltin(b.profile)) - Number(isBuiltin(a.profile)));
    const cells = await Promise.all(rows.map(async (row): Promise<ProjectsCell> => {
      if (!isBuiltin(row.profile)) return cellProjects(row.profile, row.state, row.server);
      const down = builtinDown[defaultCell!.state as AihubState];
      if (down) {
        return { profile: row.profile, state: row.state, ...(row.server ? { server: row.server } : {}), builtin: true,
          canCreate: false, createBlock: down, issue: { reason: 'stopped', error: down } };
      }
      return { ...await cellProjects(row.profile, row.state, row.server), builtin: true };
    }));
    verify();
    return { cells };
  }

  function detailOf(profile: string, value: unknown, who: { me?: ProjectsMe; issue?: ProjectsIssue }): ProjectDetail | undefined {
    const parsed = projectOf(value, who.me);
    if (!parsed) return;
    const unsupported = who.issue?.reason === 'unsupported';
    return { profile, project: unsupported ? { ...parsed.row, canManage: false } : parsed.row, members: parsed.members,
      repos: parsed.repos, ...(parsed.reposBlock ? { reposBlock: parsed.reposBlock } : {}), ...(who.issue ? { issue: who.issue } : {}) };
  }

  async function detail(profile: string, project: string, verify: Verify): Promise<ProjectDetail> {
    const [who, got] = await Promise.all([whoami(profile), read('projects get', profile, ctx => projectsGet(ctx, { project }))]);
    verify();
    if (got instanceof PfRefusal) throw failure('detail', got);
    const answer = detailOf(profile, got, who);
    if (!answer || answer.project.name !== project) throw new HttpError(502, '无法识别此 AIHub 返回的项目。');
    return answer;
  }

  async function search(profile: string, text: string, verify: Verify): Promise<Data> {
    const result = await read('users search', profile, ctx => usersSearch(ctx, { text }));
    verify();
    if (result instanceof PfRefusal) throw failure('search', result);
    const doc = record(result);
    if (!Array.isArray(doc?.items)) throw new HttpError(502, '无法识别此 AIHub 返回的用户列表。');
    const users = doc.items.flatMap(raw => {
      const row = record(raw);
      const id = row?.id;
      // Only people are added through the page; AIHub's search lists humans only, and so does the host.
      if (typeof id !== 'string' || !userIdPattern.test(id) || row?.user_type !== 'human') return [];
      return [{ id, displayName: line(row?.display_name) ?? id }];
    });
    const total = typeof doc.total === 'number' && Number.isSafeInteger(doc.total) && doc.total >= users.length ? doc.total : users.length;
    return { users, total };
  }

  /**
   * The `projects patch --repos-json=-` that makes one repo change: the list as AIHub holds it now (another client's change
   * since the page read it stays, every description as written), with the one entry added, changed or removed, as JSON on
   * pf's stdin. An existing entry is the one of its name at the address the page showed. Every refusal here precedes the
   * write.
   */
  async function repoPatch(input: RepoWrite, verify: Verify): Promise<ProjectWrite> {
    const got = await read('projects get', input.profile, ctx => projectsGet(ctx, { project: input.project }));
    verify();
    if (got instanceof PfRefusal) throw failure('detail', got);
    const doc = record(got);
    if (doc?.name !== input.project) throw new HttpError(502, '无法识别此 AIHub 返回的项目。');
    const { held, block } = reposOf(doc.repos);
    if (block) throw new HttpError(409, block);
    let next: HeldRepo[];
    if (input.action === 'repo-add') {
      if (held.some(repo => repo.name === input.name)) throw new HttpError(409, `此项目已有名为「${input.name}」的仓库。`, { field: 'name' });
      next = [...held, { name: input.name, url: input.url, ...(input.description ? { description: input.description } : {}) }];
    } else {
      const named = held.filter(repo => repo.name === input.name);
      if (!named.length) throw new HttpError(409, `仓库「${input.name}」已不在此项目中，请刷新后重试。`);
      const at = named.filter(repo => repo.url === input.was);
      if (!at.length) throw new HttpError(409, `仓库「${input.name}」的地址已被他人修改，请刷新后重试。`);
      if (at.length > 1) throw new HttpError(409, `此项目有多个名称和地址都相同的仓库「${input.name}」，无法确定要修改哪一个。`);
      const [target] = at;
      if (input.action === 'repo-remove') next = held.filter(repo => repo !== target);
      else {
        const { url, description } = input;
        if (description && shown(target.description) !== description.was) {
          throw new HttpError(409, `仓库「${input.name}」的说明已被他人修改，请刷新后重试。`);
        }
        const text = description ? description.text : target.description;
        next = held.map(repo => repo === target ? { name: repo.name, url: url ?? repo.url, ...(text ? { description: text } : {}) } : repo);
      }
    }
    // names and addresses trimmed, as pf's repo list reads them
    const repos = next.map(repo => ({ ...repo, name: repo.name.trim(), url: repo.url.trim() }));
    return { op: 'projects patch', run: ctx => projectsPatch(ctx, { project: input.project, repos }) };
  }

  async function write(input: WriteInput, verify: Verify): Promise<Data> {
    if (writing.has(input.profile)) throw new HttpError(409, projectsText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      const call = isRepoWrite(input) ? await repoPatch(input, verify) : writeCall(input);
      // whoami runs beside the write: it changes nothing, and the answer derives the page's rights from it.
      const [result, who] = await Promise.all([read(call.op, input.profile, call.run, writeTimeoutMs), whoami(input.profile)]);
      try { verify(); } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        throw new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: wroteNothing(result) ? 'refused' : 'unknown' });
      }
      if (result instanceof PfRefusal) throw failure(input.action, result);
      const answer = detailOf(input.profile, result, who);
      // pf wrote; a detail that cannot be derived only makes the page read again.
      return { ok: true, ...(answer ? { detail: answer } : {}) };
    } finally { writing.delete(input.profile); }
  }

  return async (req, res, url, { verify, origin }) => {
    const route = /^\/api\/settings\/projects(?:\/(detail|users))?$/.exec(url.pathname);
    if (!route) return false;
    const [, part] = route;
    const query = url.searchParams;
    if (req.method === 'POST' && !part) {
      let answer: Data;
      try {
        if (req.headers.origin !== origin.origin) throw new HttpError(403, projectsText.originRequired);
        if ([...query.keys()].length) throw refusedInput('查询参数无效。');
        const input = writeInput(await readJson(req, bodyBytes));
        answer = await write(input, verify);
      } catch (error) { throw writeError(error); }
      json(res, 200, answer);
      return true;
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const allowed = part === 'detail' ? ['profile', 'project'] : part === 'users' ? ['profile', 'q'] : [];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new HttpError(400, '查询参数无效。');
    }
    verify();
    if (!part) {
      json(res, 200, await list(verify));
      return true;
    }
    const profile = query.get('profile');
    if (!isProfile(profile)) throw new HttpError(400, '请指定有效的 AIHub。');
    if (part === 'users') {
      json(res, 200, await search(profile, searchText(query.get('q')), verify));
      return true;
    }
    const project = query.get('project');
    if (!isProject(project)) throw new HttpError(400, '项目名称无效。');
    json(res, 200, await detail(profile, project, verify));
    return true;
  };
}
