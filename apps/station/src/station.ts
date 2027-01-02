import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { matchWorkspace, nameProviders, workflowIdPattern } from '@polyforge/contract';
import { createGitHub, createHarnesses, createHostHealth, createHostUpdate, minimumHarnessVersions, savedRegistry, startDailyCleaning, startResourceSampler, watchHostMemory, type DebugSources } from '@polyforge/host/host';
import { hostTlsPaths } from '@polyforge/host';
import type { Adapter } from '@polyforge/session/host';
import { authorize } from '@polyforge/identity';
import { accountProviders, createHarnessAccounts, createHarnessQuota, createAntigravityAdapter, createCodexAdapter } from '@polyforge/session/host';
import { createClientState, type Config, createHarnessEnv, createModelConnections, piVariables, readHandoverSettings, readPublicSessions } from '@polyforge/settings/host';
import { createSettingsService } from './settings/settings-service.ts';
import { agentDraftRoot, createPiAdapter, createClaudeAdapter, createSessionDefaults, createSubagentSettings, isInternalSession } from '@polyforge/session/host';
import { type WorkspacePlace, hostPorts, isPreviewTarget, isFilesPath } from '@polyforge/files';
import { stationServices } from './services.ts';
import { offlinePf, pfEnv, withRegistry } from './assemble.ts';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { customWorkflowsDir } from '@polyforge/workflow/host';
import { refreshNotes, registeredWorkspacePaths, workspacePlaceId } from '@polyforge/workspace';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { createHostAihub, machineRemovals } from '@polyforge/hub/host';
import { emptyLocalCardFacts, RunsScope } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { HttpError, json, readJson, type Data } from './http.ts';
import { createHarnessInstructions, createHarnessMcp } from '@polyforge/session/host';
import { createRequestIds } from './request-ids.ts';
import { polyforgeDataRoot } from '@polyforge/session/host';
import type { Bus } from '@polyforge/events';
import { createEventStreams } from './event-stream.ts';
import { serveApp } from './static.ts';
import { validId, type Harness, type Session } from '@polyforge/session/host';
import { executionPages, stationWorkflow } from './faces/execution.ts';
import { butlerPf, laneCopyCwd } from '@polyforge/execution';
import { butlerPages } from './faces/butler.ts';
import { createLaneAnalysis } from './faces/lane-analysis.ts';
import { accounts, Auth, createDevices, createOrigins, createWorkspaces, sameOrigin, workspaceBusy } from './faces/accounts.ts';
import { automationPages } from './faces/automations.ts';
import { projectSettingsPages } from './faces/project-settings.ts';
import { host as hostPages, searchAgents, teamHub } from './faces/host.ts';
import { createNotices } from '@polyforge/messaging/host';
import { localPages } from './faces/local.ts';
import { files, createPreview, rawReply, serveFrame, createWww, WorkspaceShell } from './faces/files.ts';
import { dashboardPages } from './faces/dashboard.ts';
import { items } from './faces/items.ts';
import { mountedPages, pageFailure, pageKey, selectPage } from './faces/http.ts';
import type { scenario } from './faces/scenario.ts';
import type { PageCall, PageBindings } from './faces/page.ts';
import { harnessAccountPages } from './faces/harness-accounts.ts';
import { removedSession, sessionPages } from './faces/sessions.ts';
import { settingsPages } from './faces/settings.ts';
import { sharesPages } from './faces/shares.ts';
import { createMaintenance, writeRoute } from './maintenance.ts';

const loginRequired = '主机登录已失效，请重新登录。';
const shuttingDown = '主机正在关闭，请稍后再试。';
const embedded = new Set(['iframe', 'frame', 'object', 'embed', 'fencedframe']);

export function hostTlsProbe(state: string): { cert: string; key: string; found: 0 | 1 | 2 } {
  const { cert, key } = hostTlsPaths(state);
  return { cert, key, found: ((existsSync(cert) ? 1 : 0) + (existsSync(key) ? 1 : 0)) as 0 | 1 | 2 };
}

