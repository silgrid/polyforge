import { createHash } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/shared';
import { LiveReply } from '../../workstation/service/live-reply.ts';
import { createButler } from './butler-fixture.mjs';

const password = 'fixture-secret';
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
const seeds = [
  { id: 'seed-pi', harness: 'pi', name: 'Pi 历史', context: [user('历史提问'), assistant('Pi 历史回答')] },
  { id: 'seed-claude', harness: 'claude', name: 'Claude 历史', context: [user('Claude 历史问题'), assistant('Claude 历史回答')] },
  { id: 'seed-unknown', harness: 'other', name: '未知会话', context: [assistant('未知引擎历史')] },
];
const baseRows = structuredClone(seeds);

// Workspaces (wave2 C): the workstation root, its registration, pf's mappings per Cell and the
// directories on its disk the add dialog lists. `reset({ workspaces })` overrides any part of it.
const workspaceRoot = '/fixture';
function fixtureWorkspaces(options = {}) {
  return {
    native: options.native === true,
    aliases: options.aliases ?? {},
    list: structuredClone(options.list ?? [{ path: '/fixture/work', name: 'work', bindings: [] }]),
    unregistered: structuredClone(options.unregistered ?? []),
    cells: structuredClone(options.cells ?? [{ profile: 'default', state: 'serving', configHash: 'sha-1' }]),
    unavailable: options.unavailable,
    // PF_STATION_WORKSPACE_HOST: where the root lives on the machine that runs the workstation (null: not named).
    hostRoot: options.hostRoot ?? null,
    // Plain directories under the root (registered paths and every ancestor are directories too).
    directories: new Set(options.directories ?? ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/readonly']),
    readonly: new Set(options.readonly ?? ['/fixture/readonly']),
    // Project candidates per Cell; `{ reason }` answers candidates: null.
    candidates: options.candidates ?? { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] },
    // Projects that pass `pf projects get`.
    known: new Set(options.known ?? ['polyforge', 'sandbox', 'docs']),
    // Cells whose mapping write pf refuses when a workspace is added (the add answers bindingErrors).
    bindingFailures: options.bindingFailures ?? [],
    // The next N pf init runs fail with this text.
    initFailures: options.initFailures ?? 0,
    initError: options.initError ?? 'pf: init: open /fixture/x/AGENTS.md: permission denied',
    // Deleted workspaces `{ path, name }`: their sessions are read-only history (workspaces.ts deletedAt).
    deleted: structuredClone(options.deleted ?? []),
    // Why a workspace cannot be deleted now, by path (the plan's blockers: a work item, a live capsule, a running session).
    deleteBlockers: options.deleteBlockers ?? {},
    // The next binding writes pf refuses, each `{ error, code? }` answered 409 once (PUT /api/workspaces/binding).
    bindRefusals: structuredClone(options.bindRefusals ?? []),
  };
}
const insideOf = (path, parent) => path === parent || path.startsWith(`${parent}/`);

// 设置 → Polyforge → 项目 (workstation/service/projects.ts): each Cell's AIHub as the host answers it after pf's
// `whoami`, `projects list|get|create|patch --repos-json`, `projects members add|set-role|remove` and `users search`. AIHub's
// rules hold: an admin or the project's maintainer manages members and repos, only humans are searched, a human with an
// unscoped key creates and becomes maintainer, and no write leaves a project that had a maintainer without one.
// `reset({ projects })` takes `{ users, cells }`; a cell is `{ profile, state, server, me, old?, scope?, projects: [{ name,
// description?, status?, members: [[userId, role]], repos?: [{ name, url, description? }] }] }`, `old` an AIHub without
// project management.
const projectUsers = [
  { id: 'usr_me', name: '张三', type: 'human', admin: false }, { id: 'usr_li', name: '李四', type: 'human' },
  { id: 'usr_li2', name: '李四', type: 'human' }, { id: 'usr_wang', name: '王五', type: 'human' },
  { id: 'usr_zhao', name: '赵六', type: 'human' }, { id: 'usr_bot', name: 'build-bot', type: 'machine' },
  { id: 'usr_root', name: '管理员', type: 'human', admin: true },
];
const projectCells = [{ profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_me', projects: [
  { name: 'polyforge', description: '主仓库', members: [['usr_me', 'maintainer'], ['usr_li', 'writer'], ['usr_bot', 'writer']],
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' }] },
  { name: 'workbench', members: [['usr_wang', 'maintainer'], ['usr_me', 'writer'], ['usr_zhao', 'viewer']],
    repos: [{ name: 'workbench', url: 'git@git.example.test:team/workbench.git' }] },
] }];
const projectText = {
  unsupported: 'AIHub 版本过旧，不支持项目管理。', lastMaintainer: '项目至少要保留一名维护者。',
  manage: '只有项目维护者或管理员能管理成员。', inactive: '此 AIHub 当前未运行，无法读取项目。',
  manageRepos: '只有项目维护者或管理员能管理仓库。',
  repoUnwritable: '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。',
};
// pf trims a name and an address and refuses a blank one: such a list is shown read-only (reposBlock).
const reposUnwritable = repos => repos.some(({ name, url }) => !name.trim() || !url.trim() || name !== name.trim() || url !== url.trim());

// The host's built-in AIHub (workstation/service/host-aihub.ts, GET/POST /api/host/aihub). `reset({ aihub })` takes
// `{ view, refuse?, slow?, settings? }`: `view` the route's answer as it starts (supported, identity, enabled, state, …);
// `refuse` `{ <action>? }` each `{ code, running?, pending? }` answered 409 once; dev.31's restore, delete and purge
// (their keys matched as the route matches them) move the store into quarantine (an aside answered with the view),
// empty the snapshots, or drop the named quarantine entries; `slow` a start answers 202 and runs
// until /__fixture/aihub `{ settle: true }`. Without `aihub` the route answers 404, as a host before it. `settings` (any
// reset) answers GET /api/settings as the station's settings read (cells, canAddCells, issues); without it, a host with
// no AIHub yet (`{ cells: [] }`).
const aihubAdmin = { userId: 'usr_owner', displayName: '张三', login: 'zhang' };
const aihubText = {
  'aihub-busy': (body) => `内置 AIHub 还有 ${body.running ?? 0} 个运行中、${body.pending ?? 0} 个待办的工单，停止会打断它们。请等它们结束后再停止。`,
  'aihub-default-cell-taken': () => '默认连接已指向另一个 AIHub，请先把它改成命名 AIHub，再启动内置 AIHub。',
};
function createAihub(options, settings) {
  const view = options && { snapshots: [], dataPath: null, enabled: false, state: 'disabled', supported: true, ...structuredClone(options.view ?? {}) };
  const refuse = structuredClone(options?.refuse ?? {});
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  // The default Cell follows the hub: it becomes the built-in AIHub at its first start, serving while it runs.
  const follow = () => {
    const cell = settings?.cells?.find(row => row.id === 'default');
    if (!cell || !view) return;
    if (view.state === 'running' || view.state === 'starting' || view.state === 'stopped') cell.identity = 'builtin';
    cell.state = view.state === 'running' ? 'serving' : 'degraded';
  };
  function settle() {
    if (!view) return;
    delete view.pending;
    Object.assign(view, { enabled: true, state: 'running', identity: 'builtin', admin: view.admin ?? aihubAdmin });
    follow();
  }
  function route(request, response, method, input) {
    if (!view) return send(response, { error: 'Not found.' }, 404);
    if (method === 'GET') return send(response, view);
    if (method !== 'POST') return send(response, { error: 'Method not allowed.' }, 405);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return send(response, { error: 'Workstation Origin required.', ok: false, outcome: 'refused' }, 403);
    const action = input?.action;
    const keys = Object.keys(input ?? {}).sort().join(',');
    const valid = (['start', 'stop', 'delete'].includes(action) && keys === 'action') ||
      (action === 'restore' && keys === 'action,snapshot' && typeof input.snapshot === 'string') ||
      (action === 'purge' && keys === 'action,names' && Array.isArray(input.names) && input.names.length > 0);
    if (!valid) return send(response, { error: 'Expected action start, stop, delete, restore or purge.', ok: false, outcome: 'refused' }, 400);
    if (view.pending) return send(response, { error: '内置 AIHub 正在启动，请等它结束。', code: 'operation-in-progress' }, 409);
    if (action === 'start' && view.identity === 'foreign') refuse.start ??= { code: 'aihub-default-cell-taken' };
    const refusal = refuse[action];
    if (refusal) {
      delete refuse[action];
      return send(response, { error: aihubText[refusal.code]?.(refusal) ?? `内置 AIHub 未能${action === 'start' ? '启动' : '停止'}（${refusal.code}）。`,
        ...refusal }, 409);
    }
    delete view.refused;
    if (action === 'restore' || action === 'delete') {
      const aside = action === 'restore' ? `20261205T010203Z-before-${input.snapshot}` : '20261205T010204Z-deleted';
      view.quarantine = [...view.quarantine ?? [], { name: aside, createdAt: '2026-12-05T01:02:03Z' }];
      if (action === 'delete') view.snapshots = [];
      return send(response, { ...view, aside });
    }
    if (action === 'purge') {
      view.quarantine = (view.quarantine ?? []).filter(item => !input.names.includes(item.name));
      if (!view.quarantine.length) delete view.quarantine;
      return send(response, view);
    }
    if (action === 'stop') {
      Object.assign(view, { enabled: false, state: 'stopped' });
      follow();
      return send(response, view);
    }
    if (options.slow) {
      Object.assign(view, { pending: 'start', enabled: true, state: 'starting' });
      return send(response, view, 202);
    }
    settle();
    return send(response, view);
  }
  return { route, settle, running: () => view?.state === 'running' && !view.pending, view: () => view };
}

// 设置 → 常规 → 对外访问 (the station's GET/POST /api/host/remote). `reset({ remote })` takes `{ view, refuse? }`: `view` the
// route's answer as it starts (state, enabled, hostname, allowTailnet, …); `refuse` `{ <action>: { code, error?, detail? } }`
// each answered 409 once. A POST moves the view one step, as the route does: enable installs (no `installed`), starts
// (a kept login) or waits for the login; cancel and disable turn it off keeping the login, logout also forgets it;
// relogin waits for a login; update installs the latest; access sets allowTailnet. POST /__fixture/remote `{ view }`
// merges into the view (null drops a field), as the host's own progress would; GET answers `{ view, posts }`. Without
// `remote` the route answers 404, as a host before it.
const remoteLoginUrl = 'https://login.tailscale.com/a/1f2e3d4c5b6a';
const remoteActions = new Set(['enable', 'disable', 'logout', 'relogin', 'cancel', 'update', 'access']);
const remoteHostname = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function createRemote(options) {
  const view = options && { state: 'off', enabled: false, hostname: 'polyforge', allowTailnet: false, ...structuredClone(options.view ?? {}) };
  const refuse = structuredClone(options?.refuse ?? {});
  const posts = [];
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  const drop = (...fields) => { for (const field of fields) delete view[field]; };
  const downloading = kind => ({ kind, step: 'download', version: view.latest ?? '1.104.7', download: { received: 12_582_912, total: 41_386_551 }, elapsedMs: 2000 });
  function route(request, response, method, input) {
    if (!view) return send(response, { error: 'Not found.' }, 404);
    if (method === 'GET') return send(response, view);
    if (method !== 'POST') return send(response, { error: 'Method not allowed.' }, 405);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return send(response, { error: 'Workstation Origin required.', ok: false, outcome: 'refused' }, 403);
    const action = input?.action;
    if (!remoteActions.has(action)) return send(response, { error: 'Expected a 对外访问 action.' }, 400);
    posts.push(structuredClone(input));
    const refusal = refuse[action];
    if (refusal) {
      delete refuse[action];
      return send(response, { error: `对外访问未能完成（${refusal.code}）。`, ...refusal }, 409);
    }
    if (view.state === 'unsupported') return send(response, { error: 'Not supervised.', code: view.reason ?? 'not-supervised' }, 409);
    if (action === 'enable') {
      if (!remoteHostname.test(input.hostname ?? '')) return send(response, { error: 'Invalid hostname.', code: 'tailscale-hostname-invalid' }, 400);
      drop('job', 'authUrl', 'reason', 'detail');
      Object.assign(view, { enabled: true, hostname: input.hostname });
      if (!view.installed) Object.assign(view, { state: 'installing', job: downloading('install') });
      else if (view.login) view.state = 'starting';
      else Object.assign(view, { state: 'waiting-login', authUrl: remoteLoginUrl });
    } else if (action === 'disable' || action === 'cancel' || action === 'logout') {
      drop('job', 'authUrl', 'adminUrl', 'reason', 'detail');
      if (action === 'logout') drop('login', 'address', 'keyExpiry');
      Object.assign(view, { enabled: false, state: 'off' });
    } else if (action === 'relogin') {
      drop('reason', 'detail');
      Object.assign(view, { state: 'waiting-login', authUrl: remoteLoginUrl });
    } else if (action === 'update') {
      Object.assign(view, { state: 'installing', job: downloading('update') });
    } else view.allowTailnet = input.allowTailnet === true;
    return send(response, view);
  }
  function patch(input) {
    for (const [field, value] of Object.entries(input?.view ?? {})) {
      if (value === null) delete view[field];
      else view[field] = structuredClone(value);
    }
  }
  return { route, patch, read: () => ({ view, posts }) };
}

