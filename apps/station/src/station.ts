import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { matchWorkspace, nameProviders, workflowIdPattern } from '@polyforge/contract';
import { createGitHub, createHostHealth, createHostUpdate, startDailyCleaning, startResourceSampler, watchHostMemory, type DebugSources } from '@polyforge/host/station';
import { hostTlsPaths } from '@polyforge/host';
import type { Adapter } from '@polyforge/session/service';
import { authorize } from '@polyforge/identity';
import { accountProviders, createHarnessAccounts, createHarnessQuota, createAntigravityAdapter } from '@polyforge/session/service';
import { createClientState, type Config, createHarnessEnv, createModelConnections } from '@polyforge/settings/service';
import { createSettingsService } from './settings/settings-service.ts';
import { createPiAdapter, createClaudeAdapter, createSessionDefaults, createSubagentSettings, minimumHarnessVersions } from '@polyforge/session/service';
import { workspacePlaceId, type WorkspacePlace, hostPorts, isPreviewTarget, isFilesPath } from '@polyforge/files';
import { createHarnesses } from '@polyforge/session/service';
import { stationServices } from './services.ts';
import { offlinePf, pfEnv, withRegistry } from './assemble.ts';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { customWorkflowsDir, workflow } from '@polyforge/workflow';
import { refreshNotes, registeredWorkspacePaths } from '@polyforge/workspace';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { createHostAihub } from '@polyforge/hub/host';
import { emptyLocalCardFacts } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { createHarnessInstructions } from '@polyforge/session/service';
import { createRequestIds } from './request-ids.ts';
import { linkSessionSkills, skillProblems } from '@polyforge/session/service';
import { polyforgeDataRoot } from '@polyforge/session/service';
import type { Bus } from '@polyforge/events';
import { createEventStreams } from './event-stream.ts';
import { serveApp } from './static.ts';
import { validId } from '@polyforge/session/service';
import type { Harness, Session } from '@polyforge/session/service';
import { executionPages } from './faces/execution.ts';
import { butlerPf, laneCopyCwd, laneSessionPort } from '@polyforge/execution';
import { butlerPages } from './faces/butler.ts';
import { createLaneAnalysis } from './faces/lane-analysis.ts';

import { accounts, Auth, createDevices, createOrigins, createWorkspaces, sameOrigin } from './faces/accounts.ts';
import { projectSettingsPages } from './faces/project-settings.ts';
import { host as hostPages, searchAgents, teamHub } from './faces/host.ts';
import { createAgentIndex } from '@polyforge/messaging/station';
import { localPages } from './faces/local.ts';
import { files, createPreview, rawReply, serveFrame, createWww, WorkspaceShell } from './faces/files.ts';
import { items } from './faces/items.ts';
import { mountedPages, pageFailure, pageKey, selectPage } from './faces/http.ts';
import type { scenario } from './faces/scenario.ts';
import type { PageCall, PageBindings } from './faces/page.ts';
import { harnessAccountPages } from './faces/harness-accounts.ts';
import { removedSession, sessionPages } from './faces/sessions.ts';
import { settingsPages } from './faces/settings.ts';
import { createMaintenance, writeRoute } from './maintenance.ts';

// Shown by clients as they are.
const loginRequired = '主机登录已失效，请重新登录。';
const shuttingDown = '主机正在关闭，请稍后再试。';
/** Fetch Metadata destinations that embed the answer in another page. */
const embedded = new Set(['iframe', 'frame', 'object', 'embed', 'fencedframe']);

/** Passed to readConfig, as settings imports no host package. */
export function hostTlsProbe(state: string): { cert: string; key: string; found: 0 | 1 | 2 } {
  const { cert, key } = hostTlsPaths(state);
  return { cert, key, found: ((existsSync(cert) ? 1 : 0) + (existsSync(key) ? 1 : 0)) as 0 | 1 | 2 };
}

/** A pair that went missing since readConfig saw it is a boot failure that names the directory to fix. */
function readTlsPair(tls: { cert: string; key: string }): { key: Buffer; cert: Buffer } {
  try { return { key: readFileSync(tls.key), cert: readFileSync(tls.cert) }; }
  catch { throw new Error(`Cannot read the station TLS pair under ${dirname(tls.cert)}.`); }
}

