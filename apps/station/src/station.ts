import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { harnessFacts, isCandidateHarness, matchWorkspace, nameProviders, workflowIdPattern } from '@polyforge/contract';
import type { DebugHolds, MaintenanceHold } from '@polyforge/contract';
import { createGitHub, createHostHealth, createHostUpdate, startDailyCleaning, startResourceSampler, watchHostMemory, type DebugSources } from '@polyforge/host/station';
import { hostTlsPaths } from '@polyforge/host';
import type { Adapter } from '@polyforge/session/service';
import { authorize } from '@polyforge/identity';
import { accountProviders, createHarnessAccounts, createHarnessQuota, maxSignInRequestBytes, createAntigravityAdapter } from '@polyforge/session/service';
import {
  createClientState, maxClientStateRequestBytes, authorizedCwd, type Config, createHarnessEnv, maxHarnessEnvRequestBytes,
  createModelConnections, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes,
} from '@polyforge/settings/service';
import { createSettingsService } from './settings/settings-service.ts';
import { createPiAdapter, createClaudeAdapter, createSessionDefaults, createSubagentSettings, minimumHarnessVersions } from '@polyforge/session/service';
import {
  readSessionFiles, indexSessionFiles, searchSessionFiles, searchWorkspaces, workspacePlaceId, type WorkspacePlace, maxSessionCommandBytes, readImages,
  hostPorts, isPreviewTarget, isFilesPath,
  maxUploadBytes, storeUpload,
} from '@polyforge/files';
import { sessionImageRoute } from './faces/history-images.ts';
import { createHarnesses } from '@polyforge/session/service';
import { stationServices } from './services.ts';
import { offlinePf, pfEnv, withRegistry } from './assemble.ts';
import { configFile, defaultConfigPath } from '@polyforge/settings';
import { customWorkflowsDir, workflow } from '@polyforge/workflow';
import { refreshNotes, registeredWorkspacePaths } from '@polyforge/workspace';
import type { EngineLaunch, EngineOptions } from './engine/index.ts';
import { createHostAihub } from '@polyforge/hub/host';
import { emptyLocalCardFacts } from '@polyforge/contract';
import { errorText, PfError } from '@polyforge/kernel';
import { compressedJson, HttpError, json, readBody, readJson, refused, requestAborted } from './http.ts';
import type { Data } from './http.ts';
import { createHarnessInstructions, maxInstructionsRequestBytes } from '@polyforge/session/service';
import { postedAccess } from '@polyforge/session/service';
import { createRequestIds } from './request-ids.ts';
import { linkSessionSkills, skillProblems } from '@polyforge/session/service';
import { polyforgeDataRoot } from '@polyforge/session/service';
import type { Bus } from '@polyforge/events';
import { createEventStreams } from './event-stream.ts';
import { serveApp } from './static.ts';
import { isHarness, validId } from '@polyforge/session/service';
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
import { mountedPages, pageFailure, pageKey, pageRows, selectPage } from './faces/http.ts';
import type { scenario } from './faces/scenario.ts';
import { respond, type PageCall, type PageBindings } from './faces/page.ts';

const maintenanceLeaseMs = 60_000;
// Refusals a client shows as is (a work item answer, the dispatch settings).
const loginRequired = '主机登录已失效，请重新登录。';
const shuttingDown = '主机正在关闭，请稍后再试。';
/** Fetch Metadata destinations that embed the answer in another page. */
const embedded = new Set(['iframe', 'frame', 'object', 'embed', 'fencedframe']);

/** A maintenance hold in the refusal's own words: `containers`, `session <id> (turn+runtimeBusy)`. */
const holdName = (hold: MaintenanceHold) => hold.item === 'session' ? `session ${hold.sessionId} (${hold.holds.join('+')})` : hold.item;

/** A write's route for the 调试 panel: its first two segments after /api/, any other than a plain word read as `:id`. */
function writeRoute(path: string): string {
  const [, api, ...rest] = path.split('/');
  if (api !== 'api') return 'other';
  return ['/api', ...rest.slice(0, 2).map(part => /^[a-z][a-z0-9-]{0,31}$/.test(part) ? part : ':id')].join('/');
}

/**
 * The station's own TLS pair under <state>/host/tls, probed for readConfig's third argument: settings imports no host
 * package, so the entry passes this, and readConfig turns a complete pair into https listeners on both servers.
 */
export function hostTlsProbe(state: string): { cert: string; key: string; found: 0 | 1 | 2 } {
  const { cert, key } = hostTlsPaths(state);
  return { cert, key, found: ((existsSync(cert) ? 1 : 0) + (existsSync(key) ? 1 : 0)) as 0 | 1 | 2 };
}

/** Reads the pair readConfig saw; one that went missing since is a boot failure that names the directory to fix. */
function readTlsPair(tls: { cert: string; key: string }): { key: Buffer; cert: Buffer } {
  try { return { key: readFileSync(tls.key), cert: readFileSync(tls.cert) }; }
  catch { throw new Error(`Cannot read the station TLS pair under ${dirname(tls.cert)}.`); }
}

