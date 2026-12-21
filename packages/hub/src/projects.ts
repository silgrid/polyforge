import { projectsCreate, projectsGet, projectsList, projectsMembersAdd, projectsMembersRemove, projectsMembersSetRole, projectsPatch, usersSearch,
  whoami as whoamiOp } from './verbs/admin/ops.ts';
import { descriptionChars, newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/contract';
import type {
  AihubState, ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsHub, ProjectsIssue, ProjectsMe,
} from '@polyforge/contract';
import { hubRows, serverUrl } from './cells.ts';
import { isProfile, record, profileOf, type Accounts, type Data, type ReadInput, type WriteInput as Change } from './service/accounts.ts';
import type { Principal } from '@polyforge/contract';
import { jsonOf, PfRefusal, settled } from '@polyforge/contract/host';
import type { OpContext } from './verbs/admin/ops.ts';
import { isProject, rejected } from './service/accounts.ts';
import { failure as problem, PfError, GoRawJSON, line } from '@polyforge/kernel';

const listTimeoutMs = 30_000;
const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;
const roles = new Set(['viewer', 'writer', 'maintainer'] as const);
/** An AIHub user id as the pages pass it on (users.ts too). */
export const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const searchChars = 64;
const shownChars = 2000;

const projectsText = {
  lastMaintainer: '项目至少要保留一名维护者。',
  unsupported: 'AIHub 版本过旧，不支持项目管理。',
  keyRejected: 'AIHub 不接受此连接的 AIHub 密钥。',
  daemon: '无法连接 Polyforge 服务（pf daemon），请稍后重试。',
  busy: '此 AIHub 正有一项项目操作进行中，请稍后再试。',
  writeUnknown: '无法确认操作是否已生效，请刷新核对。',
  registry: '无法读取 AIHub 列表',
  inactive: '此 AIHub 当前未运行，无法读取项目。',
  builtinStopped: '内置 AIHub 已停止，启动后可管理项目。',
  builtinStarting: '内置 AIHub 正在启动，就绪后可管理项目。',
  builtinFailed: '内置 AIHub 出现故障，可在「连接」页查看原因。',
  repoUnwritable: '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。',
  repoUnreadable: '无法识别此项目的仓库列表，暂不能在此修改仓库。',
} as const;

/** The built-in AIHub's states in which pf cannot reach it, and what the 项目 tab says then. */
const builtinDown: Partial<Record<AihubState, string>> = {
  stopped: projectsText.builtinStopped, disabled: projectsText.builtinStopped,
  starting: projectsText.builtinStarting, failed: projectsText.builtinFailed,
};

type Action = 'whoami' | 'list' | 'detail' | 'search' | 'create' | 'member-add' | 'member-role' | 'member-remove'
  | 'max-running' | 'repo-add' | 'repo-edit' | 'repo-remove';
type Verify = () => void;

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
 * found`, pf's HTTP-404). The projects and team-messages pages both say so.
 */
export const whoamiUnsupported = '这个 AIHub 版本不支持识别本人账号（缺 whoami），请升级 AIHub。';

/** `pf whoami` in process: the answer's JSON, or pf's refusal. */
export function readWhoami(pf: Accounts['pf'], at: { profile: string; cwd: string }, timeoutMs: number): Promise<unknown> {
  return settled(pf.hub('whoami', at, async ctx => jsonOf(await whoamiOp(ctx)), { timeoutMs }));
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

export function projectOf(value: unknown, me: ProjectsMe | undefined):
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
      ...(typeof doc?.max_running === 'number' && Number.isSafeInteger(doc.max_running) ? { maxRunning: doc.max_running } : {}),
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
 * An AIHub without the projects face has no GET /api/v1/me (`HTTP-404`), and an old admin search reads `search` as a user id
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

/**
 * A pf failure as the route answers it. A write's error names its outcome: `refused` when nothing was written (AIHub
 * or pf declined with exit 1), `unknown` when pf may have written (a server-class exit 2, a time limit, unreadable
 * output).
 */
function failure(action: Action, result: PfRefusal) {
  const write = action === 'create' || action === 'max-running' || action.startsWith('member-') || action.startsWith('repo-');
  const extra: Data = { detail: result.reason(), ...(typeof result.extra?.reason === 'string' ? { reason: result.extra.reason } : {}) };
  const text = refusalText(action, result);
  if (text === projectsText.unsupported) extra.unsupported = true;
  if (result.declined) {
    return rejected(result, text ?? `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`,
      { write, extra, ...(text === projectsText.unsupported ? { status: 501 } : {}) });
  }
  return rejected(result, write ? projectsText.writeUnknown : text ?? '无法读取项目信息。', { write, extra });
}

function issueOf(action: Action, result: PfRefusal): ProjectsIssue {
  const error = failure(action, result);
  return { reason: error.detail === projectsText.unsupported ? 'unsupported' : 'unavailable', error: error.detail,
    ...(result.code && { code: result.code }), detail: result.reason() };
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
  | { action: 'max-running'; profile: string; project: string; maxRunning: number }
  | RepoWrite;

const isRepoWrite = (input: WriteInput): input is RepoWrite => input.action.startsWith('repo-');

/** `field`: the request field the refusal is about, so the page shows it under that field. */
function refusedInput(message: string, field?: 'name' | 'url' | 'description' | 'maxRunning') {
  return problem(400, message, { ok: false, outcome: 'refused', ...(field ? { field } : {}) });
}

/** A repo address the claiming host can clone, on one line; credentials stay out of AIHub. */
function repoUrl(value: unknown): string {
  const problem = repoUrlProblem(value);
  if (problem) throw refusedInput(problem, 'url');
  return (value as string).trim();
}

/** A repo description as entered: one line of at most descriptionChars characters, trimmed ('' for none). */
function repoDescription(value: unknown): string {
  const problem = repoDescriptionProblem(value);
  if (problem) throw refusedInput(problem, 'description');
  return (value as string).trim();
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
    const nameProblem = repoNameProblem(name);
    if (nameProblem || typeof name !== 'string') throw refusedInput(nameProblem ?? '', 'name');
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
  if (action === 'max-running') {
    if (keys !== 'action,maxRunning,profile,project') throw refusedInput('最大并发的请求无效。');
    const { project, maxRunning } = input;
    if (!isProject(project)) throw refusedInput('项目名称无效。');
    if (typeof maxRunning !== 'number' || !Number.isSafeInteger(maxRunning) || maxRunning < 1 || maxRunning > 1000) {
      throw refusedInput('最大并发须为 1–1000 的整数。', 'maxRunning');
    }
    return { action, profile, project, maxRunning };
  }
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
    case 'max-running':
      return { op: 'projects patch', run: ctx => projectsPatch(ctx, { project: input.project, maxRunning: input.maxRunning }) };
  }
}

/** The search text pf takes as its one argument: trimmed, without the leading dashes pf would read as a flag. */
function searchText(value: string | null): string {
  const text = (value ?? '').trim().replace(/^-+/, '').trim();
  if (!text || text.length > searchChars || controls.test(text)) throw problem(400, `请输入 1–${searchChars} 个字符的显示名。`);
  return text;
}

export function createProjects({ pf, cwd, registry: registryRead, builtin }: Accounts) {
  const writing = new Set<string>();
  /** One read of a Cell's AIHub: the answer's JSON, or pf's refusal. */
  const read = (op: string, profile: string, body: (ctx: OpContext) => Promise<Buffer | null>, timeoutMs = readTimeoutMs) =>
    settled(pf.hub(op, { profile, cwd }, async ctx => jsonOf(await body(ctx)), { timeoutMs }));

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

  async function hubProjects(profile: string, state: string, server: string | undefined): Promise<ProjectsHub> {
    const base = { profile, state, ...(server ? { server } : {}) };
    if (state !== 'serving' && state !== 'degraded') {
      return { ...base, canCreate: false, createBlock: projectsText.inactive, issue: { reason: 'inactive', error: projectsText.inactive } };
    }
    const [who, listed] = await Promise.all([whoami(profile), read('projects list', profile, ctx => projectsList(ctx, { showDeactivated: true }), listTimeoutMs)]);
    const unsupported = who.issue?.reason === 'unsupported';
    const block = createBlock(who.me, unsupported);
    const hub: ProjectsHub = { ...base, ...(who.me ? { me: who.me } : {}), canCreate: !block, ...(block ? { createBlock: block } : {}) };
    if (listed instanceof PfRefusal) {
      // An old AIHub refuses a non-admin's project list (AUTH-403): with no /api/v1/me either, it is old.
      // Transition: delete at the v0.3.0 release (see ProjectsIssue).
      const issue = unsupported ? who.issue! : issueOf('list', listed);
      return { ...hub, issue };
    }
    const items = record(listed)?.items;
    if (!Array.isArray(items)) return { ...hub, issue: who.issue ?? { reason: 'unavailable', error: '无法识别此 AIHub 返回的项目列表。' } };
    const projects = items.flatMap(raw => {
      const parsed = projectOf(raw, who.me);
      if (!parsed) return [];
      // An old AIHub is shown read-only: without whoami nothing can be derived. Transition: delete at the v0.3.0 release.
      return [unsupported ? { ...parsed.row, canManage: false } : parsed.row];
    }).sort(byStatusThenName);
    return { ...hub, projects, ...(who.issue ? { issue: who.issue } : {}) };
  }

  async function list(verify: Verify): Promise<Data> {
    const [listed, defaultHub] = await Promise.all([settled(registryRead()), builtin?.()]);
    verify();
    if (listed instanceof PfRefusal) {
      return { cells: [], unavailable: `${projectsText.registry}（${listed.detail}）` };
    }
    const registry = hubRows(listed);
    if (!registry) return { cells: [], unavailable: `${projectsText.registry}（返回结果无法识别）` };
    // pf's unset default Cell (no AIHub listens there) has no projects to show.
    const rows = registry.filter(({ profile }) => profile !== 'default' || defaultHub?.identity !== 'placeholder')
      .map(({ profile, state, row }) => ({ profile, state, server: serverAddress(row.server) }));
    // The built-in AIHub comes first; while it is not running nothing asks pf for its projects.
    const isBuiltin = (profile: string) => profile === 'default' && defaultHub?.identity === 'builtin';
    rows.sort((a, b) => Number(isBuiltin(b.profile)) - Number(isBuiltin(a.profile)));
    const hubs = await Promise.all(rows.map(async (row): Promise<ProjectsHub> => {
      if (!isBuiltin(row.profile)) return hubProjects(row.profile, row.state, row.server);
      const down = builtinDown[defaultHub!.state as AihubState];
      if (down) {
        return { profile: row.profile, state: row.state, ...(row.server ? { server: row.server } : {}), builtin: true,
          canCreate: false, createBlock: down, issue: { reason: 'stopped', error: down } };
      }
      return { ...await hubProjects(row.profile, row.state, row.server), builtin: true };
    }));
    verify();
    return { cells: hubs };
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
    if (!answer || answer.project.name !== project) throw problem(502, '无法识别此 AIHub 返回的项目。');
    return answer;
  }

  async function search(profile: string, text: string, verify: Verify): Promise<Data> {
    const result = await read('users search', profile, ctx => usersSearch(ctx, { text }));
    verify();
    if (result instanceof PfRefusal) throw failure('search', result);
    const doc = record(result);
    if (!Array.isArray(doc?.items)) throw problem(502, '无法识别此 AIHub 返回的用户列表。');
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
   * The `projects patch` that makes one repo change: the list as AIHub holds it now (another client's change since the
   * page read it stays, every description as written), with the one entry added, changed or removed. An existing entry is
   * the one of its name at the address the page showed. Every refusal here precedes the write.
   */
  async function repoPatch(input: RepoWrite, verify: Verify): Promise<ProjectWrite> {
    const got = await read('projects get', input.profile, ctx => projectsGet(ctx, { project: input.project }));
    verify();
    if (got instanceof PfRefusal) throw failure('detail', got);
    const doc = record(got);
    if (doc?.name !== input.project) throw problem(502, '无法识别此 AIHub 返回的项目。');
    const { held, block } = reposOf(doc.repos);
    if (block) throw problem(409, block);
    let next: HeldRepo[];
    if (input.action === 'repo-add') {
      if (held.some(repo => repo.name === input.name)) throw problem(409, `此项目已有名为「${input.name}」的仓库。`, { field: 'name' });
      next = [...held, { name: input.name, url: input.url, ...(input.description ? { description: input.description } : {}) }];
    } else {
      const named = held.filter(repo => repo.name === input.name);
      if (!named.length) throw problem(409, `仓库「${input.name}」已不在此项目中，请刷新后重试。`);
      const at = named.filter(repo => repo.url === input.was);
      if (!at.length) throw problem(409, `仓库「${input.name}」的地址已被他人修改，请刷新后重试。`);
      if (at.length > 1) throw problem(409, `此项目有多个名称和地址都相同的仓库「${input.name}」，无法确定要修改哪一个。`);
      const [target] = at;
      if (input.action === 'repo-remove') next = held.filter(repo => repo !== target);
      else {
        const { url, description } = input;
        if (description && shown(target.description) !== description.was) {
          throw problem(409, `仓库「${input.name}」的说明已被他人修改，请刷新后重试。`);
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
    if (writing.has(input.profile)) throw problem(409, projectsText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      const call = isRepoWrite(input) ? await repoPatch(input, verify) : writeCall(input);
      // whoami runs beside the write: it changes nothing, and the answer derives the page's rights from it.
      const [result, who] = await Promise.all([read(call.op, input.profile, call.run, writeTimeoutMs), whoami(input.profile)]);
      try { verify(); } catch (error) {
        if (!(error instanceof PfError)) throw error;
        throw new PfError(error.code, error.detail, new GoRawJSON(JSON.stringify({
          ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: wroteNothing(result) ? 'refused' : 'unknown',
        })));
      }
      if (result instanceof PfRefusal) throw failure(input.action, result);
      const answer = detailOf(input.profile, result, who);
      // pf wrote; a detail that cannot be derived only makes the page read again.
      return { ok: true, ...(answer ? { detail: answer } : {}) };
    } finally { writing.delete(input.profile); }
  }

  return {
    list: (_p: Principal, input: ReadInput, _signal: AbortSignal) => list(input.verify),
    detail(_p: Principal, input: ReadInput & { project: string | null }, _signal: AbortSignal) {
      const profile = profileOf(input);
      if (!isProject(input.project)) throw problem(400, '项目名称无效。');
      return detail(profile, input.project, input.verify);
    },
    search: (_p: Principal, input: ReadInput & { q: string | null }, _signal: AbortSignal) =>
      search(profileOf(input), searchText(input.q), input.verify),
    write: (_p: Principal, input: Change, _signal: AbortSignal) => write(writeInput(input.body), input.verify),
  };
}
