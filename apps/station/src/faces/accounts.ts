import type { IncomingMessage, ServerResponse } from 'node:http';
import { Auth as Sessions, createDevices as deviceService, createOrigins } from '@polyforge/identity/host';
import { createWorkspaces as workspaceService } from '@polyforge/workspace';
import { createProjects, createUsers, hubRows, projectsGet, projectsList, projectsListDeleted, readRegistry, type DefaultHub, type DeleteProject } from '@polyforge/hub/host';
import { configFile, resolvePath } from '@polyforge/settings';
import { matchWorkspace, RunsScope } from '@polyforge/contract';
import { jsonOf, type Pf } from '@polyforge/contract/host';
import { quotaWaitOf } from '@polyforge/execution';
import { PfError } from '@polyforge/kernel';
import { post, reload } from '../settings/reload.ts';
import type { StationServices } from '../services.ts';
import { HttpError, json, queryKeys, readJson, requestAborted, verifyRefusal, writeError, type Data } from '../http.ts';
import { httpErrorOf } from './http.ts';
import { page, type PageBindings, type PageCall, type PageHandler } from './page.ts';

export function sameOrigin(req: IncomingMessage, origin: URL): boolean {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin.origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true;
  return req.method === 'GET' || req.method === 'HEAD' ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

export { createOrigins };

const plain = 'pi_web_session';
function cookie(req: IncomingMessage, name: string) {
  const matches = req.headers.cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  return matches?.length === 1 ? matches[0].slice(name.length + 1) : undefined;
}

// Native clients expect the plain cookie first; browsers on one host need distinct names per port.
function names(req: IncomingMessage, origin: URL) {
  return origin.port && req.headers['sec-fetch-site'] !== undefined ? [plain, `${plain}_${origin.port}`] : [plain];
}

function presented(req: IncomingMessage, home?: URL) {
  const port = home ? home.port : /:(\d{1,5})$/.exec(req.headers.host ?? '')?.[1];
  return [...port ? [`${plain}_${port}`] : [], plain].flatMap(name => {
    const token = cookie(req, name);
    return token ? [{ name, token }] : [];
  });
}

function setCookies(res: ServerResponse, origin: URL, keys: string[], { token, age }: { token: string; age: number }) {
  const secure = origin.protocol === 'https:' ? '; Secure' : '';
  res.setHeader('set-cookie', keys.map(name => `${name}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(age / 1000)}${secure}`));
}

function clear(req: IncomingMessage, res: ServerResponse, origin: URL, token?: string) {
  const keys = names(req, origin);
  const current = cookie(req, plain);
  setCookies(res, origin, keys.filter(key => key !== plain || keys.length === 1 || (current !== undefined && current === token)), { token: '', age: 0 });
}

export class Auth {
  readonly sessions: Sessions;
  constructor(password: string, state: string) { this.sessions = new Sessions(password, state); }
  active(token: string) { return this.sessions.active(token); }
  retryAfter(origin: URL) { return this.sessions.retryAfter(origin); }
  private current(req: IncomingMessage, home?: URL) {
    return presented(req, home).find(({ token }) => this.active(token));
  }
  authenticated(req: IncomingMessage, home?: URL) { return this.current(req, home)?.token; }
  login(req: IncomingMessage, res: ServerResponse, password: unknown, origin: URL) {
    const session = this.sessions.login(password, origin, presented(req).map(row => row.token));
    if (session) setCookies(res, origin, names(req, origin), session);
    return !!session;
  }
  logout(req: IncomingMessage, res: ServerResponse, origin: URL) {
    const token = this.authenticated(req);
    this.sessions.logout(presented(req).map(row => row.token));
    clear(req, res, origin, token);
  }
}

export function createDevices(options: Omit<Parameters<typeof deviceService>[0], 'auth'> & { auth: Auth }) {
  const auth = options.auth.sessions;
  const devices = deviceService({ ...options, auth });
  return {
    ...devices, auth,
    refresh(req: IncomingMessage, token: string | undefined, res: ServerResponse, origin: URL) {
      const age = devices.refresh(token);
      if (age && token) setCookies(res, origin, names(req, origin), { token, age });
    },
  };
}

export function workspaceBusy(services: StationServices, path: string): string[] {
  const cell = services.cells().has(RunsScope.hub) ? services.runs() : undefined;
  const waiting = !cell ? [] : cell.open().flatMap(run => {
    if (matchWorkspace([{ path }], run.workspace) === undefined) return [];
    const quota = cell.quotaOf?.(cell.guard.get(run.id));
    return quota && quotaWaitOf(quota) ? [`工作流 ${run.workflow}（${run.id}）正在等额度，请先停止。`] : [];
  });
  return [...services.sessions.busyHolds(path), ...waiting];
}

export function createWorkspaces(options: Omit<Parameters<typeof workspaceService>[0], 'source'> & { pf: Pf }) {
  const { pf, root: cwd } = options;
  const read = { timeoutMs: 10_000 };
  return workspaceService({ ...options, source: {
    resolvePath,
    registry: async fresh => hubRows(await readRegistry(pf, cwd, fresh)),
    file: configFile(pf.configPath),
    async reload(profile) { await reload(pf, cwd, profile); },
    check: async (profile, mapping) => pf.engineDown() ? undefined : post(pf, cwd, profile, '/config/check', { mapping }),
    project: (profile, project) =>
      pf.hub('projects get', { profile, cwd }, async ctx => jsonOf(await projectsGet(ctx, { project })), read),
    projects: profile => pf.hub('projects list', { profile, cwd }, async ctx => jsonOf(await projectsList(ctx, {})), read),
    deletedProjects: profile =>
      pf.hub('projects list deleted', { profile, cwd }, async ctx => jsonOf(await projectsListDeleted(ctx)), read),
  } });
}

function query(call: PageCall, ...allowed: string[]) {
  const params = call.url.searchParams;
  queryKeys(params, allowed);
  return { profile: params.get('profile'), project: params.get('project'), q: params.get('q'), view: params.get('view'), jira: params.get('jira'), verify: () => verifyRefusal(call.verify) };
}

export function hubPages(pf: Pf, cwd: string, builtin?: () => Promise<DefaultHub>, machineRemoved?: (profile: string) => void,
  deleteProject?: DeleteProject): PageBindings {
  const deps = { pf, cwd, builtin, machineRemoved, deleteProject, registry: () => readRegistry(pf, cwd) };
  const projects = createProjects(deps);
  const users = createUsers(deps);
  const change = (operation: typeof projects.write, limit: number): PageHandler => async call => {
    try {
      if (call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '请求须来自本主机页面。');
      const { verify } = query(call);
      const body = await readJson(call.req, limit);
      const result = await operation(call.principal, { body, verify }, requestAborted(call.res));
      json(call.res, 200, result);
    } catch (error) {
      throw writeError(error instanceof PfError ? httpErrorOf(error) : error);
    }
  };
  return {
    'GET /api/settings/projects': page(projects.list, call => query(call)),
    'POST /api/settings/projects': change(projects.write, 32 * 1024),
    'GET /api/settings/projects/detail': page(projects.detail, call => query(call, 'profile', 'project')),
    'GET /api/settings/projects/users': page(projects.search, call => query(call, 'profile', 'q')),
    'GET /api/settings/projects/jira': page(projects.jira, call => query(call, 'profile', 'project')),
    'GET /api/settings/projects/jira/choices': page(projects.jiraChoices, call => query(call, 'profile', 'jira')),
    'GET /api/settings/users': page(users.access, call => query(call)),
    'POST /api/settings/users': change(users.write, 8 * 1024),
    'GET /api/settings/users/list': page(users.list, call => query(call, 'profile', 'view')),
  };
}

export function workspacePages(workspaces: ReturnType<typeof createWorkspaces>): PageBindings {
  const operation = <T extends Data>(run: (p: PageCall['principal'], input: { body: Data; verify(): void }, signal: AbortSignal) => Promise<T>,
    kb = 0): PageHandler => async call => {
    if (call.url.search) throw new HttpError(400, '此接口不接受查询参数。');
    const body = kb ? await readJson(call.req, kb * 1024) : {};
    call.verify();
    const result = await run(call.principal, { body, verify: () => verifyRefusal(call.verify) }, requestAborted(call.res));
    call.verify();
    json(call.res, 200, result);
  };
  return {
    'GET /api/workspaces': operation(workspaces.list),
    'PATCH /api/workspaces': operation(workspaces.patch, 320),
    'POST /api/workspaces/register': operation(workspaces.register, 16),
    'POST /api/workspaces/deregister': operation(workspaces.deregister, 16),
    'POST /api/workspaces/init': operation(workspaces.init, 16),
    'GET /api/workspaces/projects': async call => {
      const params = call.url.searchParams;
      const profile = params.size === 1 ? params.get('profile') : null;
      const result = await workspaces.projects(call.principal, { profile }, requestAborted(call.res));
      call.verify();
      json(call.res, 200, result);
    },
    'PUT /api/workspaces/binding': operation(workspaces.bind, 320),
    'GET /api/workspaces/browse': async call => {
      const params = call.url.searchParams;
      queryKeys(params, ['path', 'hidden']);
      const hidden = params.get('hidden');
      if (hidden !== null && hidden !== '0' && hidden !== '1') throw new HttpError(400, 'hidden 须为 0 或 1。');
      const path = params.has('path') ? params.get('path') ?? undefined : undefined;
      const result = await workspaces.browse(call.principal, { path, hidden: hidden === '1' }, requestAborted(call.res));
      call.verify();
      json(call.res, 200, result);
    },
    'POST /api/workspaces/folder': operation((principal, { body }, signal) =>
      workspaces.createFolder(principal, body as { parent: unknown; name: unknown; hidden?: unknown }, signal), 16),
    'POST /api/workspaces/folder/rename': operation((principal, { body }, signal) =>
      workspaces.renameFolder(principal, body as { path: unknown; name: unknown; hidden?: unknown }, signal), 16),
    'POST /api/workspaces/folder/delete': operation((principal, { body }, signal) =>
      workspaces.deleteFolder(principal, body as { path: unknown }, signal), 16),
  };
}

async function deviceBody(req: IncomingMessage) {
  try { return await readJson(req, 1024); } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw new HttpError(error.status, error.message, { code: 'invalid-request', ok: false, outcome: 'refused' });
  }
}

