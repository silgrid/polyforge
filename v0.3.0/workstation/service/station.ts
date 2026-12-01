import { createServer } from 'node:http';
import { homedir } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Adapter } from './adapters/types.ts';
import { Auth, allowedHost, sameOrigin } from './auth.ts';
import { ClaudeAccount, maxClaudeLoginRequestBytes } from './claude-account.ts';
import { createClientState, maxClientStateRequestBytes } from './client-state.ts';
import { authorizedCwd } from './config.ts';
import type { Config } from './config.ts';
import { readSessionFiles } from './files.ts';
import { forkSession, rewindSession } from './fork.ts';
import { createGitHub } from './github.ts';
import { createHarnesses } from './harnesses.ts';
import { nameProviders } from './harness-options.ts';
import { SessionHost } from './host.ts';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { maxSessionCommandBytes, readImages } from './images.ts';
import { createMemoryRoute } from './memory.ts';
import { createModelConnections, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes } from './model-connections.ts';
import { isPermissionProfile } from './permissions.ts';
import type { PermissionProfile } from './permissions.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, stopPiBackground } from './pi-background.ts';
import { createProjectsRoute } from './projects.ts';
import { createSettingsService } from './settings-service.ts';
import { linkSessionSkills, skillIssue } from './session-skills.ts';
import { createSessionDefaults } from './session-defaults.ts';
import { WorkspaceShell } from './workspace-shell.ts';
import { createEventStreams, streamRoute } from './event-stream.ts';
import { watchHostMemory } from './host-memory.ts';
import { withNativeModels } from './native-models.ts';
import { serveApp } from './static.ts';
import { isHarness, SessionStore, validId } from './store.ts';
import type { Harness, Session } from './store.ts';
import { createTeamMessagesRoute } from './team-messages.ts';
import { maxUploadBytes, storeUpload } from './uploads.ts';
import { createWorkItemsRoute } from './work-items.ts';
import { matchWorkspace } from './workspace-index.ts';
import type { RouteHandler } from './workspace-index.ts';
import { createWorkspaces } from './workspaces.ts';

const maintenanceLeaseMs = 60_000;
// Refusals a client shows as is (a work item answer, the dispatch settings).
const loginRequired = '主机登录已失效，请重新登录。';
const shuttingDown = '主机正在关闭，请稍后再试。';
const readOnlySession = '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。';
const agentRoute = /^\/api\/agent\/([A-Za-z0-9_-]{1,128})(\/lease)?$/;