/** undefined for a host without a pair, or one that stopped reading. */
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
    antigravity: nativeAdapters.antigravity ?? createAntigravityAdapter(() => executable('antigravity'), state, () => harnesses.ready('antigravity')) };
  const origins = createOrigins(config.origin, { preview: config.previewOrigin, native: config.native });
  const auth = new Auth(config.password, state);
  // A running session or an open terminal in a workspace's folder holds back its deregistration; its sessions are kept.
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  const aihub = createHostAihub({ file });
  const workspaces = createWorkspaces({ pf, root: workspace, state, installRoot: config.native?.installRoot,
    builtin: aihub.defaultHub, activity: {
    busy: path => services.sessions.busyHolds(path),
    sessions: path => [...store.sessions.values()].filter(session => inside(session.cwd, path)).length,
    stop: path => services.sessions.stopInside(path),
  } });
  // An edit copy's session works outside every workspace. The path alone decides: a saved or discarded copy's session stays readable.
  function draftRoot(cwd: string): string | undefined {
    const drafts = join(existsSync(custom) ? realpathSync(custom) : custom, '_drafts');
    const [id] = relative(drafts, cwd).split(sep);
    return workflowIdPattern.test(id) ? join(drafts, id) : undefined;
  }
  function directoryRoot(cwd: string, history = false): string {
    if (cwd === workspace) return workspace;
    const draft = draftRoot(cwd);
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
  // Claim and device login run before the session check. A removed device's streams, terminals and harness sign-ins end
  // at once.
  const devices = createDevices({ state, password: config.password, auth, primary: config.origin,
    ...(config.native?.tls && { ownCertPem: () => readFileSync(config.native!.tls!.cert, 'utf8') }), revoked: () => { revokeInactive(); } });
  // This host's gh and its github.com login, shared with the terminal and the steps.
  const github = createGitHub({ state, workspace, registeredWorkspaces: roots });
  const workspaceShell = new WorkspaceShell(workspace, token => auth.active(token), {
    ...darwinPty ? { darwinPty } : {},
    sessionRoot: cwd => {
      if (workspaces.deletedAt(cwd)) throw new HttpError(409, removedSession);
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用。');
      return writeRoot(cwd);
    },
  });
  // Only a signed-in page can read host health; step agents have no host login cookie.
  const health = createHostHealth({ state, pf: config.pf, env: pfEnv(), harnessNode: () => harnesses.nodeView(),
    skills: async () => skillProblems(await sessionSkills, home),
    async origins() {
      const { savedRegistry } = await import('@polyforge/session/service');
      return [{ id: 'npm', url: savedRegistry(state) }, { id: 'github', url: 'https://github.com/' }];
    },
    roots,
    ...(config.native && process.platform === 'linux' ? { nativeLinux: { port: config.port, installRoot: config.native.installRoot } } : {}),
    ...(config.native && process.platform === 'darwin' ? { nativeTailscale: { state, installRoot: config.native.installRoot } } : {}),
    certExpiry: () => certExpiryDays(config.native?.tls) });
  const hostUpdate = config.native ?
    createHostUpdate({ installRoot: config.native.installRoot, state, version: config.native.release.version }) : undefined;
  // Behind the host login, and never to the host's own services. Step agents hold no host login, so none reaches these,
  // the preview origins included.
  const preview = createPreview({ denied: [...hostPorts, config.port, ...(config.native ? [config.port + 1] : [])], workspace, previewOf: home => origins.previewOf(home) });
  // On the preview origins only. Step agents hold no host login, so none reaches it.
  const www = createWww({ workspaces: () => workspaces.registered() });
  const modelConnections = createModelConnections({ state, cwd: workspace, ready: harnesses.ready, minimumHarnessVersions,
    modelReferences: (provider, modelIds) => settings.modelReferences(provider, modelIds) });
  const clientState = createClientState(state);
  const harnessEnv = createHarnessEnv({ state });
  const harnessInstructions = createHarnessInstructions();
  // Empty when the connections cannot be read.
  const piConnectionNames = (): ReadonlyMap<string, string> => {
    try {
      return new Map(modelConnections.read().connections.filter(connection => connection.harness === 'pi').map(({ id, name }) => [id, name]));
    } catch { return new Map(); }
  };
  // A session's model menu names a managed connection's models by the connection, not by its provider key.
  const piCatalog = allAdapters.pi.catalog;
  const namedAdapters: Record<Harness, Adapter> = { ...allAdapters, pi: { ...allAdapters.pi,
    ...(piCatalog && { catalog: async cwd => nameProviders(await piCatalog.call(allAdapters.pi, cwd), piConnectionNames()) }) } };
  const { adapters, ...sessionDefaults } = createSessionDefaults({ state, cwd: workspace, adapters: namedAdapters,
    readPiGatewayNames: piConnectionNames,
  });
  // Published where the Pi extensions read it.
  const subagentSettings = createSubagentSettings({ state, file, dataRoot: polyforgeDataRoot(homedir()),
    catalog: async () => await adapters.pi.catalog?.(workspace) ?? null,
    claudeCatalog: async () => await adapters.claude.catalog?.(workspace) ?? null });
  void subagentSettings.refresh();
  // Every start links the Bundle's polyforge skill, so after a Bundle switch the links move to the new release's copy.
  const home = homedir();
  const sessionSkills = config.skill ? linkSessionSkills({ skill: config.skill, home }) : Promise.resolve([]);
  const settings = createSettingsService({ pf, cwd: workspace,
    selectPi: () => executable('pi'), catalogClaude: cwd => adapters.claude.catalog?.(cwd),
    catalogAgy: cwd => adapters.antigravity.catalog?.(cwd), piConnectionNames,
    engineIssue: config.engineDown, onCellsChanged: () => workspaces.invalidate() });
  const launch = runtime?.launch;
  const stepAdapters: Partial<Record<Harness, Adapter>> = {
    ...(launch?.piBin && { pi: createPiAdapter(() => launch.piBin) }),
    ...(launch?.claudeBin && { claude: createClaudeAdapter(() => launch.claudeBin, state) }),
  };
  const services = stationServices({ state, workspace, adapters, stepAdapters,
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
      disabledAt: cwd => workspaces.disabledAt(cwd), deletedAt: cwd => workspaces.deletedAt(cwd), roots },
    busyOutside: path => workspaceShell.openIn(path),
    initialOptions: harness => sessionDefaults.initialOptions(harness),
    onEnd: id => events.endSession(id),
    onFork: fork => { forks.add(fork); void fork.finally(() => forks.delete(fork)).catch(() => {}); },
  }, bus, runtime?.log, launch?.maxConcurrentJobs || undefined);
  const { store, hosts, hostFor } = services.sessions;
  // A save or rename cut off by a kill is put right once, before the first page reads the workflows.
  const { lanes, handbook } = workflow({ factory, custom, sessions: laneSessionPort(services.sessions) });
  const settled = lanes.reconcile()
    .catch(error => runtime?.log?.(`workflows ${custom}: ${errorText(error)}`));
  // A settings write can change any session's catalog; the next read of each is fresh.
  const catalogsChanged = <T>(result: T): T => {
    for (const host of hosts.values()) host.forgetCatalog();
    return result;
  };
  // An install or update ends after its request: the catalogs change with the harness binary.
  harnesses.onSettled(() => catalogsChanged(undefined));
  // A Step session's read-only watch and lease see only a host its dispatch already started; other sessions create theirs.
  const readHost = (session: Session) => session.dispatch === 'step' ? hosts.get(session.id) : hostFor(session);
  const events = createEventStreams({ bus: services.bus, active: token => auth.active(token),
    device: token => devices.sessionDevice(token) !== undefined, session: id => store.sessions.get(id),
    host: session => readHost(session), shells: workspaceShell,
    backgrounds: () => [...hosts].flatMap(([session, host]) => host.backgroundTasks().map(task => ({ session, task }))) });
  function revokeInactive(eventsToo = true) {
    harnessAccounts.revokeInactive();
    workspaceShell.revokeInactive();
    if (eventsToo) events.revokeInactive();
  }
  services.disabled = path => workspaces.disabledAt(path);
  services.handbook = butlerPf(pf).handbook;
  // Mapping, model and Harness changes all arrive as writes: each one lets the butlers line up with them again.
  let butlerAlign: ReturnType<typeof setTimeout> | undefined;
  const alignButlers = () => {
    if (closing || butlerAlign) return;
    butlerAlign = setTimeout(() => { butlerAlign = undefined; void services.reconcile(); }, 2_000);
    butlerAlign.unref?.();
  };
  harnesses.onSettled(alignButlers);
  // Besides a session's directory, the files panel reads another workspace's folder, where a reply's file link was
  // found.
  const workspacePlaces = (): WorkspacePlace[] =>
    (workspaces.registered() ?? []).map(({ path, name }) => ({ id: workspacePlaceId(path), name, path }));
  /** A session's directory, or a registered workspace's folder. */
  const filePlace = (id: string): { cwd: string } | undefined => {
    const session = store.sessions.get(id);
    if (session || !id.startsWith('workspace-')) return session;
    const place = workspacePlaces().find(item => item.id === id);
    return place && { cwd: place.path };
  };
  // An OOM kill in the host's cgroup tells every open page.
  const hostMemory = watchHostMemory(frame => events.broadcast(frame), resourceRoots);
  const resourceSampler = startResourceSampler(resourceRoots);
  const dailyCleaning = startDailyCleaning({ pf: config.pf, env: pfEnv(), log: line => console.log(line) });
  // Without a config of its own (a test's station) `roots` answers the account's: their files are not this station's to write.
  for (const root of pf.configPath ? roots() : []) {
    try { refreshNotes(root); } catch (error) { console.warn(`[workspace] ${root} 的说明没有刷新：${errorText(error)}`); }
  }
  const forks = new Set<Promise<Session>>();
  // A write sent again with its request ID after its answer was lost runs once.
  const requestIds = createRequestIds();
  /** Scoped to the login and route; none for a read, a request without one or before a login. */
  function requestKey(req: IncomingMessage): string | undefined {
    // A preview's Idempotency-Key is the dev server's own; a preview origin keeps no write of the host's.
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

  // For the 调试 panel: reading changes nothing. The lease is compared, never dropped (currentMaintenance would), and
  // only the hosts already made are listed (hostFor would make one).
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

  /** What every request, and every preview upgrade, passes before any route. */
  function admit(req: IncomingMessage, refused: (status: number, message: string, extra?: Data) => HttpError):
    { origin: URL; url: URL; previewOf?: URL } {
    if (closing) throw refused(503, shuttingDown);
    const matched = origins.match(req);
    if (!matched) throw refused(403, '请求的 Host 地址不属于此主机。');
    const { origin, previewOf } = matched;
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw refused(400, '请求路径无效。');
    return { origin, url: new URL(req.url, origin), ...(previewOf && { previewOf }) };
  }

  /**
   * 403 for another origin, or a frame of any page: a dev page in a frame of the host origin would be the host page's
   * own origin.
   */
  function previewRefusal(req: IncomingMessage, origin: URL): 403 | undefined {
    if (!sameOrigin(req, origin) || embedded.has(String(req.headers['sec-fetch-dest']))) return 403;
  }

  /**
   * `home`: the host origin it belongs to; `frame`: the request is for the frame page. Its own origin passes as on the
   * host origin; another page of the same site (the host page, above all) passes only when it navigates to a dev page
   * as a page, or frames the frame page, never by a fetch, a subresource or a frame of a dev page itself. The login is
   * the host origin's cookie.
   */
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
  function ticketSlug(profile: string, wi: string): string | undefined {
    const slug = services.hubs.get(profile)?.guard.list().find(run => run.wi === wi)?.lane.slug;
    return typeof slug === 'string' ? slug : undefined;
  }
  const rounds = createAgentIndex({ mailbox: services.mailbox, office: services.office, drafts: services.drafts, session: services.sessionNamed,
    ticket: wi => [...services.hubs.keys()].map(profile => ticketSlug(profile, wi)).find(slug => slug !== undefined) });
  const sessionFace = sessionPages({ sessions: services.sessions, events, workspaces, workspacePlaces, filePlace, readRoot, writeRoot, readHost });
  const accountFace = harnessAccountPages({ harnessAccounts, harnessQuota, sessions: services.sessions, catalogsChanged });
  const pages: PageBindings = {
    ...executionPages(services, { lanes, custom, settled }), ...face?.pages,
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
    ...accounts(pf, workspace, aihub.defaultHub, workspaces, devices),
    ...items(pf, workspace, workspaces.scope, aihub.defaultHub, { localCards: profile => services.hubs.get(profile)?.cardFacts?.() ?? emptyLocalCardFacts(),
      retryClaimed: (profile, wi) => services.hubs.get(profile)?.retryClaimed?.(wi), closed: services.sources.closed }),
    ...files(preview, readRoot, writeRoot, filePlace, fileReadOnly),
    ...hostPages(pf, workspace, workspaces.scope, state, github, health, debugSources, resourceSampler,
      { drafts: services.drafts, connection: profile => services.hubs.get(profile)?.client }, hostUpdate, resourceRoots),
    ...localPages({ directory: services.directory, mailbox: services.mailbox, office: services.office, drafts: services.drafts, sessions: services.sessions, rounds,
      scope: workspaces.scope, workspaceOf: workspaces.workspaceOf, hubs: () => services.hubs,
      ticketSlug,
      who: ({ profile, cwd, signal }) => teamHub(pf, profile).who({ cwd, projects: [], signal }),
      searchAgents: searchAgents(pf) }),
    ...createLaneAnalysis({ pf, scope: workspaces.scope }),
    ...butlerPages(services, state, handbook),
    ...projectSettingsPages(services, pf.configPath || defaultConfigPath()),
    ...sessionFace.pages,
    'POST /api/workstation/maintenance': maintenancePage,
    ...settingsPages({ harnesses, pi: allAdapters.pi, modelConnections, harnessEnv, harnessInstructions, subagentSettings, sessionDefaults,
      settings, clientState, native: !!config.native, catalogsChanged }),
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
      // A phone browser's 30-day session slides each time its page opens.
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
    // A refusal before any route ran wrote nothing. On a write it says so in the data routes' error contract (http.ts
    // writeError), so a client never mistakes it for an unknown outcome.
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

  // Only a preview's upgrade (a dev server's WebSocket) is one; any other request that asks for one is served as plain.
  // shouldUpgradeCallback is Node 24's, which @types/node 22 does not declare: passed as a variable.
  // The TLS pair is read now: readConfig saw both files, and one gone since fails the boot naming the directory.
  const tls = config.native?.tls;
  const serverOptions = { headersTimeout: 15_000, shouldUpgradeCallback: (req: IncomingMessage) => isPreviewTarget(req.url),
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
    const harnessesClosed = harnesses.close();
    const accountsClosed = harnessAccounts.close();
    const quotaClosed = harnessQuota.close();
    const githubClosed = github.close();
    const healthClosed = health.close();
    hostUpdate?.close();
    // Terminals tell their pages why (an exit frame) before the streams end.
    const shellClosed = workspaceShell.close();
    hostMemory.stop();
    resourceSampler.stop();
    dailyCleaning.stop();
    events.close();
    clearTimeout(butlerAlign);
    const closingHosts = Array.from(hosts.values(), host => host.close());
    preview.close(); // open WebSocket tunnels; server.closeAllConnections() does not see them
    await Promise.all([server, previewServer].map(listener => new Promise<void>(resolve => {
      if (!listener) return resolve();
      listener.close(() => resolve());
      listener.closeAllConnections();
    })));
    await Promise.allSettled([harnessesClosed, accountsClosed, quotaClosed, githubClosed, healthClosed, shellClosed, ...closingHosts, ...forks, settled]);
  }

  void services.reconcile();
  const operations = mountedPages(pages, previewPages, onUpgrade);
  return { server, previewServer, close, origins, operations, services };
}