export function accounts(pf: Pf, cwd: string, builtin: () => Promise<DefaultHub>, workspaces: ReturnType<typeof createWorkspaces>,
  devices: ReturnType<typeof createDevices>, machineRemoved: (profile: string) => void): PageBindings {
  const signIn = (run: typeof devices.claim | typeof devices.login): PageHandler => async ({ req, res, origin, principal }) => {
    try {
      devices.checkLimit(origin);
      const body = await deviceBody(req);
      const previous = presented(req).map(row => row.token);
      const { session, answer } = run(principal, { body, origin, previous }, requestAborted(res));
      setCookies(res, origin, names(req, origin), session);
      json(res, 200, answer);
    } catch (error) {
      if (error instanceof PfError && error.httpStatus === 429) res.setHeader('retry-after', devices.auth.retryAfter(origin));
      throw error;
    }
  };
  function session(call: PageCall) {
    if (call.url.search) throw new HttpError(400, 'Device routes do not accept query parameters.');
    return { token: call.token };
  }
  return {
    ...hubPages(pf, cwd, builtin, machineRemoved, workspaces.deleteProject), ...workspacePages(workspaces),
    'GET /api/devices/ca': call => {
      session(call);
      json(call.res, 200, devices.ca());
    },
    // Safari needs the .crt content type to offer the profile installer.
    'GET /api/devices/ca.crt': call => {
      session(call);
      const pem = devices.caPem();
      call.res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="station.crt"' });
      call.res.end(pem);
    },
    'POST /api/devices/claim': signIn(devices.claim),
    'POST /api/devices/login': signIn(devices.login),
    'POST /api/devices/pairing': page(devices.pair, async call => ({ ...session(call), body: await deviceBody(call.req) })),
    'GET /api/devices': page(devices.list, session),
    'DELETE /api/devices/pairing': page(devices.cancel, session),
    'DELETE /api/devices/{id}': call => {
      const { token } = session(call);
      const id = call.params.id;
      if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(404, 'Not found.');
      call.verify();
      const self = devices.auth.device(token) === id;
      const result = devices.remove(call.principal, { id }, requestAborted(call.res));
      if (self) clear(call.req, call.res, call.origin, token);
      json(call.res, 200, result);
    },
  };
}