export function createStation(config: Config, nativeAdapters: Record<Harness, Adapter>, harnesses = createHarnesses(config)) {
  const { state, workspace, origin, web } = config;
  const { executable } = harnesses;
  const auth = new Auth(config.password, origin, state);
  // A workspace's delete is held by a running session or an open terminal in its folder, and keeps its sessions.
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  const workspaces = createWorkspaces({ pf: config.pf, root: workspace, state, host: config.workspaceHost, activity: {
    busy: path => {
      const lines = [...store.sessions.values()].filter(session => inside(session.cwd, path)).flatMap(session => {
        const host = hosts.get(session.id);
        const status = host?.status();
        const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
        return status?.running || status?.awaitingInput || host?.held ? [`会话「${title}」正在运行，请先停止。`] : [];
      });
      const terminals = workspaceShell.openIn(path);
      return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
    },
    sessions: path => [...store.sessions.values()].filter(session => inside(session.cwd, path)).length,
  } });
  // The data routes read pf for the (workspace, Cell, project) pairs the workspace registry allows.
  const routes: RouteHandler[] = [workspaces.handle, createMemoryRoute(config.pf, workspaces.scope),
    createTeamMessagesRoute(config.pf, workspaces.scope), createWorkItemsRoute(config.pf, workspaces.scope),
    // 设置 → 项目 reads and changes each Cell's AIHub projects, not a workspace's pairs.
    createProjectsRoute({ pf: config.pf, cwd: workspace, origin })];
  const claudeAccount = new ClaudeAccount(token => auth.active(token), undefined, () => executable('claude'));
  // 设置 → 常规 → GitHub (github.ts): this host's gh and its github.com login, shared with the terminal and the steps.
  const github = createGitHub({ state, workspace, stationIssue: config.stationIssue });
  routes.push(github.handle);
  const workspaceShell = new WorkspaceShell(workspace, token => auth.active(token));
  const modelConnections = createModelConnections({ state, cwd: workspace, executable,
    modelReferences: (provider, modelId) => settings.modelReferences(provider, modelId) });
  const clientState = createClientState(state);
  // Each managed Pi connection's name by its provider key; empty when the connections cannot be read.
  const piConnectionNames = (): ReadonlyMap<string, string> => {
    try {
      return new Map(modelConnections.read().connections.filter(connection => connection.harness === 'pi').map(({ id, name }) => [id, name]));
    } catch { return new Map(); }
  };
  // A session's model menu names a managed connection's models by the connection, not by its provider key.
  const piCatalog = nativeAdapters.pi.catalog;
  const namedAdapters: Record<Harness, Adapter> = { ...nativeAdapters, pi: { ...nativeAdapters.pi,
    ...(piCatalog && { catalog: async cwd => nameProviders(await piCatalog.call(nativeAdapters.pi, cwd), piConnectionNames()) }) } };
  const { adapters, ...sessionDefaults } = createSessionDefaults({ state, cwd: workspace, adapters: namedAdapters,
    readPiGatewayNames: piConnectionNames,
  });
  // Every start links the Bundle's polyforge skill for the harness sessions; after a Bundle switch the new release's
  // station moves the links to its own copy. An outdated Mac app or image (stationIssue) has HOME off the state
  // volume or names other configuration directories: nothing is written under that HOME.
  const { stationIssue } = config;
  const home = homedir();
  const sessionSkills = config.skill && !stationIssue ? linkSessionSkills({ skill: config.skill, home }) : Promise.resolve([]);
  const settings = createSettingsService({ bin: config.pf, cwd: workspace, state,
    selectPi: () => executable('pi'), catalogClaude: cwd => adapters.claude.catalog?.(cwd), piConnectionNames, stationIssue,
    skillIssue: async () => skillIssue(await sessionSkills, home), onCellsChanged: () => workspaces.invalidate(),
    piExtensionStatus: () => nativeAdapters.pi.extensionStatus?.() });
  const store = new SessionStore(state);
  const hosts = new Map<string, SessionHost>();
  // A settings write can change any session's catalog; the next read of each is fresh.
  const catalogsChanged = <T>(result: T): T => {
    for (const host of hosts.values()) host.forgetCatalog();
    return result;
  };
  // An install or update ends after its request: the catalogs change with the harness binary.
  harnesses.onSettled(() => catalogsChanged(undefined));
  const events = createEventStreams({ active: token => auth.active(token), session: id => store.sessions.get(id),
    host: session => hostFor(session), shells: workspaceShell });
  // An OOM kill in the host's cgroup tells every open page (host-memory.ts).
  const hostMemory = watchHostMemory(frame => events.broadcast(frame));
  const forks = new Set<Promise<Session>>();
  let closing = false;
  let writes = 0;
  let checkingMaintenance = false;
  let maintenance: { owner: string; expiresAt: number } | undefined;

  function currentMaintenance() {
    if (maintenance && performance.now() >= maintenance.expiresAt) maintenance = undefined;
    return maintenance;
  }

  async function changeMaintenance(req: IncomingMessage, res: ServerResponse, url: URL, token: string) {
    if (req.headers.origin !== origin.origin) throw new HttpError(403, 'Workstation Origin required.');
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'Maintenance does not accept query parameters.');
    const input = await readJson(req, 256);
    if (Object.keys(input).length !== 1 || (input.action !== 'enter' && input.action !== 'leave')) {
      throw new HttpError(400, 'Expected maintenance action enter or leave.');
    }
    authorizeRequest(token);
    const lease = currentMaintenance();
    if (checkingMaintenance || (lease && lease.owner !== token)) {
      throw new HttpError(409, 'Workstation maintenance is already in progress.');
    }
    if (input.action === 'leave') {
      maintenance = undefined;
      return json(res, 200, { maintenance: false });
    }
    if (!lease) {
      const active = () => [...hosts.values()].some(host => {
        const { running, awaitingInput } = host.status();
        return running || awaitingInput;
      });
      if (writes || harnesses.busy || workspaceShell.busy || claudeAccount.busy || github.busy || active()) throw new HttpError(409, 'Workstation is busy.');
      // Reserve write admission before observing hosts. Their lock snapshots also
      // cover native activity and retiring or dispatching runtimes outside a turn.
      checkingMaintenance = true;
      try {
        const options = await Promise.allSettled([...hosts.values()].map(host =>
          host.harnessOptions(false, () => authorizeRequest(token))));
        authorizeRequest(token);
        if (options.some(result => result.status === 'rejected' || result.value.locked) || active()) {
          throw new HttpError(409, 'Workstation is busy.');
        }
      } finally { checkingMaintenance = false; }
    }
    maintenance = { owner: token, expiresAt: performance.now() + maintenanceLeaseMs };
    return json(res, 200, { maintenance: true });
  }

  function hostFor(session: Session): SessionHost {
    let host = hosts.get(session.id);
    if (!host) {
      // A runtime killed by SIGKILL reads the OOM count at once: an OOM kill reaches the pages without the poll's wait.
      host = new SessionHost(store, session, adapters[session.harness], workspace, () => void hostMemory.check().catch(() => undefined));
      hosts.set(session.id, host);
    }
    return host;
  }

  function authorizeRequest(token: string): void {
    if (!auth.active(token)) throw new HttpError(401, loginRequired, { accepted: false });
    if (closing) throw new HttpError(503, shuttingDown, { accepted: false });
  }

  function needsAttestation(harness: Harness, profile: PermissionProfile | undefined) {
    return profile !== undefined && (harness === 'pi' || profile !== 'confirm');
  }

  function updateBlock(harness: Harness): string | undefined {
    // Pi's restricted profiles take any 1.x from 1.4.0 on and an update stays within 1.x; Claude's need their one version.
    if (harness === 'pi') return;
    if (needsAttestation(harness, sessionDefaults.initialOptions(harness)?.permissionProfile)) {
      return 'Harness update would make the saved default permission profile unavailable.';
    }
    for (const session of store.sessions.values()) {
      if (session.harness === harness && needsAttestation(harness, session.permissionProfile)) {
        return 'Harness update would make an existing session’s saved permission profile unavailable for resume.';
      }
    }
  }

  function verifyPermissionWrite(token: string, harness: Harness, profile: PermissionProfile | undefined) {
    if (!needsAttestation(harness, profile)) return () => authorizeRequest(token);
    const revision = harnesses.revision(harness);
    return () => {
      authorizeRequest(token);
      if (harnesses.revision(harness) !== revision) throw new HttpError(409, 'The harness changed. Retry the permission request.', { accepted: false });
    };
  }

  async function available(harness: Harness): Promise<boolean> {
    try { return await adapters[harness].available(); }
    catch { return false; }
  }

  /**
   * DELETE /api/sessions/<id>, admitted as a write: removes a session nobody used — no message, no history, nothing
   * running (a client's Harness switch before the first message leaves one). Anything else is refused with 409; the
   * checks and the removal run without awaiting, so no prompt can slip in between. Its directory stays, and so does a
   * terminal running there.
   */
  function removeSession(res: ServerResponse, url: URL, id: string): void {
    const refuse = (status: number, message: string) => new HttpError(status, message, { ok: false, outcome: 'refused' });
    if (url.search) throw refuse(400, '删除会话不接受查询参数。');
    const session = store.sessions.get(id);
    if (!session) throw refuse(404, 'Session not found.');
    const host = hosts.get(id);
    const status = host?.status();
    if (status?.running || status?.awaitingInput || host?.held) {
      throw refuse(409, '会话正在运行，不能删除。');
    }
    // A deleted workspace's session is read-only history: it may go with its messages.
    if (!store.unused(session) && !workspaces.deletedAt(session.cwd)) throw refuse(409, '会话已有消息，不能删除。');
    host?.close();
    hosts.delete(id);
    events.endSession(id);
    store.remove(id);
    json(res, 200, { ok: true, sessionId: id });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    // A refusal before any route ran wrote nothing. On a write request it says so in the data routes' write
    // error contract (work-items.ts writeError), so a client never mistakes it for an unknown outcome.
    const write = method !== 'GET' && method !== 'HEAD';
    const refused = (status: number, message: string, extra: Data = {}) =>
      new HttpError(status, message, write ? { ...extra, ok: false, outcome: 'refused' } : extra);
    if (closing) throw refused(503, shuttingDown);
    if (!allowedHost(req, origin)) throw refused(403, '请求的 Host 地址不属于此主机。');
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw refused(400, '请求路径无效。');
    const url = new URL(req.url, origin);
    const path = url.pathname;
    if (web && (path === '/app' || path.startsWith('/app/'))) return serveApp(req, res, web, url);
    if (!path.startsWith('/api/')) throw new HttpError(404, 'Not found.');
    if (!sameOrigin(req, origin)) throw refused(403, '请求来源不被允许。');

    if (path === '/api/web-auth') {
      if (method === 'GET') return json(res, 200, { enabled: true, authenticated: !!auth.authenticated(req) });
      if (method === 'DELETE') {
        auth.logout(req, res);
        claudeAccount.revokeInactive();
        workspaceShell.revokeInactive();
        events.revokeInactive();
        return json(res, 200, { ok: true });
      }
      if (method === 'POST') {
        const checkLimit = () => {
          const retry = auth.retryAfter();
          if (!retry) return;
          res.setHeader('retry-after', retry);
          throw new HttpError(429, 'Too many login attempts.');
        };
        checkLimit();
        const { password } = await readJson(req);
        checkLimit();
        if (!auth.login(req, res, password)) throw new HttpError(401, 'Incorrect workstation password.');
        claudeAccount.revokeInactive();
        workspaceShell.revokeInactive();
        return json(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    const token = auth.authenticated(req);
    if (!token) throw refused(401, loginRequired, { accepted: false });
    if (path === '/api/workstation/maintenance') return changeMaintenance(req, res, url, token);

    const agent = method === 'POST' && path === '/api/agent/new' ? null : agentRoute.exec(path);
    let writing = false;
    const admitWrite = () => {
      try { authorizeRequest(token); } catch (error) {
        throw error instanceof HttpError ? refused(error.status, error.message, error.extra) : error;
      }
      if (checkingMaintenance || currentMaintenance()) {
        if (!req.complete) res.setHeader('connection', 'close');
        throw refused(409, '主机正在维护，请稍后再试。', { accepted: false });
      }
      writing = true;
      writes++;
    };
    try {
      // Agent POSTs also carry read-only lease/options queries. Admit their
      // writes after decoding the command, before any runtime or store effects.
      // Watching a session and closing a channel of the page's event stream write nothing; a terminal does.
      if (method !== 'GET' && method !== 'HEAD' &&
          !(method === 'POST' && (agent || path === '/api/settings/workflows/validate' || /\/(?:watch|close)$/.test(streamRoute.exec(path)?.[0] ?? '')))) {
        admitWrite();
      }
      return await handleApi(req, res, url, token, agent, admitWrite);
    } finally { if (writing) writes--; }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, token: string,
    agent: RegExpExecArray | null, admitWrite: () => void): Promise<void> {
    const { pathname: path } = url;
    const { method } = req;
    if (path === '/api/harnesses') {
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      let requested: Harness | undefined;
      const input = method === 'POST' ? await readJson(req, 1024) : undefined;
      if (input && Object.hasOwn(input, 'registry')) {
        // `{registry}` alone chooses the npm registry later installs and updates use (harnesses.ts registryUrl).
        if (Object.keys(input).length !== 1) throw new HttpError(400, 'Expected only the registry.');
        const refused = await harnesses.setRegistry(input.registry, () => authorizeRequest(token));
        if (refused) throw new HttpError(400, refused);
      } else if (input) {
        const { harness, action } = input;
        const count = Object.keys(input).length;
        const updating = count === 2 && action === 'update';
        if (!isHarness(harness) || (count !== 1 && !updating)) {
          throw new HttpError(400, 'Expected a supported harness and optional update action.');
        }
        // The harnesses install under HOME, which an outdated Mac app or image keeps off the state volume.
        if (stationIssue) throw new HttpError(409, stationIssue);
        requested = harness;
        const verify = () => authorizeRequest(token);
        if (updating) await harnesses.update(harness, verify, () => updateBlock(harness));
        else await harnesses.initialize(harness, verify);
      }
      const snapshot = await harnesses.snapshot();
      authorizeRequest(token);
      const installing = requested && snapshot.harnesses.some(row => row.id === requested && row.state === 'installing');
      // The Pi extensions' state rides along: the Harness page reads this again on entering it and on focus, so its line
      // follows the first native Pi session without a page reload (GET /api/settings, read at connect, carries it too).
      const piExtensions = nativeAdapters.pi.extensionStatus?.();
      return json(res, installing ? 202 : 200, { ...snapshot, ...(piExtensions && { piExtensions }) });
    }
    if (path === '/api/claude' && method === 'GET') return json(res, 200, { available: await available('claude') });
    const ctx = { token, verify: () => authorizeRequest(token) };
    for (const route of routes) if (await route(req, res, url, ctx)) return;
    if (path === '/api/settings/connections') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      const verify = () => authorizeRequest(token);
      if (method === 'GET') return json(res, 200, modelConnections.read(verify));
      if (method === 'POST') {
        const body = await readJson(req, maxModelConnectionsRequestBytes);
        verify();
        return json(res, 200, catalogsChanged(await modelConnections.write(body, verify)));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    // The host reads a gateway's model list for 设置 (it writes nothing native). Like every settings route it needs the
    // host login cookie, which step agents never hold, so a step agent cannot reach it.
    if (path === '/api/settings/connections/models') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const verify = () => authorizeRequest(token);
      const body = await readJson(req, maxModelProbeRequestBytes);
      verify();
      return json(res, 200, await modelConnections.probe(body, verify));
    }
    if (path === '/api/settings/session-defaults') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      const verify = () => authorizeRequest(token);
      if (method === 'GET') return json(res, 200, await sessionDefaults.read(verify));
      if (method === 'POST') {
        const body = await readJson(req, 4096);
        verify();
        const verifyWrite = isHarness(body.harness) && body.field === 'permission' && isPermissionProfile(body.value)
          ? verifyPermissionWrite(token, body.harness, body.value) : verify;
        return json(res, 200, catalogsChanged(await sessionDefaults.write(body, verifyWrite)));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    if (path === '/api/settings' || path === '/api/settings/workflows/validate' || path === '/api/settings/config' || path === '/api/settings/components') {
      const verify = () => authorizeRequest(token);
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      if (path === '/api/settings' && method === 'GET') return json(res, 200, await settings.read(verify));
      if (path === '/api/settings/components' && method === 'GET') return json(res, 200, await settings.checkComponents(verify));
      if (path === '/api/settings/workflows/validate' && method === 'POST') return json(res, 200, await settings.validate(verify));
      if (path === '/api/settings/config' && method === 'POST') {
        const input = await readJson(req, 24 * 1024);
        if ((input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-remove') && req.headers.origin !== origin.origin) {
          throw new HttpError(403, 'Workstation Origin required.');
        }
        verify();
        return json(res, 200, await settings.write(input, verify));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    if (path === '/api/client-state') {
      if (url.search) throw new HttpError(400, 'Client state does not accept query parameters.');
      if (method === 'GET') return json(res, 200, clientState.read());
      if (method === 'PATCH') {
        const patch = await readJson(req, maxClientStateRequestBytes);
        authorizeRequest(token);
        return json(res, 200, clientState.write(patch));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    if (path === '/api/stream') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      if (url.search) throw new HttpError(400, 'The event stream does not accept query parameters.');
      authorizeRequest(token);
      return events.open(res, token);
    }
    const stream = streamRoute.exec(path);
    if (stream) return events.handle(req, res, url, token, stream[1], stream[2]);
    // Every login's terminals: how many run, and, admitted as a write, closing them all once the page confirmed an
    // update (a running terminal keeps the update's maintenance lease busy).
    if (path === '/api/workstation/terminals') {
      if (url.search) throw new HttpError(400, 'Terminals do not accept query parameters.');
      if (method === 'GET') return json(res, 200, { running: workspaceShell.running });
      if (method === 'DELETE') return json(res, 200, { ok: true, closed: await workspaceShell.closeAll() });
      throw new HttpError(405, 'Method not allowed.');
    }
    if (path === '/api/settings/claude-account') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      const status = await claudeAccount.status();
      authorizeRequest(token);
      return json(res, 200, status);
    }
    if (path === '/api/settings/claude-login') {
      if (method === 'GET') {
        const login = claudeAccount.get(token, url.searchParams.get('id'));
        return json(res, 200, login.state === 'done' ? catalogsChanged(login) : login);
      }
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const body = await readJson(req, maxClaudeLoginRequestBytes);
      authorizeRequest(token);
      return json(res, 200, catalogsChanged(await claudeAccount.action(token, body)));
    }
    if (path === '/api/sessions' && method === 'GET') {
      const runningSessionIds: string[] = [];
      const awaitingSessionIds: string[] = [];
      const sessions = [...store.sessions.values()].sort((a, b) => b.createdAt - a.createdAt).map(session => {
        const status = hosts.get(session.id)?.status();
        if (status?.running) runningSessionIds.push(session.id);
        if (status?.awaitingInput) awaitingSessionIds.push(session.id);
        const deleted = workspaces.deletedAt(session.cwd);
        return {
          id: session.id, cwd: session.cwd, harness: session.harness, createdAt: session.createdAt, modified: store.modified(session),
          name: session.firstMessage ?? '新会话', archived: false, interrupted: status?.interrupted ?? session.inFlight,
          // Grouping follows the registry only: a registered workspace, the root itself (general), or neither; outside
          // them, a deleted workspace's name marks read-only history.
          workspace: workspaces.workspaceOf(session.cwd) ?? null, general: session.cwd === workspace,
          ...(deleted && { deletedWorkspace: deleted }),
        };
      });
      return json(res, 200, { sessions, runningSessionIds, awaitingSessionIds, defaultCwd: workspace, ...(stationIssue && { stationIssue }) });
    }
    if (path === '/api/agent/new' && method === 'POST') {
      const input = await readJson(req);
      if (input.type !== 'ensure_session' || !isHarness(input.harness)) throw new HttpError(400, 'Expected ensure_session and a supported harness.');
      const cwd = authorizedCwd(workspace, input.cwd);
      if (!cwd) throw new HttpError(403, 'Working directory must resolve inside the workstation workspace.');
      if (cwd !== workspace && !workspaces.workspaceOf(cwd)) {
        throw new HttpError(403, '会话只能建在工作空间或主机根目录。');
      }
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
      if (!await available(input.harness)) throw new HttpError(503, 'Session harness is unavailable.');
      if (!auth.active(token)) throw new HttpError(401, loginRequired);
      if (closing) throw new HttpError(503, shuttingDown);
      const session = store.create(input.harness, cwd, sessionDefaults.initialOptions(input.harness));
      return json(res, 200, { success: true, sessionId: session.id, harness: session.harness, cwd });
    }
    const permissionsRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/permissions$/.exec(path);
    if (permissionsRoute) {
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const session = store.sessions.get(permissionsRoute[1]);
      if (!session) throw new HttpError(404, 'Session not found.');
      const host = hostFor(session);
      if (method === 'GET') {
        authorizeRequest(token);
        return json(res, 200, await host.permissions(() => authorizeRequest(token)));
      }
      const input = await readJson(req, 256);
      if (Object.keys(input).length !== 1 || (input.profile !== null && !isPermissionProfile(input.profile))) {
        throw new HttpError(400, 'Expected a supported permission profile identifier or null.', { accepted: false });
      }
      const profile = input.profile ?? undefined;
      return json(res, 200, await host.configurePermissions(profile, verifyPermissionWrite(token, session.harness, profile)));
    }
    // A Pi session's background work (pi-background.ts): a command's log, a sub-agent's own session, a stop.
    const backgroundRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/background\/([^/]{1,128})\/(output|transcript|stop)$/.exec(path);
    if (backgroundRoute) {
      const [, id, taskId, part] = backgroundRoute;
      const session = store.sessions.get(id);
      if (!session || session.harness !== 'pi') throw new HttpError(404, 'Session not found.');
      if (part === 'stop') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        if (url.search) throw new HttpError(400, 'Stopping a background task does not accept query parameters.');
        authorizeRequest(token);
        const task = hosts.get(id)?.runningBackground(taskId);
        if (task?.kind !== 'bash' && task?.kind !== 'agent') {
          throw new HttpError(409, '任务已经结束，无需停止。', { ok: false, outcome: 'refused' });
        }
        await stopPiBackground(id, taskId, task.kind);
        return json(res, 200, { ok: true });
      }
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      const count = (name: string, max: number) => {
        const value = url.searchParams.get(name);
        const number = value === null ? undefined : Number(value);
        if (number !== undefined && (!/^\d{1,12}$/.test(value!) || number > max)) throw new HttpError(400, `Invalid ${name}.`);
        return number;
      };
      const result = part === 'output'
        ? await piBackgroundOutput(id, taskId, count('maxBytes', piOutputLimit) || piOutputLimit, count('before', Number.MAX_SAFE_INTEGER))
        : await piBackgroundTranscript(id, taskId, count('tail', piTranscriptRows) || piTranscriptRows);
      authorizeRequest(token);
      return json(res, 200, result);
    }
    const filesRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/(files|file-preview|file-image)$/.exec(path);
    if (filesRoute) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      const session = store.sessions.get(filesRoute[1]);
      if (!session) throw new HttpError(404, 'Session not found.');
      const route = filesRoute[2] as 'files' | 'file-preview' | 'file-image';
      const result = await readSessionFiles(workspace, session.cwd, url.search, route);
      authorizeRequest(token);
      return json(res, 200, result);
    }
    const uploadRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/uploads$/.exec(path);
    if (uploadRoute) {
      try {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        const session = store.sessions.get(uploadRoute[1]);
        if (!session) throw new HttpError(404, 'Session not found.');
        if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, readOnlySession);
        hostFor(session).authorizeCommand();
        const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
        if (type !== 'application/octet-stream') throw new HttpError(415, 'Expected application/octet-stream.');
        const names = url.searchParams.getAll('name');
        if (names.length !== 1) throw new HttpError(400, 'Expected one attachment filename.');
        if (Number(req.headers['content-length']) > maxUploadBytes) throw new HttpError(413, 'Attachment exceeds 10 MiB.');
        const verify = () => authorizeRequest(token);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          verify();
          size += chunk.length;
          if (size > maxUploadBytes) throw new HttpError(413, 'Attachment exceeds 10 MiB.');
          chunks.push(chunk);
        }
        verify();
        const savedPath = await storeUpload(workspace, session.cwd, names[0], Buffer.concat(chunks, size), verify);
        return json(res, 200, { path: savedPath });
      } catch (error) {
        if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
        throw error;
      }
    }
    const historyRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})(\/context)?$/.exec(path);
    if (historyRoute && !historyRoute[2] && method === 'DELETE') return removeSession(res, url, historyRoute[1]);
    if (historyRoute && method === 'GET') {
      const [, id, contextRoute] = historyRoute;
      if (!store.sessions.has(id)) throw new HttpError(404, 'Session not found.');
      const before = contextRoute ? url.searchParams.get('before') : undefined;
      const tail = Number(url.searchParams.get('tail') ?? '50');
      if ((contextRoute && !validId(before)) || !Number.isInteger(tail) || tail < 1 || tail > 200) throw new HttpError(400, 'Invalid history page.');
      const context = store.history(id, tail, before ?? undefined);
      // Replies recorded before the projection kept their model take it from the native transcript.
      const session = store.sessions.get(id)!;
      const messages = await withNativeModels({ id, harness: session.harness, runtimeDir: () => store.runtimeDir(id),
        claudeConfig: `${home}/.claude` }, context.messages);
      return json(res, 200, { sessionId: id, before, context: { ...context, messages } });
    }
    if (agent) {
      const [, id, action] = agent;
      const session = store.sessions.get(id);
      if (!session) throw new HttpError(404, 'Session not found.', { accepted: false });
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const host = hostFor(session);
      if (action === '/lease') return json(res, 200, { success: true, ...host.status() });
      const input = await readJson(req, maxSessionCommandBytes).catch((error: unknown) => {
        if (error instanceof HttpError) throw new HttpError(error.status, error.message, { accepted: false });
        throw error;
      });
      authorizeRequest(token);
      if (input.type === 'get_harness_options') {
        return json(res, 200, await host.harnessOptions(input.catalog === true, () => authorizeRequest(token)));
      }
      if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, readOnlySession, { accepted: false });
      admitWrite();
      switch (input.type) {
        case 'set_harness_options':
          return json(res, 200, await host.configureHarness(input.change, () => authorizeRequest(token)));
        case 'fork': {
          const { entryId } = input;
          if (!validId(entryId)) throw new HttpError(400, 'Invalid fork point.', { accepted: false });
          const pending = host.fork(verify => forkSession(store, session, entryId, () => {
            authorizeRequest(token);
            verify();
          }));
          forks.add(pending);
          try {
            const child = await pending;
            return json(res, 200, { success: true, sessionId: child.id, harness: child.harness, cwd: child.cwd });
          } finally { forks.delete(pending); }
        }
        case 'prompt': {
          const images = readImages(input.images);
          if (typeof input.message !== 'string' || input.message.length > 100_000 || input.message.includes('\0') ||
              (!input.message.trim() && !images.length)) {
            throw new HttpError(400, 'Prompt is empty or invalid.', { accepted: false });
          }
          if (input.editOf !== undefined) {
            if (!validId(input.editOf) || input.streamingBehavior !== undefined) throw new HttpError(400, 'Invalid message to edit from.', { accepted: false });
            const rowId = input.editOf;
            await host.edit(input.message, images, rowId, () => rewindSession(store, session, rowId), () => authorizeRequest(token));
          } else if (input.streamingBehavior === undefined) host.prompt(input.message, images);
          else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
            await host.deliver(input.message, input.streamingBehavior, images);
          } else throw new HttpError(400, 'Invalid prompt delivery mode.', { accepted: false });
          break;
        }
        case 'resume': await host.resume(); break;
        case 'abort': await host.abort(); break;
        case 'extension_ui_response':
          if (!validId(input.id)) throw new HttpError(400, 'Invalid input request ID.');
          await host.answer(input.id, input);
          break;
        default: throw new HttpError(400, 'Unsupported session command.', { accepted: false });
      }
      return json(res, 200, { success: true });
    }
    throw new HttpError(404, 'Not found.');
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    void handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
      else json(res, 500, { error: 'Workstation could not complete the request.' });
    });
  });

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    const harnessesClosed = harnesses.close();
    const accountClosed = claudeAccount.close();
    const githubClosed = github.close();
    // Terminals tell their pages why (an exit frame) before the streams end.
    const shellClosed = workspaceShell.close();
    hostMemory.stop();
    events.close();
    for (const host of hosts.values()) host.close();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled([harnessesClosed, accountClosed, githubClosed, shellClosed, ...forks]);
  }

  return { server, close };
}