// `created(profile, name)`: a project created in the built-in AIHub's Cell, so the workspace routes (another fake of
// the same pf) can read and bind it as pf would.
function createProjectsHub(options = {}, aihub, created) {
  const users = structuredClone(options.users ?? projectUsers);
  const cells = structuredClone(options.cells ?? projectCells).map(cell => ({ ...cell, projects: (cell.projects ?? []).map(project => ({
    id: `prj_${project.name}`, description: '', status: 'active', repos: [], ...project,
    members: project.members.map(([id, role]) => ({ id, role })) })) }));
  let failure; // the next write's refusal, set through /__fixture/projects
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  const user = id => users.find(row => row.id === id);
  const meOf = cell => {
    const row = user(cell.me);
    return { id: row.id, displayName: row.name, kind: row.type, admin: Boolean(row.admin), ...(cell.scope ? { projectScope: cell.scope } : {}) };
  };
  const roleOf = (cell, project) => project.members.find(member => member.id === cell.me)?.role ?? null;
  const manages = (cell, project) => !cell.old && (meOf(cell).admin && (!cell.scope || cell.scope === project.id) || roleOf(cell, project) === 'maintainer');
  const visible = cell => cell.projects.filter(project => (!cell.scope || cell.scope === project.id) && (meOf(cell).admin || roleOf(cell, project)));
  const row = (cell, project) => ({ id: project.id, name: project.name, status: project.status,
    ...(project.description ? { description: project.description } : {}), myRole: cell.old ? null : roleOf(cell, project),
    memberCount: project.members.length, canManage: manages(cell, project) });
  const unsupported = { reason: 'unsupported', error: projectText.unsupported, code: 'HTTP-404', detail: 'HTTP-404: 404 page not found' };
  const detail = (cell, project) => ({ profile: cell.profile, project: row(cell, project), members: project.members.map(member => ({
    id: member.id, displayName: cell.old ? member.id : user(member.id)?.name ?? member.id, kind: cell.old ? 'unknown' : user(member.id)?.type ?? 'human',
    role: member.role, me: !cell.old && member.id === cell.me })), repos: structuredClone(project.repos),
    ...(reposUnwritable(project.repos) ? { reposBlock: projectText.repoUnwritable } : {}),
    ...(cell.old ? { issue: unsupported } : {}) });
  const refuse = (response, status, error, extra = {}) => send(response, { error, ...extra, ok: false, outcome: 'refused' }, status);

  function list() {
    // The built-in AIHub (`builtin: true`) comes first; while it is not running pf is not asked (projects.ts).
    const ordered = [...cells].sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
    return { cells: ordered.map(cell => {
      const base = { profile: cell.profile, state: cell.state, ...(cell.server ? { server: cell.server } : {}), ...(cell.builtin ? { builtin: true } : {}) };
      if (cell.builtin && !aihub?.running()) {
        const down = aihub?.view()?.state === 'starting' || aihub?.view()?.pending ? '内置 AIHub 正在启动，就绪后可管理项目。' : '内置 AIHub 已停止，启动后可管理项目。';
        return { ...base, canCreate: false, createBlock: down, issue: { reason: 'stopped', error: down } };
      }
      if (cell.state !== 'serving' && cell.state !== 'degraded') {
        return { ...base, canCreate: false, createBlock: projectText.inactive, issue: { reason: 'inactive', error: projectText.inactive } };
      }
      if (cell.old) {
        const admin = user(cell.me).admin;
        return { ...base, canCreate: false, createBlock: projectText.unsupported, issue: unsupported,
          ...(admin ? { projects: cell.projects.map(project => row(cell, project)) } : {}) };
      }
      const me = meOf(cell);
      const block = me.kind === 'machine' ? '机器账号不能新建项目。' : cell.scope ? '此 AIHub 连接的密钥只限一个项目，不能新建项目。' : undefined;
      const projects = visible(cell).map(project => row(cell, project))
        .sort((a, b) => a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1);
      return { ...base, me, canCreate: !block, ...(block ? { createBlock: block } : {}), projects };
    }) };
  }

  function route(request, response, method, pathname, searchParams, input) {
    const cell = cells.find(item => item.profile === (method === 'POST' ? input?.profile : searchParams.get('profile')));
    if (pathname === '/api/settings/projects' && method === 'GET') return send(response, list());
    if (pathname === '/api/settings/projects/detail' && method === 'GET') {
      const project = cell && (cell.old && user(cell.me).admin ? cell.projects : visible(cell)).find(item => item.name === searchParams.get('project'));
      if (!project) return send(response, { error: '项目不存在，或你已不是该项目的成员。', code: 'CORE-404', detail: 'CORE-404: project not found' }, 404);
      return send(response, detail(cell, project));
    }
    if (pathname === '/api/settings/projects/users' && method === 'GET') {
      if (!cell) return send(response, { error: '请指定有效的 AIHub。' }, 400);
      if (cell.old) return send(response, { error: projectText.unsupported, unsupported: true }, 501);
      if (!meOf(cell).admin && !cell.projects.some(project => roleOf(cell, project) === 'maintainer')) {
        return send(response, { error: '只有项目维护者或管理员能搜索用户。', code: 'AUTH-403' }, 403);
      }
      const q = (searchParams.get('q') ?? '').trim().replace(/^-+/, '').trim().toLowerCase();
      if (!q) return send(response, { error: '请输入 1–64 个字符的显示名。' }, 400);
      const found = users.filter(row => row.type === 'human' && row.name.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return send(response, { users: found.slice(0, 20).map(row => ({ id: row.id, displayName: row.name })), total: found.length });
    }
    if (pathname !== '/api/settings/projects' || method !== 'POST') return send(response, { error: 'Unsupported fixture projects endpoint' }, 404);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return refuse(response, 403, '请求须来自本主机页面。');
    if (!cell) return refuse(response, 400, '请指定有效的 AIHub。');
    if (failure) {
      const { status, ...body } = failure;
      failure = undefined;
      return refuse(response, status, body.error, body);
    }
    if (input.action === 'create') {
      if (cell.old || !cell.me || meOf(cell).kind === 'machine' || cell.scope) {
        return refuse(response, 403, '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。', { code: 'AUTH-403' });
      }
      if (!newProjectName.test(input.name ?? '')) return refuse(response, 400, '项目名只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。');
      if (cell.projects.some(project => project.name === input.name)) {
        return refuse(response, 409, '项目名已被占用，请换一个名称。', { code: 'CORE-409', detail: `CORE-409: project ${input.name} already exists` });
      }
      const project = { id: `prj_${input.name}`, name: input.name, description: input.description ?? '', status: 'active',
        members: [{ id: cell.me, role: 'maintainer' }], repos: [] };
      cell.projects.push(project);
      if (cell.builtin) created?.(cell.profile, project.name);
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    const project = visible(cell).find(item => item.name === input.project);
    if (!project) return refuse(response, 404, '项目或用户不存在，请刷新后重试。', { code: 'CORE-404' });
    if (input.action?.startsWith('repo-')) return repoWrite(response, cell, project, input);
    if (!manages(cell, project)) return refuse(response, 403, projectText.manage, { code: 'AUTH-403', detail: 'AUTH-403: managing members needs the project maintainer role or admin' });
    if (!user(input.user)) return refuse(response, 404, '项目或用户不存在，请刷新后重试。', { code: 'CORE-404' });
    const members = structuredClone(project.members);
    const existing = members.find(member => member.id === input.user);
    if (input.action === 'member-add' || input.action === 'member-role') {
      if (input.action === 'member-role' && !existing) return refuse(response, 409, '该用户已不是此项目的成员，请刷新后重试。');
      if (existing) existing.role = input.role;
      else members.push({ id: input.user, role: input.role });
    } else if (input.action === 'member-remove') members.splice(members.indexOf(existing), existing ? 1 : 0);
    else return refuse(response, 400, '不支持的项目操作。');
    const maintainers = rows => rows.filter(member => member.role === 'maintainer').length;
    if (maintainers(project.members) > 0 && maintainers(members) === 0) {
      return refuse(response, 409, projectText.lastMaintainer, { code: 'CORE-409', reason: 'LAST_MAINTAINER',
        detail: `CORE-409: project "${project.name}" would be left without a maintainer: make another member maintainer first` });
    }
    project.members = members;
    return send(response, { ok: true, detail: detail(cell, project) });
  }

  /**
   * A repo change as the host makes it: its input rules, then pf's read of the list and the whole list written back
   * (`--repos-json`, descriptions kept). An existing repo is the one of its name at the address the page showed (`was`); a
   * description change names the description the page showed (`wasDescription`).
   */
  function repoWrite(response, cell, project, input) {
    const describes = input.action !== 'repo-remove' && input.description !== undefined;
    const problems = {
      name: input.action === 'repo-add' ? repoNameProblem(input.name) : undefined,
      url: input.action === 'repo-add' || (input.action === 'repo-edit' && !describes) ? repoUrlProblem(input.url) : undefined,
      description: describes ? repoDescriptionProblem(input.description) : undefined,
    };
    const field = Object.keys(problems).find(key => problems[key]);
    if (field) return refuse(response, 400, problems[field], { field });
    if (!manages(cell, project)) return refuse(response, 403, projectText.manageRepos, { code: 'AUTH-403', detail: 'AUTH-403: project patch requires admin or project maintainer' });
    if (reposUnwritable(project.repos)) return refuse(response, 409, projectText.repoUnwritable);
    const description = describes ? input.description.trim() : undefined;
    if (input.action === 'repo-add') {
      if (project.repos.some(repo => repo.name === input.name)) return refuse(response, 409, `此项目已有名为「${input.name}」的仓库。`, { field: 'name' });
      project.repos.push({ name: input.name, url: input.url.trim(), ...(description ? { description } : {}) });
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    const named = project.repos.filter(repo => repo.name === input.name);
    if (!named.length) return refuse(response, 409, `仓库「${input.name}」已不在此项目中，请刷新后重试。`);
    const at = named.filter(repo => repo.url === input.was);
    if (!at.length) return refuse(response, 409, `仓库「${input.name}」的地址已被他人修改，请刷新后重试。`);
    if (at.length > 1) return refuse(response, 409, `此项目有多个名称和地址都相同的仓库「${input.name}」，无法确定要修改哪一个。`);
    const [target] = at;
    if (input.action === 'repo-remove') project.repos = project.repos.filter(repo => repo !== target);
    else if (input.action !== 'repo-edit') return refuse(response, 400, '不支持的项目操作。');
    else if (describes && (target.description ?? '') !== input.wasDescription) {
      return refuse(response, 409, `仓库「${input.name}」的说明已被他人修改，请刷新后重试。`);
    } else {
      const text = describes ? description : target.description;
      project.repos = project.repos.map(repo => repo === target
        ? { name: repo.name, url: describes ? repo.url : input.url.trim(), ...(text ? { description: text } : {}) } : repo);
    }
    return send(response, { ok: true, detail: detail(cell, project) });
  }

  /**
   * 设置 › AIHub › 用户 (workstation/service/users.ts): who each Cell's key is (`pf whoami`), an admin's list of the
   * AIHub's users (`pf users list`), a new user (`pf users create`) and a key issued to one (`pf api-keys create`).
   * The users are this hub's, shared by every Cell; a key is counted on its user and its plaintext answered once.
   */
  let keySerial = 0;
  function usersRoute(request, response, method, pathname, searchParams, input) {
    const userRow = row => ({ id: row.id, displayName: row.name, ...(row.email ? { email: row.email } : {}), kind: row.type,
      role: row.admin ? 'admin' : 'writer', keys: row.keys ?? 0 });
    if (pathname === '/api/settings/users' && method === 'GET') {
      return send(response, { cells: cells.filter(cell => cell.state === 'serving' || cell.state === 'degraded').map(cell => ({
        profile: cell.profile, ...(cell.server ? { server: cell.server } : {}), ...(cell.builtin ? { builtin: true } : {}),
        ...(cell.old ? { issue: unsupported } : { me: meOf(cell) }) })) });
    }
    const cell = cells.find(item => item.profile === (method === 'POST' ? input?.profile : searchParams.get('profile')));
    const admin = cell && !cell.old && meOf(cell).admin;
    const notAdmin = { error: '只有 AIHub 管理员能管理用户。', code: 'AUTH-403', detail: 'AUTH-403: admin role required' };
    if (pathname === '/api/settings/users/list' && method === 'GET') {
      if (!cell) return send(response, { error: '请指定有效的 AIHub。' }, 400);
      if (!admin) return send(response, notAdmin, 403);
      return send(response, { users: users.map(userRow), total: users.length });
    }
    if (pathname !== '/api/settings/users' || method !== 'POST') return send(response, { error: 'Unsupported fixture users endpoint' }, 404);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return refuse(response, 403, '请求须来自本主机页面。');
    if (!cell) return refuse(response, 400, '请指定有效的 AIHub。');
    if (!admin) return refuse(response, 403, notAdmin.error, notAdmin);
    if (failure) {
      const { status, ...body } = failure;
      failure = undefined;
      return refuse(response, status, body.error, body);
    }
    if (input.action === 'create') {
      const name = typeof input.displayName === 'string' ? input.displayName.trim() : '';
      if (!name || (input.kind === 'human' && !input.email)) return refuse(response, 400, '人类用户须填写显示名和邮箱。', { code: 'CORE-400' });
      const row = { id: `usr_new${users.length}`, name, type: input.kind === 'machine' ? 'machine' : 'human', admin: input.role === 'admin',
        ...(input.email ? { email: input.email } : {}), keys: 0 };
      users.push(row);
      return send(response, { ok: true, user: userRow(row) });
    }
    if (input.action === 'key') {
      const row = user(input.user);
      if (!row) return refuse(response, 404, '用户不存在，请刷新后重试。', { code: 'CORE-404' });
      row.keys = (row.keys ?? 0) + 1;
      keySerial += 1;
      return send(response, { ok: true, key: { id: `key_${keySerial}`, name: '', plain: `pf_fixture_secret_${keySerial}` } });
    }
    return refuse(response, 400, '不支持的用户操作。');
  }

  /**
   * Changes AIHub behind the page's back: `{ profile, project, members }` replaces a project's members, `{ profile, project,
   * repos }` its repos; `{ fail }` refuses the next write.
   */
  function mutate(input) {
    if (input.fail) failure = input.fail;
    const project = cells.find(cell => cell.profile === input.profile)?.projects.find(item => item.name === input.project);
    if (project && input.members) project.members = input.members.map(([id, role]) => ({ id, role }));
    if (project && input.repos) project.repos = structuredClone(input.repos);
  }
  return { route, usersRoute, mutate };
}

// 数据迁移 (workstation/service/import-v02-upload.ts): `reset({ migration })` takes `{ kit?: null | {url, sha256, size},
// dropped?: { <workspace path>: [package names] }, noHarness? }`. GET /api/import-v02/kit answers the published export
// skill (null: none) and the contract; POST /api/import-v02/import takes the one package dropped into the workspace's
// v02-import/ (none or several refused with the service's codes and sentences) and opens the import conversation as the
// host does. POST /__fixture/migration `{ dropped }` replaces what lies in the workspaces' v02-import/ (the owner copied a
// package there); GET answers the requests the routes took.
const migrationSha = '3e43dcb3'.repeat(8);
function createMigration(options = {}, spaces, startSession) {
  const kit = options.kit === null ? null
    : { url: `https://polyforge.silgrid.ai/export-v02/${migrationSha}.tar`, sha256: migrationSha, size: 107_520, ...(options.kit ?? {}) };
  let dropped = structuredClone(options.dropped ?? {});
  const requests = [];
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  function route(response, method, pathname, input) {
    if (pathname !== '/api/import-v02/kit' && pathname !== '/api/import-v02/import') return false;
    requests.push({ method, path: pathname, body: input ?? null });
    if (pathname === '/api/import-v02/kit') {
      if (method !== 'GET') return send(response, { error: 'Method not allowed.' }, 405);
      return send(response, { contract: 'pf-v02-export/2', kit });
    }
    if (method !== 'POST') return send(response, { error: 'Method not allowed.' }, 405);
    const workspace = spaces.list.find(item => item.path === input?.workspace);
    if (!workspace) return send(response, { error: '工作空间未登记。', code: 'workspace-missing' }, 404);
    const names = dropped[workspace.path] ?? [];
    if (!names.length) return send(response, { error: 'v02-import/ 里没有数据包：请把导出的 .tar.gz 放进去再点「导入」。', code: 'no-package' }, 409);
    if (names.length > 1) {
      return send(response, { error: `v02-import/ 里有 ${names.length} 个数据包（${names.join('、')}），请只留要导入的那一个。`, code: 'several-packages',
        packages: names }, 409);
    }
    const importId = createHash('sha256').update(names[0]).digest('hex');
    const pkg8 = importId.slice(0, 8);
    dropped[workspace.path] = [];
    const landed = { importId, dir: `v02-import/${pkg8}`, importJson: `v02-import/${pkg8}/import.json`,
      package: { path: `v02-import/${pkg8}/package/${names[0]}`, name: names[0], size: 2_048, sha256: importId } };
    if (options.noHarness) return send(response, { import: landed, duplicate: false, session: { error: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。' } });
    const title = `导入 v0.2 数据 · ${pkg8}`;
    return send(response, { import: landed, duplicate: false, session: { id: startSession(workspace.path, title, pkg8), title, harness: 'pi' } });
  }
  function control(input) {
    if (input?.dropped) dropped = structuredClone(input.dropped);
  }
  return { route, control, read: () => ({ requests: structuredClone(requests) }) };
}

/**
 * The renderer as the Playwright web server built it (playwright.config.ts CLIENT_FIXTURE_ASSETS), for a spec's own
 * fixture server: built once per run, before any spec, so no spec's hook builds it again.
 */
export function fixtureAssets() {
  const assets = process.env.CLIENT_FIXTURE_ASSETS;
  if (!assets) throw new Error('CLIENT_FIXTURE_ASSETS is not set: run the spec through playwright.config.ts, whose web server builds the renderer');
  return assets;
}

export function createFixture({ tls, assets } = {}) {
  const makeServer = tls ? listener => httpsServer(tls, listener) : httpServer;
  let projectsHub; // 设置 → 项目 (createProjectsHub)
  let aihub, settingsRead; // the built-in AIHub (createAihub, when a test gives it) and GET /api/settings
  let remote; // 设置 → 常规 → 对外访问 (createRemote)
  let migration; // 数据迁移 (createMigration)
  let rows, streams, calls, next, reject, eventFailures, offline, losePrompt, loseAnswer, startFails, lagEcho;
  let butler, job, jobMode, harnesses, harnessRegistry, clientState, spaces, stationIssue, deleteRefusals, background, detachable;
  let workItemPage; // rows a page of the work-item list (`workItemPage`, default 50)
  // 调试 (GET /api/workstation/debug): `reset({ debug })` takes `{ absent: true }` (404, a host before it),
  // `{ dropSelf: true }` (the page's own stream missing from the answer) or `{ holds }` (host holds over the quiet ones;
  // `writes.oldestAgeMs` gives the oldest write's age on the route /api/agent/:id).
  let debugOptions;
  // 主机资源 (GET /api/workstation/resources, workstation/service/host-resources.ts): `reset({ resources })` takes
  // 'linux' (the default: the container's own limits), 'mac' (none on the container: the virtual machine's, `kernel`),
  // 'none' (nothing readable) or 'absent' (404, a host before it). Its running counters grow with each read. A read with
  // `?window=` adds the history of a host started `resourcesUptimeMs` ago (default 8 hours).
  let resourcesLayout, resourcesReads, resourcesUsage, resourcesStartedAt;
  // The first frame's `mine` on every page stream (`reset({ loginStreams })`, the host's count of the login's streams
  // that the HTTP/1.1 hint reads); none by default, as a host before it.
  let loginStreams;
  let previewPorts; // 端口's list (GET /api/preview/ports, workstation/service/preview.ts): `previewPorts`, none by default
  // Ports whose dev server does not answer: the host's 502 page with its pf-preview-error marker (`previewDown`, PORTS);
  // ports the host refuses (`previewDenied`: another user's, the host's own): its 403 page. A port in neither and not in
  // previewPorts is the host's 404 page, as nothing listens there.
  let previewDown;
  let previewDenied;
  // The host's preview origin the port list names (`previewOrigin`), where a 网页 tab loads; null by default.
  let previewOrigin;
  // The history's pictures (workstation/service/history-images.ts): `<session>:<sha256>` → its type and bytes, kept from
  // a prompt's images; `reset({ historyImages: [{ session, mimeType, data }] })` seeds more (a tool result's).
  let historyImages;
  const keepImage = (session, { mimeType, data }) => {
    const bytes = Buffer.from(data, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    historyImages.set(`${session}:${sha256}`, { mimeType, bytes });
    return { type: 'image', sha256, mimeType, size: bytes.length };
  };
  function reset(options = {}) {
    for (const page of streams?.values() ?? []) page.response.end();
    eventFailures = 0;
    offline = false;
    streams = new Map();
    calls = [];
    const fixtureRows = options.empty ? [] : structuredClone(baseRows);
    rows = new Map(fixtureRows.map(row => [row.id, { ...row, cwd: '/fixture/work', running: false }]));
    // Extra listed sessions `{ id, name, cwd, harness? (pi), modified? }`, and last-activity times of the seeds. A row with
    // `message` instead of `name` is unnamed: the list names it by that first message, as the host does.
    for (const { message, ...row } of options.sessions ?? []) rows.set(row.id, { harness: 'pi', ...row, context: [user(message ?? row.name)], running: false });
    for (const [id, modified] of Object.entries(options.modified ?? {})) if (rows.has(id)) rows.get(id).modified = modified;
    // The sidebar's marks (workstation/service/station.ts): each row's latest message time (`lastMessageAt`, two hours
    // ago unless given; a row whose messages grew since the last list read gets the read's time), how far it was seen
    // (`seenAt`, up to its latest message unless given) and `archived` ids.
    const earlier = Date.now() - 2 * 3_600_000;
    for (const row of rows.values()) {
      row.lastMessageAt = options.lastMessageAt?.[row.id] ?? earlier;
      row.counted = row.context.length;
      row.seenAt = options.seenAt?.[row.id] ?? row.lastMessageAt;
      row.archived = (options.archived ?? []).includes(row.id);
    }
    spaces = fixtureWorkspaces(options.workspaces);
    settingsRead = structuredClone(options.settings ?? { cells: [] });
    aihub = createAihub(options.aihub, settingsRead);
    remote = createRemote(options.remote);
    // An import starts its conversation as the host does: a session in the workspace, listed with its first message.
    migration = createMigration(options.migration, spaces, (cwd, title, pkg8) => {
      const id = `fixture-${++next}`;
      const now = Date.now();
      rows.set(id, { id, harness: 'pi', name: title, cwd, context: [user(`用 import-v02 skill 导入 v02-import/${pkg8}/import.json`)], running: false,
        lastMessageAt: now, counted: 1, seenAt: now, archived: false });
      return id;
    });
    projectsHub = createProjectsHub(options.projects, aihub, (profile, name) => {
      spaces.known.add(name);
      if (Array.isArray(spaces.candidates[profile])) spaces.candidates[profile].push({ name });
    });
    // The workstation's failed start precondition, as GET /api/sessions reports it.
    stationIssue = options.stationIssue;
    loginStreams = options.loginStreams;
    historyImages = new Map();
    for (const image of options.historyImages ?? []) keepImage(image.session, image);
    if (options.pagination && rows.has('seed-pi')) rows.get('seed-pi').older = [user('更早的 Pi 记录')];
    // Context usage the lease reports for seed-pi, and a native time on its first prompt.
    if (options.usage && rows.has('seed-pi')) rows.get('seed-pi').contextUsage = options.usage;
    // The statistics that lease reports next to it, as `usageStats`.
    if (options.usageStats && rows.has('seed-pi')) rows.get('seed-pi').usageStats = options.usageStats;
    if (options.timestamp && rows.has('seed-pi')) rows.get('seed-pi').context[0].timestamp = options.timestamp;
    next = 0;
    // Each harness's install (GET/POST /api/harnesses), the only source of whether Claude Code can run. Without
    // `harnesses`, Pi is installed and Claude Code is as `claude` says (default true; `unknown`: the read fails).
    const claude = options.claude ?? true;
    harnesses = options.harnesses || claude !== 'unknown' ? new Map(['pi', 'claude'].map(id => {
      const initial = options.harnesses ? options.harnesses[id] : id === 'pi' || claude === true ? 'ready' : 'missing';
      return [id, typeof initial === 'object' ? { id, ...initial } : { id, state: initial ?? 'missing' }];
    })) : undefined;
    // The host's npm registry for the harnesses (GET/POST /api/harnesses `registry`): npmmirror unless a test says.
    harnessRegistry = options.harnessRegistry ?? { choice: 'npmmirror', url: 'https://registry.npmmirror.com/' };
    reject = options.reject ?? false;
    // How many session deletes the workstation refuses before it accepts one (DELETE /api/sessions/<id>).
    deleteRefusals = options.deleteRefusals ?? 0;
    // Pi background work by `<session>:<taskId>` (`/__fixture/background`): its task, log and sub-agent session.
    background = new Map();
    // Claude sub-agents' moves to the background by `<session>:<agentId>` (`/__fixture/detach`): a refusal, or the events
    // the move reports.
    detachable = new Map();
    // The page's saved UI state, like the workstation's client-state.json; `clientState` seeds it.
    clientState = structuredClone(options.clientState ?? {});
    losePrompt = options.losePrompt ?? false;
    loseAnswer = options.loseAnswer ?? false;
    // The next prompt's runtime fails to start (host.ts dispatch): the host takes the prompt and runs the turn, echoes
    // nothing, and ends it with the run error at /__fixture/start-failed.
    startFails = options.startFails ?? false;
    // The page's stream runs behind the history (a proxy buffering it): a prompt's or steer's user message is in the
    // history at once, its live echo held until /__fixture/lag-flush.
    lagEcho = options.lagEcho ?? false;
    // 运行态's butlers and run details (test/butler-fixture.mjs); without the option the host has no butler rows.
    butler = options.butler ? createButler(options.butler === true ? {} : options.butler, rows) : undefined;
    jobMode = options.jobMode;
    job = jobMode && {
      wi: 'wi_fixture1', slug: 'polyforge#999', profile: 'public', status: 'running',
    };
    workItemPage = options.workItemPage ?? 50;
    debugOptions = options.debug ?? {};
    resourcesLayout = options.resources ?? 'linux';
    resourcesReads = 0;
    resourcesUsage = 0;
    resourcesStartedAt = Date.now() - (options.resourcesUptimeMs ?? 8 * 3_600_000);
    previewPorts = options.previewPorts ?? [];
    previewDown = new Set(options.previewDown ?? []);
    previewDenied = new Set(options.previewDenied ?? []);
    previewOrigin = options.previewOrigin ?? null;
  }
  reset();

  const json = (response, value, status = 200, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(value));
  };
  const event = (response, value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
  function loseResponse(response) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"success":');
    setTimeout(() => response.destroy(), 25);
  }
  // Page event streams (GET /api/stream), like the workstation's event-stream.ts: id → { response, channels }, a
  // channel being { session } for a watch or { terminal } for a terminal. A session's events go to every channel watching it.
  const watchers = id => [...streams.values()].flatMap(page => [...page.channels]
    .filter(([, channel]) => channel.session === id).map(([name]) => ({ page, name })));
  // The last /__fixture/pace run: whether its events all went out, and when each did.
  let paced;
  // `row.reply`: the reply streaming in the session, followed as the workstation's host follows it (live-reply.ts), so
  // that a watch joining while it streams gets what the host sends one: its start, with the text so far.
  const emit = (id, value) => {
    const row = rows.get(id);
    // Like the host (host.ts stamp): a message it recorded names its history row (positions here, as the reads give them).
    const at = value?.type === 'message_end' && value.message && !value.message.entryId ? row?.context.lastIndexOf(value.message) ?? -1 : -1;
    if (at >= 0) value = { ...value, message: { ...value.message, entryId: `entry-${at}` } };
    if (row && value && typeof value === 'object') row.reply = LiveReply.follow(row.reply, value);
    for (const { page, name } of watchers(id)) event(page.response, { channel: name, event: value });
  };
  let pageSerial = 0;
  // The host's resources as host-resources.ts answers them, for `resourcesLayout`; each read moves the counters on.
  function hostResources() {
    const n = ++resourcesReads;
    const now = Date.now();
    const gib = 2 ** 30;
    if (resourcesLayout === 'none') {
      return { version: 1, now, cpu: { limitCores: null, limitSource: null, usageUsec: null, throttledUsec: null, throttledPeriods: null },
        memory: { limitBytes: null, limitSource: null, currentBytes: null, anonBytes: null, kernelBytes: null, fileBytes: null, oomKills: null },
        network: null, io: null, disks: [] };
    }
    const mac = resourcesLayout === 'mac';
    // About 1.2 cores busy, a wave on top; the network and the disks a few hundred KiB/s.
    resourcesUsage += Math.round(5e6 * (1.2 + 0.6 * Math.sin(n / 2)));
    return {
      version: 1, now,
      cpu: { limitCores: mac ? 4 : 2.8, limitSource: mac ? 'kernel' : 'cgroup', usageUsec: resourcesUsage,
        throttledUsec: mac ? 0 : n * 1200, throttledPeriods: mac ? 0 : n },
      memory: { limitBytes: mac ? 8 * gib : 6 * gib, limitSource: mac ? 'kernel' : 'cgroup', currentBytes: Math.round(3.4 * gib),
        anonBytes: Math.round(2.1 * gib), kernelBytes: Math.round(0.2 * gib), fileBytes: Math.round(1.1 * gib), oomKills: mac ? 0 : 1 },
      network: { rxBytes: n * 1_500_000, txBytes: n * 400_000 + (n % 3) * 200_000, interfaces: mac ? ['eth0'] : ['eth0', 'tailscale0'] },
      io: { readBytes: n * 900_000, writeBytes: n * 2_100_000 },
      disks: [
        { mount: '/', also: [], fs: 'overlay', totalBytes: 250 * gib, usedBytes: 92 * gib, availableBytes: 145 * gib },
        { mount: '/data', also: ['/root/.pi'], fs: 'ext4', totalBytes: 1000 * gib, usedBytes: 610 * gib, availableBytes: 340 * gib },
        ...(mac ? [] : [{ mount: '/mnt/backup', also: [], fs: 'nfs4', unreadable: true }]),
      ],
    };
  }

  // The host sampler's history (host-resource-history.ts) for a window ending at `now`: 1-minute averages older than the
  // last hour, 5 s points within it, nothing before the host started; waves on the time so each window looks different.
  function resourcesHistory(window, now) {
    const span = { '5m': 300_000, '10m': 600_000, '15m': 900_000, '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000 }[window];
    const from = Math.max(now - span, resourcesStartedAt);
    const point = (at, seconds) => {
      const wave = Math.sin(at / 600_000) + 0.4 * Math.sin(at / 47_000);
      return { at, seconds, cpuCores: Math.round((1.2 + 0.6 * wave) * 1000) / 1000, rxPerSec: Math.round(300_000 + 120_000 * wave),
        txPerSec: Math.round(80_000 + 40_000 * Math.cos(at / 900_000)), readPerSec: Math.round(180_000 + 90_000 * wave),
        writePerSec: Math.round(420_000 - 150_000 * wave) };
    };
    const fineFrom = now - 3_600_000;
    const points = [];
    for (let at = Math.ceil(from / 60_000) * 60_000 + 60_000; at <= fineFrom; at += 60_000) points.push(point(at, 60));
    for (let at = now - 715 * 5_000; at <= now; at += 5_000) if (at - 5_000 >= from) points.push(point(at, 5));
    return { span: window, since: resourcesStartedAt, points };
  }

  // The host's 调试 snapshot (workstation/service/debug-snapshot.ts) from this fixture's streams, all of one login, and
  // its sessions running or watched.
  function debugSnapshot(self) {
    const now = Date.now();
    const mine = [...streams].filter(([id]) => !(debugOptions.dropSelf && id === self)).map(([id, page]) => {
      const channels = [...page.channels.values()];
      const watches = channels.filter(channel => channel.session).length;
      return { self: id === self, openedAt: page.openedAt, lastWriteAt: now, watches, terminals: channels.length - watches, queuedBytes: 0 };
    });
    const running = [...streams.values()].flatMap(page => [...page.channels.values()].filter(channel => channel.terminal)).length;
    const idle = { dispatching: false, delivering: false, controlling: false, forking: false };
    const sessions = [...rows.values()].filter(row => (row.harness === 'pi' || row.harness === 'claude') && (row.running || watchers(row.id).length))
      .map(row => ({ id: row.id, harness: row.harness, kind: 'chat', runtime: row.running ? 'ready' : 'none', runtimeSince: row.running ? now - 1_000 : null,
        starts: row.running ? 1 : 0, turn: row.running ? 'running' : 'idle', turnSince: row.running ? now - 1_000 : null, abortRequested: false, queued: 0,
        tools: 0, awaitingInput: row.dialog ? 1 : 0, background: 0, watchers: watchers(row.id).length, busy: idle,
        runtimeBusy: Boolean(row.running), locked: Boolean(row.running || row.dialog), journal: { head: 0, kept: 0, bytes: 0 },
        lastEvent: null, lastExit: null }));
    const { writes = { count: 0 }, ...flags } = debugOptions.holds ?? {};
    const holds = { writes: { count: writes.count, oldest: writes.oldestAgeMs === undefined ? null : { route: '/api/agent/:id', since: now - writes.oldestAgeMs } },
      harnesses: false, terminals: running > 0, claudeAccount: false, github: false, remote: false, containers: false,
      systemPackages: false, rebuild: false, ...flags };
    return { version: 2, now, service: { startedAt: now - 3_600_000, maintenance: false }, holds,
      streams: { max: 64, heartbeatMs: 2_000, maxQueuedBytes: 4 * 1024 * 1024, total: mine.length, others: 0, opened: pageSerial, refused: 0, cut: 0, mine },
      terminals: { running, detached: 0, max: 8 }, sessions: { rows: sessions, omitted: 0 } };
  }
  function streamRoute(response, method, pathname, input) {
    // Every page's terminals, as the workstation counts them and closes them all before an update.
    if (pathname === '/api/workstation/terminals' && (method === 'GET' || method === 'DELETE')) {
      const terminals = [...streams.values()].flatMap(page => [...page.channels]
        .filter(([, channel]) => channel.terminal).map(([name]) => ({ page, name })));
      if (method === 'GET') return json(response, { running: terminals.length }) ?? true;
      for (const { page, name } of terminals) {
        page.channels.delete(name);
        event(page.response, { channel: name, event: { type: 'exit', code: null, reason: 'update' } });
        event(page.response, { channel: name, end: true });
      }
      return json(response, { ok: true, closed: terminals.length }) ?? true;
    }
    if (pathname === '/api/stream' && method === 'GET') {
      const id = `page-${++pageSerial}`;
      streams.set(id, { response, channels: new Map(), openedAt: Date.now() });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      // The host's heartbeat (workstation/service/event-stream.ts heartbeatMs): a quiet spec keeps its stream.
      const beat = setInterval(() => { if (!response.writableEnded) event(response, { type: 'heartbeat' }); }, 2_000);
      beat.unref();
      response.on('close', () => { clearInterval(beat); streams.delete(id); });
      event(response, { type: 'stream', id, ...(loginStreams !== undefined && { mine: loginStreams }) });
      return true;
    }
    const [, id, action] = /^\/api\/stream\/([\w-]+)\/(watch|shell|close)$/.exec(pathname) ?? [];
    if (!action || method !== 'POST') return false;
    const page = streams.get(id);
    if (!page) return json(response, { error: 'Event stream not found.' }, 404) ?? true;
    const name = input?.channel;
    const send = value => event(page.response, { channel: name, event: value });
    const refuse = (status, error) => json(response, { error }, status) ?? true;
    if (action === 'close') {
      page.channels.delete(name);
      return json(response, { ok: true }) ?? true;
    }
    if (action === 'watch') {
      if (eventFailures > 0) {
        eventFailures--;
        return refuse(503, 'Fixture stream unavailable');
      }
      const row = rows.get(input?.session);
      if (!row) return refuse(404, 'Session not found.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.session).length >= 4) return refuse(429, 'An event stream watches at most 4 sessions.');
      page.channels.set(name, { session: row.id });
      send({ type: 'connected', sessionId: row.id, isStreaming: row.running });
      if (row.dialog) send(row.dialog);
      for (const [slot, item] of background) {
        if (slot.startsWith(`${row.id}:`) && item.task.status === 'running') send({ type: 'background_task', ...item.task });
      }
      if (row.running && row.reply) send(row.reply.start());
      return json(response, { ok: true }) ?? true;
    }
    // A fake terminal: a prompt naming its directory (HOME, `~`, without a session; else the session's, or its folder
    // `path`), then its input echoed. A stream runs at most 4.
    const base64 = text => Buffer.from(text).toString('base64');
    if (input?.type === 'open') {
      const row = input.session === undefined ? undefined : rows.get(input.session);
      if (input.session !== undefined && !row) return refuse(404, 'Session not found.');
      if (input.path !== undefined && (!row || typeof input.path !== 'string')) return refuse(400, 'Expected a folder relative to the session directory.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.terminal).length >= 4) return refuse(429, '每个页面最多运行 4 个终端。');
      page.channels.set(name, { terminal: row?.id ?? 'home' });
      send({ type: 'ready' });
      send({ type: 'output', data: base64(`${row ? row.cwd + (input.path ? `/${input.path}` : '') : '~'} $ `) });
      return json(response, { ok: true }) ?? true;
    }
    if (!page.channels.get(name)?.terminal) return refuse(404, 'Terminal not found.');
    if (input.type === 'input') send({ type: 'output', data: base64(String(input.data).replaceAll('\r', '\r\n')) });
    return json(response, { ok: true }) ?? true;
  }
  function end(row, aborted = false) {
    if (row.dialog) emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
    row.dialog = undefined;
    row.running = row.awaiting = false;
    row.selfStarted = false;
    emit(row.id, { type: 'agent_end' });
    emit(row.id, { type: 'agent_settled', aborted });
    emit(row.id, { type: 'prompt_done', aborted });
  }

  const matchSpace = cwd => spaces.list.filter(item => insideOf(cwd, item.path)).sort((a, b) => b.path.length - a.path.length)[0]?.path;
  // Like the workstation (workspaces.ts deletedAt): outside every registered workspace, the deleted one cwd lay in.
  const deletedAt = cwd => matchSpace(cwd) ? undefined
    : spaces.deleted.filter(item => insideOf(cwd, item.path)).sort((a, b) => b.path.length - a.path.length)[0]?.name;
  const disabledAt = cwd => Boolean(spaces.list.find(item => item.path === matchSpace(cwd))?.disabled);
  function index() {
    // The built-in AIHub's Cell carries the hub's state (workspaces.ts asks host-aihub.ts).
    const hub = aihub.view();
    const cells = spaces.cells.map(cell => cell.builtin && hub ? { ...cell, builtin: hub.pending ? 'starting' : hub.state } : cell);
    return { root: workspaceRoot, hostRoot: spaces.hostRoot, workspaces: spaces.list, unregistered: spaces.unregistered, cells,
      ...(spaces.unavailable ? { unavailable: spaces.unavailable } : {}) };
  }
  function init(profile) {
    if (spaces.initFailures > 0) {
      spaces.initFailures--;
      return { ok: false, profile, error: spaces.initError };
    }
    return { ok: true, profile, notesFile: 'AGENTS.md', memoryPolicy: profile ? 'inserted' : 'unmapped' };
  }
  // Like the workstation (workspaces.ts conflictsOf): the projects Cell `profile` maps to a directory other than `path`.
  function conflictsOf(path, profile, projects) {
    return [...spaces.list.flatMap(item => item.bindings.map(row => ({ ...row, path: item.path, name: item.name }))),
      ...spaces.unregistered.map(row => ({ ...row, name: null }))]
      .filter(row => row.profile === profile && row.path !== path)
      .flatMap(row => row.projects.filter(project => projects.includes(project)).map(project => ({ profile, project, path: row.path, name: row.name })));
  }
  const conflictText = ({ profile, project, path, name }) => `项目 ${project} 已绑定到工作空间 ${name ?? path}（AIHub ${profile}）。`;
  // The workspace routes of wave2-plan-v2 §2, on fixture state.
  function workspaceRoute(request, response, method, pathname, searchParams, input) {
    // A directory exists when it, or one below it, is listed or registered.
    const known = path => [...spaces.directories, ...spaces.list.map(item => item.path)].some(item => insideOf(item, path));
    const registered = path => spaces.list.find(item => item.path === path);
    // Like the workstation (workspaces.ts folders): registered workspaces and pf mappings below a folder keep it out.
    const keyed = () => [...spaces.list, ...spaces.unregistered].map(item => item.path);
    if (pathname === '/api/workspaces' && method === 'GET') return json(response, index());
    if (spaces.native && (pathname === '/api/workspaces/delete' || pathname === '/api/workspaces/folders' ||
        (pathname === '/api/workspaces' && method === 'POST'))) return json(response, { error: 'Not found.' }, 404);
    if (spaces.native && ['/api/workspaces/register', '/api/workspaces/deregister'].includes(pathname) && method === 'POST') {
      const origin = `${tls ? 'https' : 'http'}://${request.headers.host}`;
      if (origin !== request.headers.origin) return json(response, { error: '请求来源不被允许。' }, 403);
      if (searchParams.size || Object.keys(input ?? {}).join(',') !== 'path') return json(response, { error: '需要 path。' }, 400);
      const { path } = input;
      if (pathname.endsWith('/register')) {
        const real = spaces.aliases[path] ?? path;
        if (!known(real)) return json(response, { error: '目录不存在或无法确认。' }, 409);
        if (registered(real)) return json(response, { error: '目录已登记。' }, 409);
        const bindings = spaces.unregistered.filter(row => row.path === real).map(({ profile, projects }) => ({ profile, projects }));
        spaces.unregistered = spaces.unregistered.filter(row => row.path !== real);
        const workspace = { path: real, name: real.split('/').at(-1), bindings };
        spaces.list.push(workspace);
        spaces.deleted = spaces.deleted.filter(row => row.path !== real);
        return json(response, { workspace });
      }
      const workspace = registered(path);
      if (!workspace) return json(response, { error: '未登记的工作空间。' }, 404);
      const blockers = spaces.deleteBlockers[path] ?? [];
      if (blockers.length) return json(response, { error: blockers.join('\n'), blockers }, 409);
      spaces.list = spaces.list.filter(item => item !== workspace);
      spaces.unregistered.push(...workspace.bindings.map(binding => ({ path, ...binding })));
      spaces.deleted.push({ path, name: workspace.name });
      const sessions = [...rows.values()].filter(row => insideOf(row.cwd, path)).length;
      return json(response, { deregistered: true, sessions });
    }
    if (pathname === '/api/workspaces/folders' && method === 'GET') {
      const names = [...new Set([...spaces.directories, ...spaces.list.map(item => item.path)]
        .filter(item => item.startsWith(`${workspaceRoot}/`)).map(item => item.slice(workspaceRoot.length + 1).split('/')[0]))]
        .filter(name => !name.startsWith('.') && !registered(`${workspaceRoot}/${name}`)).sort();
      return json(response, { truncated: false, folders: names.map(name => {
        const path = `${workspaceRoot}/${name}`;
        return { name, state: keyed().some(other => other !== path && insideOf(other, path)) ? 'contains' : spaces.readonly.has(path) ? 'readonly' : 'free' };
      }) });
    }
    if (pathname === '/api/workspaces' && method === 'POST') {
      // Like the workstation (workspaces.ts add): every check comes first and a refusal changes nothing.
      const { name, create, bindings } = input ?? {};
      if (Object.keys(input ?? {}).sort().join(',') !== 'bindings,create,name' || typeof create !== 'boolean' || !Array.isArray(bindings)) {
        return json(response, { error: '需要 name、create 与 bindings。' }, 400);
      }
      if (typeof name !== 'string' || !name.trim() || name.length > 64 || name.startsWith('.') || /["/\\\p{Cc}]/u.test(name)) {
        return json(response, { error: '名称须为 1–64 个字符，不含斜杠、反斜杠、引号或控制字符，也不能以 . 开头。' }, 400);
      }
      const path = `${workspaceRoot}/${name}`;
      if (create && known(path)) return json(response, { error: '已存在同名文件夹或文件。' }, 409);
      if (!create && !known(path)) return json(response, { error: '文件夹不存在。' }, 409);
      if (!create && spaces.readonly.has(path)) return json(response, { error: '主机对该文件夹没有写权限。' }, 403);
      if (registered(path)) return json(response, { error: '该文件夹已登记为工作空间。' }, 409);
      if (spaces.list.some(item => insideOf(item.path, path))) return json(response, { error: '工作空间不能与已登记的工作空间互相嵌套。' }, 409);
      if (spaces.unregistered.some(item => item.path !== path && insideOf(item.path, path))) {
        return json(response, { error: '工作空间不能与 AIHub 已映射的目录互相嵌套。' }, 409);
      }
      const problems = bindings.flatMap(({ profile, projects }) => {
        const cell = spaces.cells.find(item => item.profile === profile);
        if (cell?.state !== 'serving' && cell?.state !== 'degraded') return [`AIHub ${profile} 当前不可写。`];
        if (cell.unreadable) return [`当前无法读取 AIHub ${profile} 的配置。`];
        const missing = projects.filter(project => !spaces.known.has(project));
        // Like pf: a project maps to one directory per Cell.
        return [...conflictsOf(path, profile, projects).map(conflictText),
          ...missing.length ? [`无法通过 AIHub ${profile} 读取项目 ${missing.join('、')}。`] : []];
      });
      if (problems.length) return json(response, { error: [...problems, '未做任何更改。'].join('\n') }, 422);
      if (create) spaces.directories.add(path);
      const mapped = spaces.unregistered.filter(item => item.path === path).map(({ profile, projects }) => ({ profile, projects }));
      spaces.unregistered = spaces.unregistered.filter(item => item.path !== path);
      const failed = bindings.filter(item => spaces.bindingFailures.includes(item.profile));
      const written = bindings.filter(item => !failed.includes(item)).map(({ profile, projects }) => ({ profile, projects }));
      for (const { profile } of written) {
        const cell = spaces.cells.find(item => item.profile === profile);
        cell.configHash = `${cell.configHash}+`;
      }
      const workspace = { path, name, bindings: [...mapped.filter(item => !written.some(row => row.profile === item.profile)), ...written] };
      spaces.list.push(workspace);
      const profiles = workspace.bindings.map(item => item.profile);
      return json(response, { workspace, init: profiles.length ? profiles.map(init) : [init(null)], ...(failed.length ? { bindingErrors:
        failed.map(({ profile }) => ({ profile, error: `config ${profile}: [workspace."${path}"] refused by fixture`, code: 'CORE-400' })) } : {}) });
    }
    if (pathname === '/api/workspaces' && method === 'PATCH') {
      const workspace = registered(input?.path);
      if (!workspace) return json(response, { error: 'Workspace not found.' }, 404);
      // 停用 / 启用: the registry only.
      if (typeof input.disabled === 'boolean') {
        if (input.disabled) workspace.disabled = true;
        else delete workspace.disabled;
        return json(response, index());
      }
      if (typeof input.name !== 'string' || !input.name.trim()) return json(response, { error: 'Invalid name.' }, 400);
      workspace.name = input.name;
      return json(response, index());
    }
    // Like the workstation (workspaces.ts planDelete / hardDelete).
    if (pathname === '/api/workspaces/delete') {
      const path = method === 'GET' ? searchParams.get('path') : input?.path;
      const workspace = registered(path);
      if (!workspace) return json(response, { error: '未登记的工作空间。' }, 404);
      const bindings = workspace.bindings.map(({ profile, projects }) => ({ profile, projects }));
      const expect = Object.fromEntries(bindings.map(({ profile }) => [profile, spaces.cells.find(cell => cell.profile === profile)?.configHash]));
      const blockers = spaces.deleteBlockers[workspace.path] ?? [];
      const sessions = [...rows.values()].filter(row => insideOf(row.cwd, workspace.path)).length;
      if (method === 'GET') return json(response, { path: workspace.path, name: workspace.name, bindings, expect, sessions, capsules: 0, blockers });
      if (method !== 'POST') return json(response, { error: 'Method not allowed.' }, 405);
      if (input.confirmName !== workspace.name) return json(response, { error: '输入的名称与工作空间名称不一致，未删除。' }, 400);
      if (blockers.length) return json(response, { error: blockers.join('\n'), blockers }, 409);
      for (const { profile } of bindings) {
        const cell = spaces.cells.find(item => item.profile === profile);
        if (input.expect?.[profile] !== cell.configHash) return json(response, { error: `AIHub ${profile} 的配置已变，请刷新后重试。`, code: 'CORE-409' }, 409);
        cell.configHash = `${cell.configHash}+`;
      }
      spaces.list = spaces.list.filter(item => item !== workspace);
      for (const dir of [...spaces.directories]) if (insideOf(dir, workspace.path)) spaces.directories.delete(dir);
      spaces.deleted = [...spaces.deleted.filter(item => item.path !== workspace.path), { path: workspace.path, name: workspace.name }];
      return json(response, { deleted: true, sessions });
    }
    if (pathname === '/api/workspaces/init' && method === 'POST') {
      if (!registered(input?.path)) return json(response, { error: 'Workspace not found.' }, 404);
      return json(response, { init: init(input.profile ?? null) });
    }
    if (pathname === '/api/workspaces/projects' && method === 'GET') {
      const profile = searchParams.get('profile');
      if (!spaces.cells.some(cell => cell.profile === profile)) return json(response, { error: 'Unknown Cell.' }, 400);
      const candidates = spaces.candidates[profile];
      return json(response, Array.isArray(candidates) ? { candidates } : { candidates: null, reason: candidates?.reason ?? 'unavailable' });
    }
    if (pathname === '/api/workspaces/binding' && method === 'PUT') {
      const { path, profile, projects, expectHash, release = [] } = input ?? {};
      const workspace = registered(path);
      const cell = spaces.cells.find(item => item.profile === profile);
      if (!workspace || !cell) return json(response, { error: 'Workspace or Cell not found.' }, 404);
      // Like the workstation: a project the Cell maps elsewhere is refused unless the request releases that directory.
      const conflicts = conflictsOf(path, profile, projects);
      const held = conflicts.filter(item => !release.includes(item.path));
      if (held.length) return json(response, { error: held.map(conflictText).join('\n'), conflicts: held }, 409);
      const checks = projects.map(name => ({ name, ok: spaces.known.has(name) }));
      if (checks.some(item => !item.ok)) return json(response, { error: 'AIHub 中找不到部分项目。', projects: checks }, 422);
      if (expectHash !== cell.configHash) {
        return json(response, { error: 'config: the config file changed since it was read (CORE-409)', code: 'CORE-409', source: 'pf' }, 409);
      }
      const refused = spaces.bindRefusals.shift();
      if (refused) return json(response, { ...refused, source: 'pf' }, 409);
      // Each released directory gives the projects up first (a Cell may end up with no mapping: unbound).
      for (const at of new Set(conflicts.map(item => item.path))) {
        for (const owner of [registered(at), ...spaces.unregistered.filter(row => row.path === at)]) {
          if (!owner) continue;
          if (owner.bindings) {
            owner.bindings = owner.bindings.map(row => row.profile === profile ? { ...row, projects: row.projects.filter(name => !projects.includes(name)) } : row)
              .filter(row => row.projects.length);
          } else if (owner.profile === profile) owner.projects = owner.projects.filter(name => !projects.includes(name));
        }
        spaces.unregistered = spaces.unregistered.filter(row => row.projects.length);
      }
      cell.configHash = `${cell.configHash}+`;
      workspace.bindings = [...workspace.bindings.filter(item => item.profile !== profile), ...(projects.length ? [{ profile, projects }] : [])];
      return json(response, { workspace, init: projects.length ? init(profile) : null, configHash: cell.configHash });
    }
    return json(response, { error: 'Unsupported fixture workspace endpoint' }, 404);
  }

  return makeServer(async (request, response) => {
    try {
      const { pathname, searchParams, search } = new URL(request.url, 'http://localhost');
      const method = request.method;
      const input = ['POST', 'PATCH', 'PUT'].includes(method) ? JSON.parse((await Array.fromAsync(request)).join('') || 'null') : null;
      if (pathname === '/__fixture/reset' && method === 'POST') { reset(input ?? {}); return json(response, { ok: true }); }
      if (pathname === '/__fixture/trace' && method === 'GET') return json(response, calls);
      if (pathname === '/__fixture/butler' && method === 'GET') return json(response, butler?.writes() ?? []);
      // 端口: the ports, and a dev server's page under /preview/<port>/ (the host forwards it, preview.ts), or the host's
      // 502 page for a port in previewDown.
      if (pathname === '/api/preview/ports' && method === 'GET') return json(response, { ports: previewPorts, origin: previewOrigin });
      const preview = /^\/preview\/([1-9][0-9]*)\//.exec(pathname);
      if (preview && method === 'GET') {
        const port = Number(preview[1]);
        const hostPage = (status, title, line) => {
          response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
          return response.end(`<!doctype html><meta name="pf-preview-error" content="${status}"><title>x</title><h1>${title}</h1><p>${line}</p>`);
        };
        if (previewDenied.has(port)) return hostPage(403, `端口 ${port} 不能预览`, '它由另一个用户的进程监听；预览只转发与主机服务同一用户的进程。');
        if (!previewPorts.some(row => row.port === port)) return hostPage(404, `端口 ${port} 上没有服务在监听`, '把 base 设好再刷新本页。');
        if (previewDown.has(port)) return hostPage(502, `连不上端口 ${port} 上的服务`, '服务可能刚退出或正在重启。');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return response.end(`<!doctype html><title>dev server ${preview[1]}</title><h1>fixture preview ${pathname}</h1>`);
      }
      // The open page streams and their channels.
      if (pathname === '/__fixture/streams' && method === 'GET') {
        return json(response, [...streams.values()].map(page => Object.fromEntries(page.channels)));
      }
      if (pathname === '/__fixture/harness-finish' && method === 'POST') {
        const row = harnesses?.get(input?.harness);
        if (row?.updateStatus === 'updating') {
          row.state = 'ready';
          row.updateStatus = input.error ? 'failed' : row.version === input.version ? 'up-to-date' : 'updated';
          row.error = input.error;
          // `detail`: what the host reports beside the reason (harnesses.ts: the step, its error, npm's output).
          row.detail = input.detail;
          delete row.startedAt;
          if (!input.error) row.version = input.version;
          return json(response, { ok: true });
        }
        if (row?.state !== 'installing') return json(response, { error: 'Fixture harness is not installing' }, 409);
        row.state = input.error ? 'failed' : 'ready';
        row.error = input.error;
        row.detail = input.detail;
        delete row.startedAt;
        row.version = input.error ? undefined : '0.1.0-fixture';
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/release' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        // `reply`: the turn's last message (role, content, model), else the fixture's own answer; `entryId`: the row a
        // spec's routed history holds it under, which its live event names.
        const reply = { ...input.reply ?? assistant('流式回答完成'), ...(input.entryId ? { entryId: input.entryId } : {}) };
        row.context.push(reply);
        const text = reply.content.map(block => block.text ?? '').join('');
        emit(row.id, { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } });
        emit(row.id, { type: 'message_end', message: reply });
        end(row);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/prompt-rows' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row || !Array.isArray(input.rows)) return json(response, { error: 'Fixture session not found' }, 404);
        row.promptRows = [...input.rows];
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/lag-flush' && method === 'POST') {
        const row = rows.get(input?.id);
        for (const value of row?.lagged ?? []) emit(row.id, value);
        if (row) row.lagged = [];
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/start-failed' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        emit(row.id, { type: 'prompt_error', errorMessage: input.error ?? 'Runtime could not start.' });
        end(row, true);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/dialog' && method === 'POST') {
        const row = rows.get(input.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        row.awaiting = true;
        if (row.dialog) emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
        row.dialog = { type: 'extension_ui_request', ...input.dialog };
        emit(row.id, row.dialog);
        return json(response, { ok: true });
      }
      // `events` one after another, each `everyMs` after the last, timed here rather than by a spec's requests (whose own
      // timing a loaded machine stretches); answers at once and `{done}` from /__fixture/paced once the last went out.
      if (pathname === '/__fixture/pace' && method === 'POST') {
        if (!rows.has(input?.id) || !Array.isArray(input.events)) return json(response, { error: 'Fixture session not found' }, 404);
        const events = [...input.events];
        paced = { done: false, sentAt: [] };
        const run = paced;
        const timer = setInterval(() => {
          const next = events.shift();
          if (next) { emit(input.id, next); run.sentAt.push(Date.now()); }
          if (!events.length) { clearInterval(timer); run.done = true; }
        }, Number(input.everyMs) || 50);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/paced' && method === 'GET') return json(response, paced ?? { done: true, sentAt: [] });
      if (pathname === '/__fixture/emit' && method === 'POST') {
        if (!rows.has(input?.id)) return json(response, { error: 'Fixture session not found' }, 404);
        // Like the workstation's meta.json, the lease keeps the last reported usage and its statistics, whole.
        if (input.event?.type === 'context_usage') {
          const { usedTokens, contextWindow, stats } = input.event;
          rows.get(input.id).contextUsage = { usedTokens, contextWindow };
          rows.get(input.id).usageStats = stats;
        }
        // `history`: a row the host recorded with no live event of its own (a Pi wake-up's notice row), stored first; a
        // message_end with it is that row's live event.
        if (input.history) {
          rows.get(input.id).context.push(input.history);
          if (input.event?.type === 'message_end') input.event.message = input.history;
        }
        // A turn the host starts by itself (a wake-up) runs until /__fixture/release, as a prompt's does.
        if (input.event?.type === 'agent_start') {
          const row = rows.get(input.id);
          row.running = true;
          // A Claude turn with no prompt is one Claude started by itself: it takes no steer (claude.ts wake()).
          row.selfStarted = row.harness === 'claude';
        }
        emit(input.id, input.event);
        return json(response, { ok: true });
      }
      // A host-wide frame, like event-stream.ts's broadcast: every open page stream gets the body, outside any channel.
      if (pathname === '/__fixture/broadcast' && method === 'POST') {
        for (const page of streams.values()) event(page.response, input);
        return json(response, { ok: true, streams: streams.size });
      }
      // A watch that dies unseen: the session's channels stop getting its events, the page stream stays open and says
      // nothing (a phone back from sleep with no visibility change).
      if (pathname === '/__fixture/mute' && method === 'POST') {
        for (const { page, name } of watchers(input?.id)) page.channels.delete(name);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/drop' && method === 'POST') {
        eventFailures = input?.failures ?? 0;
        if (input?.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        // A dropped connection: every page stream watching the session ends, with all its channels.
        for (const { page } of watchers(input?.id)) page.response.end();
        return json(response, { ok: true });
      }
      // Seeds Pi background work: `task` (a background_task event's fields, emitted now), `log` (appended), `transcript`
      // (`{ subagentType, messages }` in the history's projection).
      if (pathname === '/__fixture/detach' && method === 'POST') {
        if (!rows.has(input?.id) || typeof input.agentId !== 'string') return json(response, { error: 'Fixture session not found' }, 404);
        detachable.set(`${input.id}:${input.agentId}`, { refuse: input.refuse, events: input.events });
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/background' && method === 'POST') {
        if (!rows.has(input?.id) || typeof input.task?.taskId !== 'string') return json(response, { error: 'Fixture task not found' }, 404);
        const slot = `${input.id}:${input.task.taskId}`;
        const item = background.get(slot) ?? { log: Buffer.alloc(0) };
        background.set(slot, { ...item, task: input.task, log: Buffer.concat([item.log, Buffer.from(input.log ?? '')]),
          ...(input.transcript ? { transcript: input.transcript } : {}),
          // SA4: an isolated sub-agent's worktree as the host reads it (`worktree`), and a removal it refuses (`worktreeRefusal`;
          // null withdraws it).
          ...(input.worktree ? { worktree: input.worktree } : {}), ...('worktreeRefusal' in input ? { worktreeRefusal: input.worktreeRefusal } : {}) });
        emit(input.id, { type: 'background_task', ...input.task });
        return json(response, { ok: true });
      }
      // A slow start of the built-in AIHub ends (`{ settle: true }`).
      // The host's own progress on 对外访问 (`{ view }` merged), and what the page asked of it.
      if (pathname === '/__fixture/remote' && method === 'POST') {
        remote?.patch(input);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/remote' && method === 'GET') return json(response, remote?.read() ?? null);
      if (pathname === '/__fixture/aihub' && method === 'POST') {
        if (input?.settle) aihub.settle();
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/projects' && method === 'POST') {
        projectsHub.mutate(input ?? {});
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/migration' && method === 'POST') { migration.control(input); return json(response, { ok: true }); }
      if (pathname === '/__fixture/migration' && method === 'GET') return json(response, migration.read());
      if (pathname === '/__fixture/outage' && method === 'POST') {
        offline = input.offline;
        if (input.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        return json(response, { ok: true });
      }
      if (pathname.startsWith('/api/')) {
        // The call trace records the workstation commands; saving UI state is not one of them.
        if (pathname !== '/api/client-state') calls.push({ method, pathname, type: input?.type, harness: input?.harness, action: input?.action,
          ...(pathname === '/api/host/aihub' && input?.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
          ...(pathname === '/api/host/aihub' && input?.names !== undefined ? { names: input.names } : {}),
          ...(input?.editOf !== undefined ? { editOf: input.editOf } : {}),
          ...(pathname.startsWith('/api/stream/') ? { session: input?.session, channel: input?.channel } : {}),
          ...(input?.type === 'extension_ui_response' ? { answer: input } : {}) });
        if (offline) return json(response, { error: 'Fixture workstation unavailable' }, 503);
        // The workstation's browser login (service/station.ts, auth.ts): only the session cookie authenticates.
        const auth = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
        if (pathname === '/api/version') return spaces.native ? json(response, { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' })
          : json(response, { error: 'Not found.' }, 404);
        if (pathname === '/api/web-auth') {
          // The token stays fixed (specs wrapping this fixture match it), so signing out only expires the cookie.
          const cookie = (value, age) => `pi_web_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${tls ? '; Secure' : ''}`;
          if (method === 'GET') return json(response, { enabled: true, authenticated: auth });
          if (method === 'DELETE') return json(response, { ok: true }, 200, { 'set-cookie': cookie('', 0) });
          if (method !== 'POST') return json(response, { error: 'Method not allowed.' }, 405);
          if (input?.password !== password) return json(response, { error: 'Incorrect workstation password.' }, 401);
          return json(response, { ok: true }, 200, { 'set-cookie': cookie('fixture.token', 43200) });
        }
        // As station.ts answers a lost login: from its login check, before any route ran (`accepted: false`), and on a
        // write in the write error contract.
        if (!auth) return json(response, { error: '主机登录已失效，请重新登录。', accepted: false,
          ...(method !== 'GET' && method !== 'HEAD' ? { ok: false, outcome: 'refused' } : {}) }, 401);
        if (pathname === '/api/workstation/debug') {
          if (debugOptions.absent) return json(response, { error: 'Not found.' }, 404);
          if (method !== 'GET') return json(response, { error: 'Method not allowed.' }, 405);
          return json(response, debugSnapshot(searchParams.get('stream')));
        }
        if (pathname === '/api/workstation/resources') {
          if (resourcesLayout === 'absent') return json(response, { error: 'Not found.' }, 404);
          if (method !== 'GET') return json(response, { error: 'Method not allowed.' }, 405);
          const window = searchParams.get('window');
          if ([...searchParams.keys()].some(key => key !== 'window') || (searchParams.has('window') &&
            !['5m', '10m', '15m', '1h', '6h', '24h'].includes(window))) return json(response, { error: 'Bad query.' }, 400);
          const read = hostResources();
          if (window === null) return json(response, read);
          return json(response, { ...read, history: resourcesHistory(window, read.now) });
        }
        if (pathname === '/api/client-state') {
          if (method === 'GET') return json(response, { state: clientState });
          if (method !== 'PATCH' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, { error: 'Invalid client state' }, 400);
          for (const [key, value] of Object.entries(input)) {
            if (value === null) delete clientState[key];
            else clientState[key] = value;
          }
          return json(response, { state: clientState });
        }
        if (pathname === '/api/harnesses') {
          if (!harnesses) return json(response, { error: 'No harness snapshot' }, 503);
          const snapshot = () => ({ harnesses: [...harnesses.values()], registry: harnessRegistry });
          if (method === 'GET') return json(response, snapshot());
          // `{registry}`: the host's npm registry, as harnesses.ts registryUrl takes it (https, no credentials, root with `/`).
          if (method === 'POST' && input && Object.hasOwn(input, 'registry')) {
            const named = { npmmirror: 'https://registry.npmmirror.com/', npmjs: 'https://registry.npmjs.org/' };
            let url = named[input.registry];
            if (!url) {
              try {
                const parsed = new URL(String(input.registry).trim());
                if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
                  parsed.search = parsed.hash = '';
                  parsed.pathname = parsed.pathname.replace(/\/*$/, '/');
                  url = parsed.href;
                }
              } catch { /* not an address */ }
            }
            if (!url) return json(response, { error: '请填写 https 开头的 npm 源地址（不含用户名和密码）。' }, 400);
            harnessRegistry = { choice: url === named.npmmirror ? 'npmmirror' : url === named.npmjs ? 'npmjs' : 'custom', url };
            return json(response, snapshot());
          }
          if (method === 'POST') {
            const row = harnesses.get(input?.harness);
            if (!row) return json(response, { error: 'Unknown fixture harness' }, 400);
            if (input.action === 'update') {
              if (row.state !== 'ready') return json(response, { error: 'Fixture harness is not ready' }, 409);
              row.state = 'installing';
              row.updateStatus = 'updating';
              row.startedAt = Date.now();
              delete row.error;
              return json(response, snapshot(), 202);
            }
            if (row.state === 'ready') return json(response, snapshot());
            row.state = 'installing';
            row.startedAt = Date.now();
            delete row.updateStatus;
            delete row.error;
            return json(response, snapshot(), 202);
          }
        }
        if (butler?.route(response, method, pathname, searchParams, input)) return;
        if (pathname === '/api/butler' && method === 'GET') return json(response, { rows: [], handoverThreshold: 600_000 });
        if (pathname === '/api/polyforge/cards' && method === 'GET') {
          return json(response, { pfPresent: true, cards: job ? [{ job, goal: '验证桌面工单栏', currentStep: 'build' }] : [] });
        }
        if (pathname === '/api/polyforge/running' && method === 'GET') {
          return json(response, { running: job?.status === 'running' ? 1 : 0 });
        }
        if (pathname === '/api/polyforge/watch' && method === 'GET') {
          if (searchParams.get('wi') !== job?.wi || searchParams.get('profile') !== job?.profile) return json(response, { status: null });
          return json(response, { status: {
            wi: job.wi, slug: job.slug, workflowStatus: 'running', currentStep: 'build',
            steps: [{ name: 'build', status: 'in_progress' }, { name: 'review', status: 'queued' }],
          } });
        }
        if (migration.route(response, method, pathname, input)) return;
        // 「⋯ → 导出」 (workstation/service/import-v02-upload.ts): the host opens the export conversation in the workspace.
        if (pathname === '/api/import-v02/export' && method === 'POST') {
          const workspace = spaces.list.find(item => item.path === input?.workspace);
          if (!workspace) return json(response, { ok: false, error: 'Workspace not found.' }, 404);
          const id = `fixture-${++next}`;
          const now = Date.now();
          const title = `导出数据 · ${workspace.name}`;
          rows.set(id, { id, harness: 'pi', name: title, cwd: workspace.path, context: [user(`用 export-v02 skill 导出当前工作空间 ${workspace.path}`)], running: false,
            lastMessageAt: now, counted: 1, seenAt: now, archived: false });
          return json(response, { session: { id, title, harness: 'pi' } });
        }
        if (pathname === '/api/host/aihub') return aihub.route(request, response, method, input);
        if (pathname === '/api/host/remote') return remote.route(request, response, method, input);
        if (pathname === '/api/settings' && method === 'GET') return json(response, settingsRead);
        if (pathname === '/api/settings/projects' || pathname.startsWith('/api/settings/projects/')) {
          return projectsHub.route(request, response, method, pathname, searchParams, input);
        }
        if (pathname === '/api/settings/users' || pathname.startsWith('/api/settings/users/')) {
          return projectsHub.usersRoute(request, response, method, pathname, searchParams, input);
        }
        if (pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')) {
          return workspaceRoute(request, response, method, pathname, searchParams, input);
        }
        // The data views' reads answer for the Cell·项目 pairs the requested workspace maps (one memory and one work
        // item per pair), so a view shows data exactly when its scope has pairs.
        const memoryId = /^\/api\/memory\/(mem_[\w-]+)$/.exec(pathname)?.[1];
        if ((memoryId || ['/api/memory', '/api/polyforge/work-items', '/api/polyforge/tasks'].includes(pathname)) && method === 'GET') {
          const workspace = spaces.list.find(item => item.path === searchParams.get('workspace'));
          if (!workspace) return json(response, { error: 'Workspace not registered.' }, 404);
          const pairs = workspace.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })))
            .filter(pair => [...searchParams].every(([key, value]) => ['workspace', 'q', 'status', 'cursor'].includes(key) || pair[key] === value));
          const memory = ({ project }) => ({ id: `mem_${project}`, title: `${project} 的发布约定`, project, type: 'doc.decision',
            updatedAt: '2026-11-29T12:00:00Z' });
          if (memoryId) {
            const pair = pairs.find(({ project }) => memoryId === `mem_${project}`);
            return pair ? json(response, { memory: { ...memory(pair), text: '发布前核对升级章节。' } }) : json(response, { error: 'Memory not found.' }, 404);
          }
          if (pathname === '/api/polyforge/tasks') return json(response, { tasks: [], pairs });
          if (pathname === '/api/memory') return json(response, { items: pairs.map(memory) });
          // The host's paged summary list (work-items.ts): one draft work item per pair (no lane), newest
          // first, in the views that hold a draft (all, the page's default; active; a comma-separated status list with draft);
          // `cursor` continues after a page's `nextCursor`, `workItemPage` rows a page.
          const view = searchParams.get('status') ?? 'active';
          const listed = ['active', 'all'].includes(view) || view.split(',').includes('draft') ? pairs.map(({ profile, project }, at) => ({ id: `wi_fixture${at + 10}`,
            slug: `${project}#${at + 10}`, project, profile, goal: `检查 ${project} 的发布说明`, status: 'draft',
            createdAt: new Date(Date.parse('2026-11-29T12:00:00Z') - at * 60_000).toISOString() })) : [];
          const size = workItemPage;
          const from = Number(searchParams.get('cursor')?.slice(1) ?? 0);
          return json(response, { pairs, items: listed.slice(from, from + size),
            ...(from + size < listed.length ? { nextCursor: `p${from + size}` } : {}) });
        }
        // A draft's workflow-author session (station.ts POST /api/sessions): one per draft, made on the first call, its cwd
        // the workspace; like the host's, it is a session of every session route but never a row of the list.
        if (pathname === '/api/sessions' && method === 'POST') {
          if (input?.kind !== 'workflow-author' || !/^[0-9a-f]{16}$/.test(input?.draftId ?? '')) {
            return json(response, { error: 'Expected {kind: "workflow-author", draftId}.', ok: false, outcome: 'refused' }, 400);
          }
          const id = `author-${input.draftId}`;
          const created = !rows.has(id);
          if (created) {
            const now = Date.now();
            rows.set(id, { id, kind: 'workflow-author', harness: 'pi', cwd: '/fixture/work', context: [], running: false, lastMessageAt: now,
              counted: 0, seenAt: now, archived: false });
          }
          return json(response, { success: true, sessionId: id, harness: 'pi', cwd: '/fixture/work', kind: 'workflow-author', draftId: input.draftId, created });
        }
        if (pathname === '/api/sessions') {
          for (const row of rows.values()) {
            if (row.context.length === row.counted) continue;
            row.counted = row.context.length;
            row.lastMessageAt = Date.now();
          }
          return json(response, {
            sessions: [...rows.values()].filter(row => !row.kind && (row.context.length || row.harness === 'claude'))
              // The host's name: the session's title, else its first message, else 新会话 (station.ts).
              .map(({ id, cwd, name, context, harness, modified, lastMessageAt, seenAt, archived }) => ({ id, cwd, harness,
                name: name ?? context[0]?.content[0].text ?? '新会话', archived, lastMessageAt, seenAt,
                workspace: matchSpace(cwd) ?? null, general: cwd === workspaceRoot, ...(modified ? { modified } : {}),
                ...(deletedAt(cwd) ? { deletedWorkspace: deletedAt(cwd) } : {}) })),
            defaultCwd: workspaceRoot,
            ...(stationIssue ? { stationIssue } : {}),
            runningSessionIds: [...rows.values()].filter(row => !row.kind && row.running).map(row => row.id),
            awaitingSessionIds: [...rows.values()].filter(row => !row.kind && row.awaiting).map(row => row.id),
          });
        }
        if (pathname === '/api/agent/new' && input?.type === 'ensure_session' && ['claude', 'pi'].includes(input.harness)) {
          if (disabledAt(input.cwd)) return json(response, { error: '工作空间已停用，请先在「设置 → 工作空间」启用。' }, 409);
          // An update runs beside the installed harness, which still starts sessions (station.ts asks the adapter only).
          const installed = harnesses?.get(input.harness);
          if (installed && installed.state !== 'ready' && installed.updateStatus !== 'updating') {
            return json(response, { error: 'Fixture harness is not ready' }, 409);
          }
          const id = `fixture-${++next}`;
          const now = Date.now();
          rows.set(id, { id, harness: input.harness, cwd: input.cwd, context: [], running: false, lastMessageAt: now, counted: 0, seenAt: now, archived: false });
          return json(response, { success: true, sessionId: id, ...(input.harness === 'claude' ? { harness: 'claude' } : {}) });
        }
        if (streamRoute(response, method, pathname, input)) return;
        // The host's routes for Pi background work (pi-extensions/PROTOCOL.md §7): a log excerpt like `bg_output` (at most
        // `maxBytes`, the tail or the bytes before `before`, from a character boundary), a stop, a sub-agent's session.
        const [, owner, taskId, part] = /^\/api\/sessions\/([^/]+)\/background\/([^/]+)\/(output|stop|detach|steer|transcript|worktree)$/.exec(pathname) ?? [];
        // A Claude sub-agent's move to the background (station.ts detach), as /__fixture/detach set it; with none set the
        // host answers as one without the route does.
        if (part === 'detach') {
          const plan = detachable.get(`${owner}:${taskId}`);
          if (!plan || method !== 'POST') return json(response, { error: 'Session not found.' }, 404);
          if (plan.refuse) return json(response, { ok: false, outcome: 'refused', error: plan.refuse }, 409);
          for (const event of plan.events ?? []) emit(owner, event);
          return json(response, { ok: true });
        }
        if (part) {
          const item = background.get(`${owner}:${taskId}`);
          if (!item) return json(response, { ok: false, outcome: 'refused', error: '主机上没有这项后台工作。' }, 404);
          if (part === 'output' && method === 'GET') {
            const total = item.log.length;
            const end = searchParams.has('before') ? Math.min(Number(searchParams.get('before')), total) : total;
            let start = Math.max(0, end - Math.min(Number(searchParams.get('maxBytes') ?? 8192), 8192));
            while (start < end && (item.log[start] & 0xc0) === 0x80) start++;
            // The host's excerpt (pi-background.ts piBackgroundOutput): whole characters and their byte range only.
            return json(response, { text: item.log.subarray(start, end).toString('utf8'), startByte: start, endByte: end, totalBytes: total });
          }
          if (part === 'stop' && method === 'POST') {
            if (item.task.status !== 'running') return json(response, { ok: false, outcome: 'refused', error: '任务已结束。' }, 409);
            item.task = { ...item.task, status: 'stopped' };
            emit(owner, { type: 'background_task', ...item.task });
            return json(response, { ok: true });
          }
          // A steer for a running sub-agent (pi-steer.ts): queued at once; it shows in the session once the test reseeds it.
          if (part === 'steer' && method === 'POST') {
            if (item.task.status !== 'running' || item.task.steerable !== true) {
              return json(response, { ok: false, outcome: 'refused', error: '子 Agent 已经结束或不接受插话。' }, 409);
            }
            item.steers = [...item.steers ?? [], input?.message];
            return json(response, { ok: true, disposition: 'queued' });
          }
          // An isolated sub-agent's worktree (pi-worktree.ts): its state, and the owner's removal once the agent ended.
          if (part === 'worktree' && item.worktree && method === 'GET') return json(response, item.worktree);
          if (part === 'worktree' && item.worktree && method === 'POST') {
            if (input?.action !== 'remove') return json(response, { ok: false, outcome: 'refused', error: 'Expected {"action": "remove"}.' }, 400);
            if (item.task.status === 'running') return json(response, { ok: false, outcome: 'refused', error: '子 Agent 还在运行，结束后才能移除它的 worktree。' }, 409);
            if (item.worktreeRefusal) return json(response, { ok: false, outcome: 'refused', error: item.worktreeRefusal }, 409);
            const { changes: _changes, ...rest } = item.worktree;
            item.worktree = { ...rest, state: 'removed' };
            return json(response, { ok: true, ...item.worktree, branchDeleted: true, branchCommits: 0 });
          }
          if (part === 'transcript' && method === 'GET' && item.transcript) {
            return json(response, { agentId: taskId, subagentType: item.transcript.subagentType,
              context: { messages: item.transcript.messages, hasMore: false } });
          }
          return json(response, { error: 'Unsupported fixture background endpoint' }, 404);
        }
        // GET /api/sessions/<id>/images/<sha256>.<ext>: a history image, as history-images.ts serves it.
        const image = /^\/api\/sessions\/([^/]+)\/images\/([0-9a-f]{64})\.(png|jpg|gif|webp)$/.exec(pathname);
        if (image && method === 'GET') {
          const kept = historyImages.get(`${image[1]}:${image[2]}`);
          const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[kept?.mimeType];
          if (!kept || extension !== image[3]) return json(response, { error: 'Image not found.' }, 404);
          response.writeHead(200, { 'content-type': kept.mimeType, 'content-length': kept.bytes.length,
            'cache-control': 'private, max-age=31536000, immutable', etag: `"${image[2]}"` });
          return response.end(kept.bytes);
        }
        const [, family, id, resource] = /^\/api\/(agent|sessions)\/([^/]+)(?:\/([^/]+))?$/.exec(pathname) ?? [];
        const row = rows.get(id);
        // A session's sub-agent worktrees still on disk (pi-worktree.ts piSessionWorktrees), for the delete confirmation.
        const keptWorktrees = () => [...background].filter(([slot, item]) => slot.startsWith(`${id}:`) && item.worktree &&
          item.worktree.state !== 'removed');
        if (family === 'sessions' && resource === 'file-index' && method === 'GET') {
          if (!row) return json(response, { error: 'Session not found.' }, 404);
          // The composer's 「@」 menu (workstation/service/files.ts indexSessionFiles).
          return json(response, { files: ['README.md', 'docs/plan.md', 'docs/my notes/todo.md', 'src/app.ts', 'src/lib/chat.ts',
            'src/components/ChatInput.tsx'], truncated: false });
        }
        if (family === 'sessions' && resource === 'worktrees' && method === 'GET') {
          if (!row) return json(response, { error: 'Session not found.' }, 404);
          return json(response, { worktrees: row.harness === 'pi' ? keptWorktrees().map(([, item]) => item.worktree) : [] });
        }
        // The sidebar's rename, archive and seen mark (PATCH) and its delete for good (POST …/delete), as the workstation
        // answers them: one change at a time, nothing archived while the session runs, a running one stopped before its delete.
        if (family === 'sessions' && ((!resource && method === 'PATCH') || (resource === 'delete' && method === 'POST'))) {
          const refuse = (status, error) => json(response, { error, ok: false, outcome: 'refused' }, status);
          if (!row) return refuse(404, 'Session not found.');
          const busy = row.running || row.awaiting;
          if (resource === 'delete') {
            if (search && search !== '?worktrees=remove') return refuse(400, '删除会话不接受查询参数。');
            if (busy) end(row, true);
            // `?worktrees=remove`: the kept worktrees go first; a refused one keeps the session (station.ts deleteWithHistory).
            if (search) {
              const refused = keptWorktrees().find(([, item]) => item.worktreeRefusal);
              if (refused) return refuse(409, `会话未删除：没有移除 worktree：${refused[1].worktreeRefusal}`);
              for (const [, item] of keptWorktrees()) {
                const { changes: _changes, ...rest } = item.worktree;
                item.worktree = { ...rest, state: 'removed' };
              }
            }
            rows.delete(id);
            for (const { page, name } of watchers(id)) {
              page.channels.delete(name);
              event(page.response, { channel: name, end: true });
            }
            return json(response, { ok: true, sessionId: id });
          }
          const keys = Object.keys(input ?? {});
          if (keys.length !== 1) return refuse(400, '请只修改会话名称、归档状态或已读位置中的一项。');
          if (keys[0] === 'name') {
            const name = String(input.name).trim();
            if (name.length > 200) return refuse(400, '会话名称须为一行文字，最多 200 个字符。');
            row.name = name || undefined;
          } else if (keys[0] === 'archived') {
            if (input.archived && busy) return refuse(409, '会话正在运行，不能归档。');
            row.archived = input.archived === true;
          } else if (keys[0] === 'seenAt') row.seenAt = Math.max(row.seenAt ?? 0, Math.min(input.seenAt, Date.now()));
          else return refuse(400, '请只修改会话名称、归档状态或已读位置中的一项。');
          return json(response, { ok: true, sessionId: id, name: row.name ?? row.context[0]?.content[0].text ?? '新会话', archived: row.archived,
            seenAt: row.seenAt });
        }
        if (family === 'sessions' && !resource && method === 'DELETE') {
          // The workstation deletes only a session nobody used; it refuses any other and deletes nothing.
          const refuse = (status, error) => json(response, { error, ok: false, outcome: 'refused' }, status);
          if (!row) return refuse(404, 'Session not found.');
          if (deleteRefusals > 0) {
            deleteRefusals--;
            return refuse(409, '会话正在运行，不能删除。');
          }
          if (row.running || row.awaiting) return refuse(409, '会话正在运行，不能删除。');
          if (row.context.length) return refuse(409, '会话已有消息，不能删除。');
          rows.delete(id);
          for (const { page, name } of watchers(id)) {
            page.channels.delete(name);
            event(page.response, { channel: name, end: true });
          }
          return json(response, { ok: true, sessionId: id });
        }
        if (!row) return json(response, { error: 'Session not found' }, 404);
        if (family === 'sessions' && method === 'GET') {
          const oldestEntryId = row.older ? 'fixture-tail' : undefined;
          if (resource === 'context' && row.older && new URL(request.url, 'http://localhost').searchParams.get('before') === oldestEntryId) {
            return json(response, { before: oldestEntryId, context: { messages: row.older, entryIds: ['fixture-older'], hasMore: false } });
          }
          return json(response, { sessionId: id, context: {
            messages: row.context, entryIds: row.context.map((_, index) => `entry-${index}`), hasMore: Boolean(row.older), oldestEntryId,
          } });
        }
        if (resource === 'lease' && method === 'POST') {
          // The host counts the session's background work still running (host.ts status), as its watch replays it.
          const work = [...background.entries()].filter(([slot, item]) => slot.startsWith(`${row.id}:`) && item.task.status === 'running').length;
          return json(response, { success: true, running: row.running, awaitingInput: row.awaiting === true,
            ...(row.contextUsage ? { contextUsage: row.contextUsage } : {}), ...(row.usageStats ? { usageStats: row.usageStats } : {}),
            ...(work ? { background: work } : {}) });
        }
        if (input?.type === 'abort') { end(row, true); return json(response, { success: true, data: null }); }
        if (input?.type === 'resume') return json(response, { success: true });
        // The 「/」 palette's list (workstation/service/host.ts commands): Pi's extension commands and skills, Claude's own
        // commands and skills, the page's /compact among them as Claude Code lists it.
        if (input?.type === 'get_commands') {
          return json(response, { commands: row.harness === 'claude' ? [
            { name: 'compact', description: 'Clear conversation history but keep a summary in context', source: 'command' },
            { name: 'review', description: 'Review a pull request', source: 'command' },
            { name: 'deep-research', description: 'Deep research harness', source: 'skill' },
          ] : [
            { name: 'review', description: 'Review the working tree', source: 'extension' },
            { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
            { name: 'skill:dataviz', description: 'Charts that read as one system', source: 'skill' },
          ] });
        }
        if (input?.type === 'extension_ui_response') {
          if (loseAnswer) {
            loseAnswer = false;
            return loseResponse(response);
          }
          if (input.id === row.dialog?.id) {
            row.dialog = undefined;
            row.awaiting = false;
            emit(id, { type: 'extension_ui_closed', id: input.id });
          }
          return json(response, { success: true, data: null });
        }
        if (input?.type === 'prompt' && deletedAt(row.cwd)) {
          return json(response, { error: '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。', accepted: false }, 409);
        }
        if (input?.type === 'prompt' && typeof input.message === 'string') {
          if (reject) return json(response, { accepted: false, error: 'Fixture rejected prompt' }, 400);
          if (!watchers(id).length) return json(response, { error: 'Open SSE before submitting' }, 409);
          if (input.editOf !== undefined) {
            // 「从此处编辑」: the history continues from before that user message (entry ids are positions).
            const at = /^entry-(\d+)$/.exec(String(input.editOf));
            if (!at || row.context[Number(at[1])]?.role !== 'user') {
              return json(response, { accepted: false, error: 'Fork point was not found on the active branch.' }, 404);
            }
            row.context.splice(Number(at[1]));
          }
          if (input.streamingBehavior && row.selfStarted) {
            return json(response, { error: 'Claude started this turn by itself; it takes no message until it ends.', accepted: false,
              reason: 'claude-self-started' }, 409);
          }
          // A Pi /compact turn takes no steer or follow-up (adapters/pi.ts deliver).
          if (input.streamingBehavior && row.compacting) {
            return json(response, { error: 'Pi is compacting the context; send once it ends.', accepted: false, reason: 'pi-compacting' }, 409);
          }
          if (!input.streamingBehavior) row.compacting = row.harness !== 'claude' && /^\/compact(?:\s|$)/.test(input.message.trim());
          if (startFails && !input.streamingBehavior) {
            startFails = false;
            row.running = true;
            return json(response, { success: true, data: null });
          }
          // The host keeps a prompt's images with the history; its message names them (history-images.ts).
          const images = Array.isArray(input.images) ? input.images.map(item => keepImage(id, item)) : [];
          const sent = images.length ? { role: 'user', content: [...(input.message ? [{ type: 'text', text: input.message }] : []), ...images] }
            : user(input.message);
          // The host names the send the message echoes by the page's request ID (host.ts stamp).
          const requestId = request.headers['idempotency-key'];
          // A spec that routes the history with rows of its own names the rows its prompts' echoes take (/__fixture/prompt-rows).
          const entryId = row.promptRows?.shift();
          const turn = { ...sent, ...(typeof requestId === 'string' ? { requestId } : {}), ...(entryId ? { entryId } : {}) };
          row.running = true;
          row.awaiting = input.message.includes('权限');
          row.context.push(turn);
          emit(id, { type: 'agent_start' });
          if (lagEcho) row.lagged = [...row.lagged ?? [], { type: 'message_end', message: turn }];
          else emit(id, { type: 'message_end', message: turn });
          // Pi stamps its reply when the request starts.
          emit(id, { type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
          emit(id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '流式' } });
          if (losePrompt) {
            losePrompt = false;
            end(row);
            return loseResponse(response);
          }
          return json(response, { success: true, data: null });
        }
        return json(response, { error: 'Unsupported fixture endpoint' }, 404);
      }
      if (assets && (pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname))) {
        const body = await readFile(join(assets, pathname === '/' ? 'index.html' : pathname));
        const mime = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        response.writeHead(200, { 'content-type': `${mime}; charset=utf-8` });
        return response.end(body);
      }
      return json(response, { error: 'Not found' }, 404);
    } catch (error) {
      if (response.headersSent) response.end();
      else json(response, { error: String(error) }, 500);
    }
  });
}