/** The certificate's remaining whole days for the health check: a host without a pair, or one that stopped reading, reports nothing. */
function certExpiryDays(tls: { cert: string } | undefined): number | undefined {
  if (!tls) return undefined;
  try { return Math.ceil((new X509Certificate(readFileSync(tls.cert, 'utf8')).validToDate.getTime() - Date.now()) / 86_400_000); }
  catch { return undefined; }
}

/** The registered workspaces config.toml lists, read through the settings config file interface. */
export function workspaceRootsOf(file: ReturnType<typeof configFile>): () => readonly string[] {
  return () => registeredWorkspacePaths(file);
}

export function createStation(config: Config, nativeAdapters: Partial<Record<Harness, Adapter>> & { pi: Adapter; claude: Adapter }, providedHarnesses?: ReturnType<typeof createHarnesses>,
  bus?: Bus, resourceRoots?: { cgroup: string; proc: string }, extra?: ReturnType<typeof scenario>,
  runtime?: { launch?: EngineLaunch; log: EngineOptions['log']; env?: NodeJS.ProcessEnv }) {
  const rows = pageRows;
  const startedAt = Date.now();
  const { state, workspace, web } = config;
  const factory = config.factoryWorkflows ?? 'workflows';
  const custom = config.customWorkflows ?? customWorkflowsDir(state);
  // The station's pf (assemble.ts): every pf call below runs in this process.
  const pf = config.pfCalls ?? withRegistry(offlinePf());
  const file = configFile(pf.configPath);
  const roots = workspaceRootsOf(file);
  const harnesses = providedHarnesses ?? createHarnesses(config, undefined, undefined, undefined, { registeredWorkspaces: roots });
  const { executable } = harnesses;
  const allAdapters: Record<Harness, Adapter> = { pi: nativeAdapters.pi, claude: nativeAdapters.claude,
    antigravity: nativeAdapters.antigravity ?? createAntigravityAdapter(() => executable('antigravity'), state, () => harnesses.ready('antigravity')) };
  // Each request is answered on the origin its Host names (origins.ts).
  const origins = createOrigins(config.origin, { preview: config.previewOrigin, native: config.native });
  const auth = new Auth(config.password, state);
  // A workspace's deregistration is held by a running session or an open terminal in its folder, and keeps its sessions.
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  // The default Cell's identity the project and workspace routes share (host-aihub.ts).
  const aihub = createHostAihub({ file });
  const workspaces = createWorkspaces({ pf, root: workspace, state, installRoot: config.native?.installRoot,
    builtin: aihub.defaultHub, activity: {
    // The running-session holds live in the session service (P17); the open terminals it counts from the shell.
    busy: path => services.sessions.busyHolds(path),
    sessions: path => [...store.sessions.values()].filter(session => inside(session.cwd, path)).length,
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
  const removedSession = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';
  const fileReadOnly = (cwd: string) => workspaces.deletedAt(cwd) ? removedSession : undefined;
  const darwinPty = config.native ? join(dirname(config.pf), 'pf-pty') : undefined;
  const accountsOf = accountProviders(executable, state, darwinPty);
  const harnessAccounts = createHarnessAccounts(accountsOf, token => auth.active(token));
  const harnessQuota = createHarnessQuota(accountsOf, harnessAccounts, join(state, 'harness-quota.json'));
  // Paired phones (devices.ts): claim and device login run before the session check; the rest are session routes. A
  // removed device's streams, terminals and harness sign-ins end at once.
  const devices = createDevices({ state, password: config.password, auth, primary: config.origin,
    ...(config.native?.tls && { ownCertPem: () => readFileSync(config.native!.tls!.cert, 'utf8') }), revoked: () => { revokeInactive(); } });
  // 设置 → 主机 → Git 与 GitHub, GitHub 账号 and gh (github.ts): this host's gh and its github.com login, shared with the terminal and the steps.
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
  // A remote Linux host updates itself from its page; the Mac app updates its own.
  const hostUpdate = config.native && process.platform === 'linux' ?
    createHostUpdate({ installRoot: config.native.installRoot, state, version: config.native.release.version }) : undefined;
  // 预览 (preview.ts): /preview/<port>/ to a dev server inside the host behind the host login, never to the host's own
  // services; GET /api/preview/ports is the page's list and names the preview origin the 网页 tab loads a port from
  // (origins.ts). Step agents hold no host login: none of them answers them, the preview origins included.
  const preview = createPreview({ denied: [...hostPorts, config.port, ...(config.native ? [config.port + 1] : [])], workspace, previewOf: home => origins.previewOf(home) });
  // 静态文件 (www.ts): /files/<workspace>/<path> from the workspace's www/, on the preview origins only; step agents hold
  // no host login, so none of them reaches it.
  const www = createWww({ workspaces: () => workspaces.registered() });
  const modelConnections = createModelConnections({ state, cwd: workspace, ready: harnesses.ready, minimumHarnessVersions,
    modelReferences: (provider, modelIds) => settings.modelReferences(provider, modelIds) });
  const clientState = createClientState(state);
  const harnessEnv = createHarnessEnv({ state });
  const harnessInstructions = createHarnessInstructions();
  // Each managed Pi connection's name by its provider key; empty when the connections cannot be read.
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
  // 设置 → Harness → 子代理 (subagent-settings.ts): published where the Pi extensions read it.
  const subagentSettings = createSubagentSettings({ state, file, dataRoot: polyforgeDataRoot(homedir()),
    catalog: async () => await adapters.pi.catalog?.(workspace) ?? null,
    claudeCatalog: async () => await adapters.claude.catalog?.(workspace) ?? null });
  void subagentSettings.refresh();
  // Every start links the Bundle's polyforge skill for the harness sessions; after a Bundle switch the new release's
  // station moves the links to its own copy.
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
  /**
   * The harness an account route names, settled before the request's body is read, a command runs or a sign-in is looked
   * up: an account only the owner may touch gives a paired phone nothing, not even whether there is such a sign-in.
   */
  function accountHarness({ params: { harness }, principal }: PageCall): Harness {
    const account = isCandidateHarness(harness) && harnessFacts[harness].account;
    if (!account) throw new HttpError(404, '此 Harness 没有账户。');
    if (account.ownerOnly && principal.kind === 'device') {
      throw new HttpError(403, `配对设备不能查看或操作 ${harnessFacts[harness].displayName} 账户。`);
    }
    return harness;
  }
  async function accountList(call: PageCall) {
    const list = await harnessAccounts.list(accountHarness(call));
    authorizeRequest(call.token);
    return json(call.res, 200, list);
  }
  function signInStatus(call: PageCall) {
    const signIn = harnessAccounts.signIn(accountHarness(call), call.token, call.url.searchParams.get('id'));
    return json(call.res, 200, signIn.state === 'done' ? catalogsChanged(signIn) : signIn);
  }
  async function signInAction(call: PageCall) {
    const harness = accountHarness(call);
    const body = await readJson(call.req, maxSignInRequestBytes);
    authorizeRequest(call.token);
    const accounts = catalogsChanged(await harnessAccounts.act(harness, call.token, body));
    if (body.action === 'enable') services.sessions.retryQuota();
    return json(call.res, 200, accounts);
  }
  async function quotaAction(call: PageCall) {
    const harness = accountHarness(call);
    const body = await readJson(call.req, maxSignInRequestBytes);
    // A new interval is a write like any other; a query, which can take half a minute, holds off no maintenance.
    if (body.action === undefined) call.admitWrite();
    authorizeRequest(call.token);
    const quota = await harnessQuota.act(harness, body);
    authorizeRequest(call.token);
    return json(call.res, 200, quota);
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
  // The registered workspaces by their place ids (FILELINK2): besides a session's directory, the files panel reads
  // another workspace's folder, where a reply's file link was found (files.ts searchWorkspaces).
  const workspacePlaces = (): WorkspacePlace[] =>
    (workspaces.registered() ?? []).map(({ path, name }) => ({ id: workspacePlaceId(path), name, path }));
  /** What the file routes' id names: a session's directory, or a registered workspace's folder. */
  const filePlace = (id: string): { cwd: string } | undefined => {
    const session = store.sessions.get(id);
    if (session || !id.startsWith('workspace-')) return session;
    const place = workspacePlaces().find(item => item.id === id);
    return place && { cwd: place.path };
  };
  // An OOM kill in the host's cgroup tells every open page (host-memory.ts).
  const hostMemory = watchHostMemory(frame => events.broadcast(frame), resourceRoots);
  // The 主机资源 curves' history, from this start on (host-resource-history.ts).
  const resourceSampler = startResourceSampler(resourceRoots);
  const dailyCleaning = startDailyCleaning({ pf: config.pf, env: pfEnv(), log: line => console.log(line) });
  // Without a config of its own (a test's station) `roots` answers the account's: their files are not this station's to write.
  for (const root of pf.configPath ? roots() : []) {
    try { refreshNotes(root); } catch (error) { console.warn(`[workspace] ${root} 的说明没有刷新：${errorText(error)}`); }
  }
  const forks = new Set<Promise<Session>>();
  // A write sent again with its request ID after its answer was lost runs once (request-ids.ts).
  const requestIds = createRequestIds();
  /** A write's request ID, scoped to its login and route; none for a read, a request without one or before a login. */
  function requestKey(req: IncomingMessage): string | undefined {
    // A preview's Idempotency-Key is the dev server's own (preview.ts); a preview origin keeps no write of the host's.
    const matched = origins.match(req);
    if (isPreviewTarget(req.url) || matched?.previewOf) return;
    const id = req.headers['idempotency-key'];
    if (req.method === 'GET' || req.method === 'HEAD' || id === undefined) return;
    if (!validId(id)) throw new HttpError(400, 'Invalid Idempotency-Key.', { accepted: false, ok: false, outcome: 'refused' });
    const token = auth.authenticated(req);
    return token && `${token}\0${req.method} ${req.url}\0${id}`;
  }
  let closing = false;
  // The write requests admitted and not answered yet, each with its route (writeRoute) and start: they hold off maintenance.
  const writes = new Set<{ route: string; since: number }>();
  let maintenance: { owner: string; expiresAt: number } | undefined;

  /** Each host-wide hold's current value, read synchronously (the 调试 panel's and maintenance's). */
  function hostHolds(): DebugHolds {
    let oldest: { route: string; since: number } | null = null;
    for (const write of writes) if (!oldest || write.since < oldest.since) oldest = write;
    return {
      writes: { count: writes.size, oldest: oldest && { ...oldest } },
      harnesses: harnesses.busy, terminals: workspaceShell.busy, accounts: harnessAccounts.busy, github: github.busy,
    };
  }

  /** What holds off maintenance now: the host's holds, then each session host's (only the hosts already made). */
  function maintenanceHolds(): MaintenanceHold[] {
    const { writes: inFlight, ...flags } = hostHolds();
    const held: MaintenanceHold[] = inFlight.count ? [{ item: 'writes' }] : [];
    for (const [item, on] of Object.entries(flags) as [Exclude<MaintenanceHold['item'], 'session' | 'writes'>, boolean][]) {
      if (on) held.push({ item });
    }
    for (const [sessionId, host] of hosts) {
      const holds = host.holds();
      if (holds.length) held.push({ item: 'session', sessionId, holds });
    }
    return held;
  }

  // The 调试 panel's readers (debug-snapshot.ts): each reads, none changes what it reads — the lease is compared, never
  // dropped (currentMaintenance would), and only the hosts already made are listed (hostFor would make one).
  const debugSources: DebugSources = {
    startedAt,
    maintenance: () => maintenance !== undefined && performance.now() < maintenance.expiresAt,
    holds: hostHolds,
    streams: (token, self) => events.debug(token, self),
    terminals: () => ({ running: workspaceShell.running, detached: workspaceShell.detached }),
    sessions: () => [...hosts.values()].map(host => host.debug()),
  };

  function currentMaintenance() {
    if (maintenance && performance.now() >= maintenance.expiresAt) maintenance = undefined;
    return maintenance;
  }

  async function changeMaintenance(req: IncomingMessage, res: ServerResponse, url: URL, token: string, origin: URL) {
    if (req.headers.origin !== origin.origin) throw new HttpError(403, 'Workstation Origin required.');
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'Maintenance does not accept query parameters.');
    const input = await readJson(req, 256);
    if (Object.keys(input).length !== 1 || (input.action !== 'enter' && input.action !== 'leave')) {
      throw new HttpError(400, 'Expected maintenance action enter or leave.');
    }
    authorizeRequest(token);
    const lease = currentMaintenance();
    if (lease && lease.owner !== token) throw new HttpError(409, 'Workstation maintenance is already in progress.');
    if (input.action === 'leave') {
      maintenance = undefined;
      return json(res, 200, { maintenance: false });
    }
    // From the holds read to the lease taken nothing awaits, so no write is admitted in between.
    if (!lease) {
      const busy = maintenanceHolds();
      if (busy.length) throw new HttpError(409, `Workstation is busy: ${busy.map(holdName).join(', ')}.`, { busy });
    }
    maintenance = { owner: token, expiresAt: performance.now() + maintenanceLeaseMs };
    return json(res, 200, { maintenance: true });
  }

  function authorizeRequest(token: string): void {
    if (!auth.active(token)) throw new HttpError(401, loginRequired, { accepted: false });
    if (closing) throw new HttpError(503, shuttingDown, { accepted: false });
  }

  // The session routes' rules live in the session package (P17); these are the routes: input, login and the mapping.
  function removeSession(call: PageCall): void {
    if (call.url.search) throw refused(400, '删除会话不接受查询参数。');
    json(call.res, 200, services.sessions.removeUnused(call.principal, { id: call.params.id }));
  }

  async function changeSession(call: PageCall): Promise<void> {
    const { req, url, token } = call;
    if (url.search) throw refused(400, '会话设置不接受查询参数。');
    const input = await readJson(req, 2048).catch((error: unknown) => {
      throw error instanceof HttpError ? refused(error.status, error.message) : error;
    });
    try { authorizeRequest(token); } catch (error) {
      throw error instanceof HttpError ? new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'refused' }) : error;
    }
    json(call.res, 200, services.sessions.patch(call.principal, { ...input, id: call.params.id }));
  }

  async function deleteWithHistory(call: PageCall): Promise<void> {
    const { url } = call;
    // `?worktrees=remove`: the owner chose to remove the session's kept sub-agent worktrees with it (pi-worktree.ts).
    const removeWorktrees = url.search === '?worktrees=remove';
    if (url.search && !removeWorktrees) throw refused(400, '删除会话不接受查询参数。');
    json(call.res, 200, await services.sessions.erase(call.principal, { id: call.params.id, removeWorktrees }));
  }

  /**
   * What every request, and every preview upgrade, passes before any route: the station is not closing, the one Host
   * names an origin of this station, a plain path.
   */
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
   * Why a host origin's preview request is refused before its port is looked at: another origin, or a frame of any page
   * (a dev page in a frame of the host origin would be the host page's own origin: the 网页 tab frames a preview origin),
   * 403; no host login, 401.
   */
  function previewRefusal(req: IncomingMessage, origin: URL): 401 | 403 | undefined {
    if (!sameOrigin(req, origin) || embedded.has(String(req.headers['sec-fetch-dest']))) return 403;

  }

  /**
   * Why a preview origin's request is refused (`home`: the host origin it belongs to; `frame`: the frame page). Its own
   * origin passes as on the host origin; another page of the same site (the host page, above all) passes only when it
   * navigates to a dev page as a page, or frames the frame page — never by a fetch, a subresource or a frame of a dev
   * page itself. The login is the host origin's cookie.
   */
  function previewOriginRefusal(req: IncomingMessage, origin: URL, home: URL, frame: boolean): 401 | 403 | undefined {
    const dest = req.headers['sec-fetch-dest'];
    const sameSite = (req.method === 'GET' || req.method === 'HEAD') && req.headersDistinct.origin === undefined &&
      req.headers['sec-fetch-site'] === 'same-site' && req.headers['sec-fetch-mode'] === 'navigate' &&
      (dest === 'document' || (frame && dest === 'iframe'));
    if (!sameOrigin(req, origin) && !sameSite) return 403;

  }

  const image = sessionImageRoute((id, name) => store.imagePath(id, name));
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
  const pages: PageBindings = {
    ...executionPages(services, { lanes, custom, settled }), ...extra?.pages,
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
      { version: services.office.version, drafts: services.drafts }, hostUpdate, resourceRoots),
    ...localPages({ directory: services.directory, mailbox: services.mailbox, office: services.office, drafts: services.drafts, sessions: services.sessions, rounds,
      scope: workspaces.scope, workspaceOf: workspaces.workspaceOf, hubs: () => services.hubs,
      ticketSlug,
      who: ({ profile, cwd, signal }) => teamHub(pf, profile).who({ cwd, projects: [], signal }),
      searchAgents: searchAgents(pf) }),
    ...createLaneAnalysis({ pf, scope: workspaces.scope }),
    ...butlerPages(services, state, handbook),
    ...projectSettingsPages(services, pf.configPath || defaultConfigPath()),
    'GET /api/sessions/{id}/images/{name}': image,
    'HEAD /api/sessions/{id}/images/{name}': image,
    'GET /api/stream': streamOpen,
    'POST /api/workstation/maintenance': maintenancePage,
    'GET /api/sessions': listSessions,
    'GET /api/sessions/{id}': history,
    'GET /api/sessions/{id}/context': history,
    'DELETE /api/sessions/{id}': removeSession,
    'PATCH /api/sessions/{id}': changeSession,
    'POST /api/sessions/{id}/delete': deleteWithHistory,
    'POST /api/agent/new': newAgent,
    'POST /api/agent/{id}': agent,
    'POST /api/agent/{id}/lease': agent,
    'POST /api/stream/{id}/watch': streamAction,
    'POST /api/stream/{id}/shell': streamAction,
    'POST /api/stream/{id}/close': streamAction,
    'GET /api/sessions/{id}/permissions': permissions,
    'POST /api/sessions/{id}/permissions': permissions,
    'GET /api/sessions/{id}/background/{task}/output': background,
    'GET /api/sessions/{id}/background/{task}/transcript': background,
    'POST /api/sessions/{id}/background/{task}/stop': background,
    'POST /api/sessions/{id}/background/{task}/detach': background,
    'POST /api/sessions/{id}/background/{task}/steer': background,
    'GET /api/sessions/{id}/background/{task}/worktree': background,
    'POST /api/sessions/{id}/background/{task}/worktree': background,
    'GET /api/sessions/{id}/files': browse,
    'GET /api/sessions/{id}/file-preview': browse,
    'GET /api/sessions/{id}/file-image': browse,
    'GET /api/sessions/{id}/file-search': browse,
    'GET /api/sessions/{id}/file-index': browse,
    'GET /api/sessions/{id}/workspace-search': browse,
    'POST /api/sessions/{id}/uploads': upload,
    'GET /api/sessions/{id}/worktrees': worktrees,
    'GET /api/harnesses': harnessList,
    'POST /api/harnesses': harnessList,
    'GET /api/settings/connections': connections,
    'POST /api/settings/connections': connections,
    'POST /api/settings/connections/models': models,
    'POST /api/settings/harness-env': environment,
    'GET /api/settings/harness-env': environment,
    'GET /api/settings/harness-instructions': instructions,
    'POST /api/settings/harness-instructions': instructions,
    'GET /api/settings/subagents': subagents,
    'POST /api/settings/subagents': subagents,
    'POST /api/settings/subagents/types': types,
    'GET /api/settings/session-defaults': defaults,
    'POST /api/settings/session-defaults': defaults,
    'GET /api/settings': settingsPage,
    'POST /api/settings/config': settingsPage,
    'GET /api/client-state': statePage,
    'PATCH /api/client-state': statePage,
    'GET /api/workstation/terminals': terminals,
    'DELETE /api/workstation/terminals': terminals,
    'GET /api/settings/accounts/{harness}': accountList,
    'GET /api/settings/accounts/{harness}/sign-in': signInStatus,
    'POST /api/settings/accounts/{harness}/sign-in': signInAction,
    'GET /api/settings/accounts/{harness}/quota': call => json(call.res, 200, harnessQuota.read(accountHarness(call))),
    'POST /api/settings/accounts/{harness}/quota': quotaAction,
    'GET /api/web-auth': webAuth,
    'POST /api/web-auth': webAuth,
    'DELETE /api/web-auth': webAuth,
  };

  async function maintenancePage({ req, res, url, token, origin }: PageCall) {
    return changeMaintenance(req, res, url, token, origin);
  }

  async function streamAction({ req, res, url, token, params, operation }: PageCall) {
    return events.handle(req, res, url, token, params.id, operation.path.split('/').at(-1)!);
  }

  async function harnessList(call: PageCall) {
    const { req, res, token } = call;
    const method = call.operation.method;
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
      requested = harness;
      if (harness === 'antigravity' && call.principal.kind === 'device') {
        throw new HttpError(403, '配对设备不能安装或更新 Antigravity。');
      }
      const verify = () => authorizeRequest(token);
      if (updating) await harnesses.update(harness, verify);
      else await harnesses.initialize(harness, verify);
    }
    const snapshot = await harnesses.snapshot();
    authorizeRequest(token);
    const installing = requested && snapshot.harnesses.some(row => row.id === requested && row.state === 'installing');
    // The Pi extensions' state rides along: the Harness page reads this again on entering it and on focus, so its line
    // follows the first native Pi session without a page reload.
    const piExtensions = await allAdapters.pi.extensionStatus?.();
    return json(res, installing ? 202 : 200, { ...snapshot, ...(piExtensions && { piExtensions }) });
  }

  async function connections(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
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

  async function models(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const verify = () => authorizeRequest(token);
    const body = await readJson(req, maxModelProbeRequestBytes);
    verify();
    return json(res, 200, await modelConnections.probe(body, verify));
  }

  async function environment(call: PageCall) {
    const { req, res, url, token, operation } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const verify = () => authorizeRequest(token);
    if (method === 'GET') return json(res, 200, harnessEnv.read(verify));
    if (method === 'POST') {
      const body = await readJson(req, maxHarnessEnvRequestBytes);
      verify();
      // A paired phone (its app or its browser) never gets a value: its page only says to edit them on a computer.
      if (body.action === 'reveal' && !authorize(call.principal, selectPage('http', 'POST', url.pathname, !!config.native, true)!.operation)) throw new HttpError(403, '环境变量的值请在电脑上查看。');
      return json(res, 200, harnessEnv.write(body, verify));
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function instructions(call: PageCall) {
    const { req, res, url, token, operation } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const verify = () => authorizeRequest(token);
    if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const body = method === 'POST' ? await readJson(req, maxInstructionsRequestBytes) : undefined;
    verify();
    // A paired phone (its app or its browser) neither reads nor writes them: its page says to edit them on a computer.
    return json(res, 200, body ? harnessInstructions.write(body, verify) : harnessInstructions.read(verify));
  }

  async function subagents(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const verify = () => authorizeRequest(token);
    if (method === 'GET') return json(res, 200, await subagentSettings.read(verify));
    if (method === 'POST') {
      const body = await readJson(req, 4096);
      verify();
      return json(res, 200, await subagentSettings.write(body, verify));
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function types(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const verify = () => authorizeRequest(token);
    const body = await readJson(req, 64 * 1024);
    verify();
    return json(res, 200, await subagentSettings.writeType(body, verify));
  }

  async function defaults(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const verify = () => authorizeRequest(token);
    if (method === 'GET') return json(res, 200, await sessionDefaults.read(verify));
    if (method === 'POST') {
      const body = await readJson(req, 4096);
      verify();
      return json(res, 200, catalogsChanged(await sessionDefaults.write(body, verify)));
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function settingsPage(call: PageCall) {
    const { req, res, url, origin, token } = call;
    const method = call.operation.method;
    const verify = () => authorizeRequest(token);
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (url.pathname === '/api/settings' && method === 'GET') return json(res, 200, await settings.read(verify));
    if (url.pathname === '/api/settings/config' && method === 'POST') {
      const input = await readJson(req, 24 * 1024);
      if ((input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-server' || input.kind === 'cell-remove') && req.headers.origin !== origin.origin) {
        throw new HttpError(403, 'Workstation Origin required.');
      }
      verify();
      const written = await settings.write(input, verify, requestAborted(res));
      // Published subagents can inherit the host model chain.
      if (input.kind === 'tier') void subagentSettings.refresh();
      return json(res, 200, written);
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function statePage(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Client state does not accept query parameters.');
    if (method === 'GET') return json(res, 200, clientState.read());
    if (method === 'PATCH') {
      const patch = await readJson(req, maxClientStateRequestBytes);
      authorizeRequest(token);
      return json(res, 200, clientState.write(patch));
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  async function terminals(call: PageCall) {
    const { res, url } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Terminals do not accept query parameters.');
    if (method === 'GET') return json(res, 200, { running: workspaceShell.running });
    if (method === 'DELETE') return json(res, 200, { ok: true, closed: await workspaceShell.closeAll() });
    throw new HttpError(405, 'Method not allowed.');
  }

  async function webAuth(call: PageCall) {
    const { req, res, origin, token } = call;
    const method = call.operation.method;
    if (method === 'GET') {
      const token = auth.authenticated(req);
      const device = devices.sessionDevice(token);
      // A phone browser's 30-day session slides each time its page opens (devices.ts refresh); a browser's login
      // still under pi_web_session alone gets its port's name too (auth.ts adopt).
      devices.refresh(req, token, res, origin);
      auth.adopt(req, res, origin);
      return json(res, 200, { enabled: true, authenticated: !!token, ...(device && { device }) });
    }
    if (method === 'DELETE') {
      auth.logout(req, res, origin);
      revokeInactive();
      return json(res, 200, { ok: true });
    }
    if (method === 'POST') {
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
    throw new HttpError(405, 'Method not allowed.');
  }

  async function streamOpen(call: PageCall) {
    const { res, url, token } = call;
    const method = call.operation.method;
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'The event stream does not accept query parameters.');
    authorizeRequest(token);
    return events.open(res, token);
  }

  async function listSessions(call: PageCall) {
    return json(call.res, 200, services.sessions.rows(call.principal));
  }

  async function newAgent(call: PageCall) {
    const { req, res, token } = call;
    const input = await readJson(req);
    if (input.type !== 'ensure_session') throw new HttpError(400, 'Expected ensure_session and a supported harness.');
    authorizeRequest(token);
    return json(res, 200, await services.sessions.ensure(call.principal, input));
  }

  async function permissions(call: PageCall) {
    const { req, res, token, params } = call;
    const method = call.operation.method;
    if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const session = store.sessions.get(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    if (method === 'POST' && session.kind === 'workflow') {
      throw refused(409, '工作流会话的权限已锁定，不能更改。', { accepted: false, reason: 'workflow-permissions-locked' });
    }
    const host = hostFor(session);
    if (method === 'GET') {
      authorizeRequest(token);
      return json(res, 200, await host.permissions(() => authorizeRequest(token)));
    }
    // {access: <point> | null}: the host login cookie only (authorizeRequest), which a step agent does not hold.
    const access = postedAccess(await readJson(req, 4096), ['access']);
    return json(res, 200, await host.configurePermissions(access, () => authorizeRequest(token)));
  }

  async function background(call: PageCall) {
    const { req, res, url, token, params, operation } = call;
    const method = call.operation.method;
    const { id, task: taskId } = params;
    const part = operation.path.split('/').at(-1)!;
    const session = store.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.');
    // Each branch's own query and method rules, then its body read after the checks that precede it.
    if (session.harness === 'claude' && (part === 'output' || part === 'transcript' || part === 'stop' || part === 'detach')) {
      if ((part === 'detach' || part === 'stop') && url.search) {
        throw new HttpError(400, part === 'detach' ? 'Moving a sub-agent to the background does not accept query parameters.'
          : 'Stopping a background task does not accept query parameters.');
      }
    } else {
      if (part === 'worktree' && url.search) throw new HttpError(400, 'The worktree route does not accept query parameters.');
      if (part === 'steer' && url.search) throw new HttpError(400, 'Steering a sub-agent does not accept query parameters.');
      if (part === 'stop' && url.search) throw new HttpError(400, 'Stopping a background task does not accept query parameters.');
    }
    const verify = () => authorizeRequest(token);
    const body = async () => readJson(req, part === 'steer' ? 64 * 1024 : 256);
    const result = await services.sessions.background(call.principal, {
      session, task: taskId, part, method, tail: url.searchParams.get('tail') ?? undefined,
      maxBytes: url.searchParams.get('maxBytes') ?? undefined, before: url.searchParams.get('before') ?? undefined,
      ...(method === 'POST' && { body }), verify,
    });
    return json(res, 200, result);
  }

  async function browse(call: PageCall) {
    const { res, url, token, params, operation } = call;
    const method = call.operation.method;
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const route = operation.path.split('/').at(-1) as 'files' | 'file-preview' | 'file-image' | 'file-search' | 'file-index' | 'workspace-search';
    // workspace-search asks for a session: its link, its directory searched already, its own workspace first.
    const session = route === 'workspace-search' ? store.sessions.get(params.id) : filePlace(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    const own = (place: WorkspacePlace) => Number(place.path === workspaces.workspaceOf(session.cwd));
    // file-search: a reply's file link not found where it says (files.ts searchSessionFiles); workspace-search: nor
    // anywhere in the session's directory (searchWorkspaces); file-index: the files the composer's 「@」 menu filters.
    const root = readRoot(session.cwd);
    const result = route === 'file-search' ? await searchSessionFiles(root, session.cwd, url.search)
      : route === 'file-index' ? await indexSessionFiles(root, session.cwd, url.search)
      : route === 'workspace-search' ? await searchWorkspaces(writeRoot,
        workspacePlaces().sort((a, b) => own(b) - own(a)), url.search, session.cwd)
      : await readSessionFiles(root, session.cwd, url.search, route, Boolean(workspaces.deletedAt(session.cwd)));
    authorizeRequest(token);
    return json(res, 200, result);
  }

  async function upload(call: PageCall) {
    const { req, res, url, token, params } = call;
    const method = call.operation.method;
    try {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const session = store.sessions.get(params.id);
      if (!session) throw new HttpError(404, 'Session not found.');
      if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
      hostFor(session).authorizeCommand();
      const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (type !== 'application/octet-stream') throw new HttpError(415, 'Expected application/octet-stream.');
      const names = url.searchParams.getAll('name');
      if (names.length !== 1) throw new HttpError(400, 'Expected one attachment filename.');
      const verify = () => authorizeRequest(token);
      const body = await readBody(req, maxUploadBytes, 'Attachment exceeds 10 MiB.', verify);
      verify();
      const savedPath = await storeUpload(writeRoot(session.cwd), session.cwd, names[0], body, () => {
        verify();
        if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
      });
      return json(res, 200, { path: savedPath });
    } catch (error) {
      if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
      throw error;
    }
  }

  async function worktrees(call: PageCall) {
    const { res, url, token, params } = call;
    const method = call.operation.method;
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'The worktrees route does not accept query parameters.');
    const session = store.sessions.get(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    return json(res, 200, await services.sessions.worktrees(call.principal, { session }, () => authorizeRequest(token)));
  }

  async function history(call: PageCall) {
    const { req, res, url, params, operation } = call;
    const id = params.id;
    const contextRoute = operation.path.endsWith('/context');
    if (!store.sessions.has(id)) throw new HttpError(404, 'Session not found.');
    const before = contextRoute ? url.searchParams.get('before') : undefined;
    const from = contextRoute ? url.searchParams.get('from') ?? undefined : undefined;
    const tail = Number(url.searchParams.get('tail') ?? '50');
    if ((contextRoute && !validId(before)) || (from !== undefined && !validId(from)) || !Number.isInteger(tail) || tail < 1 || tail > 200) throw new HttpError(400, 'Invalid history page.');
    return compressedJson(req, res, 200, { sessionId: id, before, context: store.history(id, tail, before ?? undefined, from),
      ...(contextRoute ? {} : { turns: store.turns(id) }) });
  }

  async function agent(call: PageCall) {
    const { req, res, token, params, operation } = call;
    const method = call.operation.method;
    const id = params.id;
    const action = operation.path.endsWith('/lease') ? '/lease' : '';
    const session = store.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.', { accepted: false });
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (action === '/lease') {
      const host = readHost(session);
      if (!host) throw new HttpError(409, 'Session is not running.', { code: 'not-running' });
      return json(res, 200, { success: true, ...host.status() });
    }
    const input = await readJson(req, maxSessionCommandBytes).catch((error: unknown) => {
      if (error instanceof HttpError) throw new HttpError(error.status, error.message, { accepted: false });
      throw error;
    });
    authorizeRequest(token);
    // The composer's attachments and the page's request ID are the route's own inputs (files.ts readImages).
    const images = readImages(input.images);
    const header = req.headers['idempotency-key'];
    const sendId = typeof header === 'string' && validId(header) ? header : undefined;
    return json(res, 200, await services.sessions.command(call.principal, {
      session, input, images, ...(sendId && { sendId }),
      verify: () => authorizeRequest(token), admitWrite: call.admitWrite,
    }));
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
    // A refusal before any route ran wrote nothing. On a write request it says so in the data routes' write
    // error contract (work-items.ts writeError), so a client never mistakes it for an unknown outcome.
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
    const match = selectPage(face, method!, path, !!config.native, false, rows);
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
      if (method !== 'GET' && method !== 'HEAD' && handler !== agent && handler !== quotaAction &&
          !(handler === streamAction && !path.endsWith('/shell'))) admitWrite();
      await run();
    } finally {
      if (writing) {
        writes.delete(writing);
        alignButlers();
      }
    }
  }

  const failure = pageFailure;
  // Only a preview's upgrade (a dev server's WebSocket) is one; any other request that asks for one is served as plain.
  // Node 24's shouldUpgradeCallback, which the @types/node 22 the check borrows does not declare: passed as a variable.
  // A release with a TLS pair reads it now: readConfig saw both files, and one gone since fails the boot naming the dir.
  const tls = config.native?.tls;
  const serverOptions = { requestTimeout: 30_000, headersTimeout: 15_000, shouldUpgradeCallback: (req: IncomingMessage) => isPreviewTarget(req.url),
    ...(tls ? readTlsPair(tls) : {}) };
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    void Promise.resolve().then(() => requestIds.run(requestKey(req), res, () => handle(req, res), failure)).catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const { status, value } = failure(error);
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
      const { status, value } = failure(error);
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
  const operations = mountedPages(pages, previewPages, onUpgrade, rows);
  return { server, previewServer, close, origins, operations, services };
}