function readTlsPair(tls: { cert: string; key: string }): { key: Buffer; cert: Buffer } {
  try { return { key: readFileSync(tls.key), cert: readFileSync(tls.cert) }; }
  catch { throw new Error(`Cannot read the station TLS pair under ${dirname(tls.cert)}.`); }
}

function certExpiryDays(tls: { cert: string } | undefined): number | undefined {
  if (!tls) return undefined;
  try { return Math.ceil((new X509Certificate(readFileSync(tls.cert, 'utf8')).validToDate.getTime() - Date.now()) / 86_400_000); }
  catch { return undefined; }
}

export function workspaceRootsOf(file: ReturnType<typeof configFile>): () => readonly string[] {
  return () => registeredWorkspacePaths(file);
}

export function createStation({ config, adapters: nativeAdapters, harnesses: providedHarnesses, bus, resourceRoots, face, runtime }: {
  config: Config;
  adapters: Partial<Record<Harness, Adapter>> & { pi: Adapter; claude: Adapter };
  harnesses?: ReturnType<typeof createHarnesses>;
  bus?: Bus;
  resourceRoots?: { cgroup: string; proc: string };
  face?: ReturnType<typeof scenario>;
  runtime?: { launch?: EngineLaunch; log: EngineOptions['log']; env?: NodeJS.ProcessEnv };
}) {
  const startedAt = Date.now();
  const { state, workspace, web } = config;
  const factory = config.factoryWorkflows ?? 'workflows';
  const custom = config.customWorkflows ?? customWorkflowsDir(state);
  const pf = config.pfCalls ?? withRegistry(offlinePf());
  const file = configFile(pf.configPath);
  const roots = workspaceRootsOf(file);
  const harnesses = providedHarnesses ?? createHarnesses(config, undefined, undefined, undefined, { registeredWorkspaces: roots });
  const { executable } = harnesses;
  const allAdapters: Record<Harness, Adapter> = { pi: nativeAdapters.pi, claude: nativeAdapters.claude,
    antigravity: nativeAdapters.antigravity ?? createAntigravityAdapter(() => executable('antigravity'), state, () => harnesses.ready('antigravity')),
    codex: nativeAdapters.codex ?? createCodexAdapter(() => executable('codex'), state, () => harnesses.ready('codex')) };
  const origins = createOrigins(config.origin, { preview: config.previewOrigin, native: config.native });
  const auth = new Auth(config.password, state);
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  const aihub = createHostAihub({ file });
  const workspaces = createWorkspaces({ pf, root: workspace, state, installRoot: config.native?.installRoot,
    builtin: aihub.defaultHub, activity: {
    busy: path => workspaceBusy(services, path),
    sessions: path => [...store.sessions.values()].filter(s => inside(s.cwd, path) && !store.blank(s) && !isInternalSession(s)).length,
    stop: path => services.sessions.stopInside(path),
  } });
  function draftRoot(cwd: string): string | undefined {
    const drafts = join(existsSync(custom) ? realpathSync(custom) : custom, '_drafts');
    const [id] = relative(drafts, cwd).split(sep);
    return workflowIdPattern.test(id) ? join(drafts, id) : undefined;
  }
  function directoryRoot(cwd: string, history = false): string {
    if (cwd === workspace) return workspace;
    const draft = draftRoot(cwd) ?? agentDraftRoot(state, cwd);
    if (draft) return draft;
    const root = workspaces.workspaceOf(cwd) ?? (history ? workspaces.removedWorkspace(cwd)?.path : undefined);
    if (!root || workspaces.protectedPath(root)) throw new HttpError(403, '目录不在可用的工作空间内。');
    return root;
  }
  const readRoot = (cwd: string) => directoryRoot(cwd, true);
  const writeRoot = (cwd: string) => directoryRoot(cwd);
  const fileReadOnly = (cwd: string) => workspaces.deletedAt(cwd) ? removedSession : undefined;
  const darwinPty = config.native ? join(dirname(config.pf), 'pf-pty') : undefined;
  const accountsOf = accountProviders(executable, state, darwinPty);
  const harnessAccounts = createHarnessAccounts(accountsOf, token => auth.active(token));
  const harnessQuota = createHarnessQuota(accountsOf, harnessAccounts, join(state, 'harness-quota.json'));
  const devices = createDevices({ state, password: config.password, auth, primary: config.origin,
    ...(config.native?.tls && { ownCertPem: () => readFileSync(config.native!.tls!.cert, 'utf8') }), revoked: () => { revokeInactive(); } });
  const removals = machineRemovals();
  const github = createGitHub({ state, workspace, registeredWorkspaces: roots });
  const workspaceShell = new WorkspaceShell(workspace, token => auth.active(token), {
    ...darwinPty ? { darwinPty } : {},
    sessionRoot: cwd => {
      if (workspaces.deletedAt(cwd)) throw new HttpError(409, removedSession);
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用。');
      return writeRoot(cwd);
    },
  });
  const health = createHostHealth({ state, pf: config.pf, env: pfEnv(), harnessNode: () => harnesses.nodeView(),
    skills: () => services.sessions.skills.problems(),
    async origins() {
      return [{ id: 'npm', url: savedRegistry(state) }, { id: 'github', url: 'https://github.com/' }];
    },
    roots,
    ...(config.native && process.platform === 'linux' ? { nativeLinux: { port: config.port, installRoot: config.native.installRoot } } : {}),
    ...(config.native && process.platform === 'darwin' ? { nativeTailscale: { state, installRoot: config.native.installRoot } } : {}),
    certExpiry: () => certExpiryDays(config.native?.tls) });
  const hostUpdate = config.native ?
    createHostUpdate({ installRoot: config.native.installRoot, state, version: config.native.release.version }) : undefined;
  const preview = createPreview({ denied: [...hostPorts, config.port, ...(config.native ? [config.port + 1] : [])], workspace, previewOf: home => origins.previewOf(home) });
  const www = createWww({ workspaces: () => workspaces.registered() });
  const modelConnections = createModelConnections({ state, cwd: workspace, ready: harnesses.ready, minimumHarnessVersions,
    modelReferences: (provider, modelIds) => settings.modelReferences(provider, modelIds) });
  const clientState = createClientState(state);
  const harnessEnv = createHarnessEnv({ state });
  const harnessMcp = createHarnessMcp({ state, executable, piEnv: () => piVariables(state) });
  const harnessInstructions = createHarnessInstructions();
  const piConnectionNames = (): ReadonlyMap<string, string> => {
    try {
      return new Map(modelConnections.read().connections.filter(connection => connection.harness === 'pi').map(({ id, name }) => [id, name]));
    } catch { return new Map(); }
  };
  const piCatalog = allAdapters.pi.catalog;
  const namedAdapters: Record<Harness, Adapter> = { ...allAdapters, pi: { ...allAdapters.pi,
    ...(piCatalog && { catalog: async cwd => nameProviders(await piCatalog.call(allAdapters.pi, cwd), piConnectionNames()) }) } };
  const { adapters, ...sessionDefaults } = createSessionDefaults({ state, cwd: workspace, adapters: namedAdapters,
    readPiGatewayNames: piConnectionNames,
  });
  const subagentSettings = createSubagentSettings({ state, file, dataRoot: polyforgeDataRoot(homedir()),
    catalog: async () => await adapters.pi.catalog?.(workspace) ?? null,
    claudeCatalog: async () => await adapters.claude.catalog?.(workspace) ?? null });
  void subagentSettings.refresh();
  const home = homedir();
  const settings = createSettingsService({ pf, cwd: workspace, state,
    selectPi: () => executable('pi'), catalogClaude: cwd => adapters.claude.catalog?.(cwd),
    catalogAgy: cwd => adapters.antigravity.catalog?.(cwd), catalogCodex: cwd => adapters.codex.catalog?.(cwd), piConnectionNames,
    engineIssue: config.engineDown, onCellsChanged: () => workspaces.invalidate(), onSharingChanged: () => services.office.sessionsChanged() });
  const launch = runtime?.launch;
  const stepAdapters: Partial<Record<Harness, Adapter>> = {
    ...(launch?.piBin && { pi: createPiAdapter(() => launch.piBin) }),
    ...(launch?.claudeBin && { claude: createClaudeAdapter(() => launch.claudeBin, state) }),
  };
  const services = stationServices({ state, workspace, skill: config.skill, home, adapters, stepAdapters,
    workflowCopyDir: id => laneCopyCwd(custom, id),
    limits: { stallWindowMs: launch?.stallWindowMs || undefined, stepTimeoutMs: launch?.stepTimeoutMs || undefined },
    workspaceFor(session) {
      const refusal = fileReadOnly(session.cwd);
      if (refusal) throw new HttpError(409, refusal, { accepted: false });
      return writeRoot(session.cwd);
    },
    onKilled: () => void hostMemory.check().catch(() => undefined),
    onBackground: (session, task) => events.broadcast({ type: 'background', session: session.id, task }),
    workspaces: { of: cwd => workspaces.workspaceOf(cwd), protectedPath: root => workspaces.protectedPath(root),
      projects: async path => (await workspaces.scope.pairs(path))!.map(({ profile, project }) => `${profile}/${project}`),
      disabledAt: cwd => workspaces.disabledAt(cwd), deletedAt: cwd => workspaces.deletedAt(cwd), roots,
      bound: async () => (await workspaces.scope.pairs())!.map(({ profile: hub, project, workspace }) => ({ hub, project, workspace })),
      pairs: () => workspaces.pairs() },
    busyOutside: path => workspaceShell.openIn(path),
    initialOptions: harness => sessionDefaults.initialOptions(harness),
    publicByDefault: () => readPublicSessions(state),
    onEnd: id => events.endSession(id),
    onHost: id => events.follow(id),
    onFork: fork => { forks.add(fork); void fork.finally(() => forks.delete(fork)).catch(() => {}); },
    disabled: path => workspaces.disabledAt(path), handbook: butlerPf(pf).handbook,
    threshold: () => readHandoverSettings(state).handoverThreshold,
  }, bus, runtime?.log, launch?.maxConcurrentJobs || undefined);
  const { store, hosts, hostFor } = services.sessions;
  const { lanes, shares: workflowShares, handbook } = stationWorkflow(factory, custom, services.sessions);
  const settled = lanes.reconcile()
    .catch(error => runtime?.log?.(`workflows ${custom}: ${errorText(error)}`));
  const catalogsChanged = <T>(result: T): T => {
    for (const host of hosts.values()) host.forgetCatalog();
    return result;
  };
  harnesses.onSettled(() => catalogsChanged(undefined));
  const readHost = (session: Session) => session.dispatch === 'step' ? hosts.get(session.id) : hostFor(session);
  const events = createEventStreams({ bus: services.bus, active: token => auth.active(token),
    device: token => devices.sessionDevice(token) !== undefined, session: id => store.sessions.get(id), place: id => filePlace(id),
    host: session => readHost(session), shells: workspaceShell,
    backgrounds: () => [...hosts].flatMap(([session, host]) => host.backgroundTasks().map(task => ({ session, task }))) });
  function revokeInactive(eventsToo = true) {
    harnessAccounts.revokeInactive();
    workspaceShell.revokeInactive();
    if (eventsToo) events.revokeInactive();
  }
  let butlerAlign: ReturnType<typeof setTimeout> | undefined;
  const alignButlers = () => {
    if (closing || butlerAlign) return;
    butlerAlign = setTimeout(() => { butlerAlign = undefined; void services.reconcile(); }, 2_000);
    butlerAlign.unref?.();
  };
  harnesses.onSettled(alignButlers);
  const workspacePlaces = (): WorkspacePlace[] =>
    (workspaces.registered() ?? []).map(({ path, name }) => ({ id: workspacePlaceId(path), name, path }));
  const filePlace = (id: string): { cwd: string } | undefined => {
    const session = store.sessions.get(id);
    if (session || !id.startsWith('workspace-')) return session;
    const place = workspacePlaces().find(item => item.id === id);
    return place && { cwd: place.path };
  };
  const hostMemory = watchHostMemory(frame => events.broadcast(frame), resourceRoots);
  const resourceSampler = startResourceSampler(resourceRoots);
  const dailyCleaning = startDailyCleaning({ pf: config.pf, env: pfEnv(), log: line => console.log(line) });
  for (const root of pf.configPath ? roots() : []) {
    try { refreshNotes(root); } catch (error) { console.warn(`[workspace] ${root} 的说明没有刷新：${errorText(error)}`); }
  }
  const forks = new Set<Promise<Session>>();
  const requestIds = createRequestIds();
  function requestKey(req: IncomingMessage): string | undefined {
    const matched = origins.match(req);
    if (isPreviewTarget(req.url) || matched?.previewOf) return;
    const id = req.headers['idempotency-key'];
    if (req.method === 'GET' || req.method === 'HEAD' || id === undefined) return;
    if (!validId(id)) throw new HttpError(400, 'Invalid Idempotency-Key.', { accepted: false, ok: false, outcome: 'refused' });
    const token = auth.authenticated(req);
    return token && `${token}\0${req.method} ${req.url}\0${id}`;
  }
  let closing = false;
  const { writes, held, hostHolds, currentMaintenance, maintenancePage } = createMaintenance({
    harnesses, workspaceShell, harnessAccounts, github, hosts, authorizeRequest });

  // Reading must change nothing: currentMaintenance would drop the lease, hostFor would make a host.
  const debugSources: DebugSources = {
    startedAt,
    maintenance: held,
    holds: hostHolds,
    streams: (token, self) => events.debug(token, self),
    terminals: () => ({ running: workspaceShell.running, detached: workspaceShell.detached }),
    sessions: () => [...hosts.values()].map(host => host.debug()),
  };

  function authorizeRequest(token: string): void {
    if (!auth.active(token)) throw new HttpError(401, loginRequired, { accepted: false });
    if (closing) throw new HttpError(503, shuttingDown, { accepted: false });
  }

  function admit(req: IncomingMessage, refused: (status: number, message: string, extra?: Data) => HttpError):
    { origin: URL; url: URL; previewOf?: URL } {
    if (closing) throw refused(503, shuttingDown);
    const matched = origins.match(req);
    if (!matched) throw refused(403, '请求的 Host 地址不属于此主机。');
    const { origin, previewOf } = matched;
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw refused(400, '请求路径无效。');
    return { origin, url: new URL(req.url, origin), ...(previewOf && { previewOf }) };
  }

  /** A dev page in a frame of the host origin would be the host page's own origin, so any frame is refused. */
  function previewRefusal(req: IncomingMessage, origin: URL): 403 | undefined {
    if (!sameOrigin(req, origin) || embedded.has(String(req.headers['sec-fetch-dest']))) return 403;
  }

  function previewOriginRefusal(req: IncomingMessage, origin: URL, home: URL, frame: boolean): 403 | undefined {
    const dest = req.headers['sec-fetch-dest'];
    const sameSite = (req.method === 'GET' || req.method === 'HEAD') && req.headersDistinct.origin === undefined &&
      req.headers['sec-fetch-site'] === 'same-site' && req.headers['sec-fetch-mode'] === 'navigate' &&
      (dest === 'document' || (frame && dest === 'iframe'));
    if (!sameOrigin(req, origin) && !sameSite) return 403;
  }

  const previewPages: PageBindings = {
    'GET /frame/': previewOrigin,
    'HEAD /frame/': previewOrigin,
    'GET /frame/frame.js': previewOrigin,
    'HEAD /frame/frame.js': previewOrigin,
    'GET /files': previewOrigin,
    'HEAD /files': previewOrigin,
    'GET /files/{path...}': previewOrigin,
    'HEAD /files/{path...}': previewOrigin,
    '* /preview/{path...}': previewOrigin,
  };
  const sessionFace = sessionPages({ sessions: services.sessions, automations: services.automations, events, workspaces, workspacePlaces, filePlace, readRoot, writeRoot, readHost });
  const accountFace = harnessAccountPages({ harnessAccounts, harnessQuota, sessions: services.sessions, catalogsChanged });
  const pages: PageBindings = {
    ...executionPages(services, { lanes, settled }), ...face?.pages,
    'GET /': redirect,
    'HEAD /': redirect,
    'GET /app': app,
    'HEAD /app': app,
    'GET /app/{path...}': app,
    'HEAD /app/{path...}': app,
    'GET /files': redirectFiles,
    'HEAD /files': redirectFiles,
    'GET /files/{path...}': redirectFiles,
    'HEAD /files/{path...}': redirectFiles,
    '* /preview/{path...}': proxy,
    'GET /api/version': ({ res }) => json(res, 200, config.native!.release),
    ...accounts(pf, workspace, aihub.defaultHub, workspaces, devices, removals.add),
    ...sharesPages({
      pf, cwd: workspace, builtin: aihub.defaultHub, settled,
      agents: services.sessions.agents.shares, skills: services.sessions.skills.shares,
      workflows: workflowShares, automations: services.automations.shares,
    }),
    ...dashboardPages({
      pf,
      cwd: workspace,
      state,
      builtin: aihub.defaultHub,
      services,
      harnessAccounts,
      harnessQuota,
    }),
    ...items(pf, workspace, workspaces.scope, aihub.defaultHub, { machinesRevision: removals.count, localCards: profile => services.hubs.get(profile)?.cardFacts?.() ?? emptyLocalCardFacts(),
      listLanes: () => settled.then(() => lanes.list()), runs: () => services.cells().has(RunsScope.hub) ? services.runs().open() : [],
      retryClaimed: (profile, wi) => services.hubs.get(profile)?.retryClaimed?.(wi), closed: services.sources.closed }),
    ...files(preview, readRoot, writeRoot, filePlace, fileReadOnly),
    ...hostPages(pf, workspace, workspaces.scope, state, github, health, debugSources, resourceSampler,
      { drafts: services.drafts, connection: profile => services.hubs.get(profile)?.client }, hostUpdate, resourceRoots),
    ...localPages({ directory: services.directory, mailbox: services.mailbox, office: services.office, drafts: services.drafts, sessions: services.sessions, events: services.events, rounds: services.rounds, liaison: services.liaison,
      notices: createNotices({ mailbox: services.mailbox, session: services.sessionNamed }),
      scope: workspaces.scope, workspaceOf: workspaces.workspaceOf, hubs: () => services.hubs, defaultHub: aihub.defaultHub,
      ticketSlug: services.ticketSlug,
      who: ({ profile, cwd, signal }) => teamHub(pf, profile).who({ cwd, projects: [], signal }),
      searchAgents: searchAgents(pf) }),
    ...createLaneAnalysis({ pf, scope: workspaces.scope }),
    ...butlerPages(services, state, handbook),
    ...projectSettingsPages(services, pf.configPath || defaultConfigPath(), async () => (await lanes.list()).map(({ name }) => name)),
    ...sessionFace.pages, ...automationPages({ automations: services.automations }),
    'POST /api/workstation/maintenance': maintenancePage,
    ...settingsPages({ harnesses, pi: allAdapters.pi, modelConnections, harnessEnv, harnessMcp, harnessInstructions, subagentSettings, sessionDefaults,
      agents: services.sessions.agents, skills: services.sessions.skills, settings, clientState, native: !!config.native, catalogsChanged }),
    'GET /api/workstation/terminals': terminals,
    'DELETE /api/workstation/terminals': terminals,
    ...accountFace.pages,
    'GET /api/web-auth': webAuth,
    'POST /api/web-auth': webAuth,
    'DELETE /api/web-auth': webAuth,
  };

  async function terminals(call: PageCall) {
    const { res, url } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Terminals do not accept query parameters.');
    if (method === 'GET') return json(res, 200, { running: workspaceShell.running });
    return json(res, 200, { ok: true, closed: await workspaceShell.closeAll() });
  }

  async function webAuth(call: PageCall) {
    const { req, res, origin } = call;
    const method = call.operation.method;
    if (method === 'GET') {
      const token = auth.authenticated(req);
      const device = devices.sessionDevice(token);
      devices.refresh(req, token, res, origin);
      return json(res, 200, { enabled: true, authenticated: !!token, ...(device && { device }) });
    }
    if (method === 'DELETE') {
      auth.logout(req, res, origin);
      revokeInactive();
      return json(res, 200, { ok: true });
    }
    const checkLimit = () => {
      const retry = auth.retryAfter(origin);
      if (!retry) return;
      res.setHeader('retry-after', retry);
      throw new HttpError(429, 'Too many login attempts.');
    };
    checkLimit();
    const { password } = await readJson(req);
    checkLimit();
    if (!auth.login(req, res, password, origin)) throw new HttpError(401, 'Incorrect workstation password.');
    revokeInactive(false);
    return json(res, 200, { ok: true });
  }

  function redirect({ res, url }: PageCall) {
    if (!web) throw new HttpError(404, 'Not found.');
    res.writeHead(302, { location: `/app/${url.search}` }).end();
  }

  function app({ req, res, url, origin }: PageCall) {
    if (!web) throw new HttpError(404, 'Not found.');
    res.setHeader('content-security-policy', `frame-src ${origins.previewOf(origin)?.origin ?? "'none'"}`);
    return serveApp(req, res, web, url);
  }

  function redirectFiles({ req, res, url, origin }: PageCall) {
    return www.redirect(req, res, url, origins.previewOf(origin));
  }

  function proxy({ req, res, url, origin }: PageCall) {
    return preview.serve(req, res, url, origin);
  }

  function previewOrigin({ req, res, url, origin, home }: PageCall) {
    if (!home) throw new HttpError(404, 'Not found.');
    if (isFilesPath(url.pathname)) return www.serve(req, res, url, home);
    return url.pathname.startsWith('/frame/') ? serveFrame(req, res, url, home) : preview.serve(req, res, url, origin, home);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    const write = method !== 'GET' && method !== 'HEAD';
    const refused = (status: number, message: string, extra: Data = {}) =>
      new HttpError(status, message, write ? { ...extra, ok: false, outcome: 'refused' } : extra);
    const { origin, url, previewOf } = admit(req, refused);
    const path = url.pathname;
    const face = previewOf ? 'preview' : 'http';
    const api = !previewOf && path.startsWith('/api/');
    if (api && !sameOrigin(req, origin)) throw refused(403, '请求来源不被允许。');
    const token = auth.authenticated(req, previewOf) ?? '';
    const principal = { kind: !token ? 'none' as const : devices.sessionDevice(token) ? 'device' as const : 'user' as const };
    const match = selectPage(face, method!, path, !!config.native);
    if (!match) {
      if (api && !token) throw refused(401, loginRequired, { accepted: false });
      throw refused(404, 'Not found.');
    }
    const { operation, params } = match;
    const handler = (previewOf ? previewPages : pages)[pageKey(operation)];
    if (!handler) throw new HttpError(404, 'Not found.');
    const allowed = authorize(principal, operation);
    if (previewOf || handler === proxy) {
      const reason = previewOf ? previewOriginRefusal(req, origin, previewOf, path.startsWith('/frame/')) : previewRefusal(req, origin);
      const denial = reason ?? (allowed ? undefined : 401);
      if (denial) return previewOf && isFilesPath(path) ? www.refusePage(res, denial, previewOf) : preview.refusePage(res, denial, previewOf);
    } else if (!allowed) {
      if (!token) throw refused(401, loginRequired, { accepted: false });
      if (path === '/api/devices/pairing') throw refused(403, '只有用主机密钥登录的页面能添加手机。', { code: 'pairing-needs-host-key' });
      if (path === '/api/settings/harness-instructions') throw new HttpError(403, 'AGENTS.md 请在电脑上编辑。');
      throw refused(403, '请用主机密钥登录。');
    }
    if (principal.kind === 'device' && typeof params.id === 'string' && store.sessions.get(params.id)?.kind === 'workflow') {
      throw refused(403, '工作流会话只能在主机上打开。', { code: 'workflow-session-host-only' });
    }
    const run = () => handler({ operation, principal, params, req, res, url, origin, home: previewOf, token, verify: () => authorizeRequest(token), admitWrite });
    let writing: { route: string; since: number } | undefined;
    function admitWrite() {
      try { authorizeRequest(token); } catch (error) {
        throw error instanceof HttpError ? refused(error.status, error.message, error.extra) : error;
      }
      if (currentMaintenance()) {
        if (!req.complete) res.setHeader('connection', 'close');
        throw refused(409, '主机正在维护，请稍后再试。', { accepted: false });
      }
      writing ??= { route: writeRoute(path), since: Date.now() };
      writes.add(writing);
    };
    if (!api || operation.allow.includes('none') || handler === maintenancePage) return run();
    try {
      if (method !== 'GET' && method !== 'HEAD' && handler !== sessionFace.agent && handler !== accountFace.quotaAction &&
          !(handler === sessionFace.streamAction && !path.endsWith('/shell'))) admitWrite();
      await run();
    } finally {
      if (writing) {
        writes.delete(writing);
        alignButlers();
      }
    }
  }

  // shouldUpgradeCallback is Node 24's and not in @types/node 22, so it is passed as a variable.
  const tls = config.native?.tls;
  const serverOptions = { headersTimeout: 15_000, keepAliveTimeout: 30_000, shouldUpgradeCallback: (req: IncomingMessage) => isPreviewTarget(req.url),
    ...(tls ? readTlsPair(tls) : {}) };
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    void Promise.resolve().then(() => requestIds.run(requestKey(req), res, () => handle(req, res), pageFailure)).catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const { status, value } = pageFailure(error);
      json(res, status, value);
    });
  };
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    try {
      const { origin, url, previewOf } = admit(req, (status, message) => new HttpError(status, message));
      const match = selectPage(previewOf ? 'preview' : 'http', 'UPGRADE', url.pathname, !!config.native);
      if (!match) return rawReply(socket, 404, 'Not found.');
      const token = auth.authenticated(req, previewOf);
      const allowed = authorize({ kind: !token ? 'none' : devices.sessionDevice(token) ? 'device' : 'user' }, match.operation);
      const refusal = (previewOf ? previewOriginRefusal(req, origin, previewOf, false) : previewRefusal(req, origin)) ?? (allowed ? undefined : 401);
      if (refusal) return rawReply(socket, refusal, refusal === 401 ? loginRequired : '请求来源不被允许。');
      void preview.upgrade(req, socket, head, url, origin).catch(() => socket.destroy());
    } catch (error) {
      const { status, value } = pageFailure(error);
      rawReply(socket, status, String(value.error));
    }
  };
  const server = (tls ? createHttpsServer(serverOptions, onRequest) : createServer(serverOptions, onRequest)).on('upgrade', onUpgrade);
  const previewServer = config.native ?
    (tls ? createHttpsServer(serverOptions, onRequest) : createServer(serverOptions, onRequest)).on('upgrade', onUpgrade) : undefined;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    services.sessions.stopTimers();
    services.libraryEvents.stop();
    const automationsClosed = services.automations.stop();
    const harnessesClosed = harnesses.close();
    const accountsClosed = harnessAccounts.close();
    const quotaClosed = harnessQuota.close();
    const githubClosed = github.close();
    const healthClosed = health.close();
    hostUpdate?.close();
    const shellClosed = workspaceShell.close();
    hostMemory.stop();
    resourceSampler.stop();
    dailyCleaning.stop();
    events.close();
    clearTimeout(butlerAlign);
    const closingHosts = [services.sessions.closeTryouts(), ...Array.from(hosts.values(), host => host.close())];
    preview.close();
    await Promise.all([server, previewServer].map(listener => new Promise<void>(resolve => {
      if (!listener) return resolve();
      listener.close(() => resolve());
      listener.closeAllConnections();
    })));
    await Promise.allSettled([automationsClosed, harnessesClosed, accountsClosed, quotaClosed, githubClosed, healthClosed, shellClosed, ...closingHosts, ...forks, settled]);
  }

  void services.catchUp();
  const operations = mountedPages(pages, previewPages, onUpgrade);
  return { server, previewServer, close, origins, operations, services };
}
