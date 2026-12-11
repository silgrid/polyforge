import { unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { backgroundId, matchWorkspace, nameProviders } from '@polyforge/shared';
import type { DebugHolds, MaintenanceHold } from '@polyforge/shared';
import { claudeTranscript } from './adapters/claude-fork.ts';
import type { Adapter } from './adapters/types.ts';
import { Auth, sameOrigin } from './auth.ts';
import { ClaudeAccount, maxClaudeLoginRequestBytes } from './claude-account.ts';
import { createClientState, maxClientStateRequestBytes } from './client-state.ts';
import { createDashboardRoute } from './dashboard.ts';
import { debugPath, handleDebug } from './debug-snapshot.ts';
import type { DebugSources } from './debug-snapshot.ts';
import { createDevices } from './devices.ts';
import { hostCaReader } from './host-ca.ts';
import { authorizedCwd } from './config.ts';
import type { Config } from './config.ts';
import { readSessionFiles, indexSessionFiles, searchSessionFiles, searchWorkspaces, sessionFileDownload, sessionFileEntry, sessionFileText, workspacePlaceId } from './files.ts';
import type { WorkspacePlace } from './files.ts';
import { sessionImageRoute } from './history-images.ts';
import { forkSession, rewindSession } from './fork.ts';
import { createGitHub } from './github.ts';
import { createGitIdentity } from './git-identity.ts';
import { createEnvRebuild } from './env-rebuild.ts';
import { createHarnesses } from './harnesses.ts';
import { SessionHost } from './host.ts';
import { createHostAihub } from './host-aihub.ts';
import { createHostContainers, dockerSocket } from './host-containers.ts';
import { dockerApi, probeContainerNetwork } from './container-network.ts';
import { hostKind } from './supervisor.ts';
import { createHostHealth } from './host-health.ts';
import { createHostRemote } from './host-remote.ts';
import { createHostImage } from './host-image.ts';
import { createHostInfo } from './host-info.ts';
import { createHostUpdate } from './host-update.ts';
import { compressedJson, HttpError, json, readJson, refused, requestAborted } from './http.ts';
import type { Data } from './http.ts';
import { maxSessionCommandBytes, readImages } from './images.ts';
import { importV02Sessions } from './import-v02-sessions.ts';
import { createImportV02Upload } from './import-v02-upload.ts';
import { createMemoryRoute } from './memory.ts';
import { createOrigins, remoteRefusal } from './origins.ts';
import { createPreview, hostPorts, isPreviewTarget, rawReply } from './preview.ts';
import { serveFrame } from './preview-frame.ts';
import { createWww, isFilesPath } from './www.ts';
import { createHarnessEnv, maxHarnessEnvRequestBytes } from './harness-env.ts';
import { createHarnessInstructions, maxInstructionsRequestBytes } from './harness-instructions.ts';
import { createModelConnections, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes } from './model-connections.ts';
import type { Access } from '@polyforge/harness/access';
import { harnessUpdateBlock, needsAttestation, postedAccess } from './permissions.ts';
import { claudeBackgroundTranscript } from './claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, removePiBackground, stopPiBackground } from './pi-background.ts';
import { steerMessage, steerPiSubagent } from './pi-steer.ts';
import { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from './pi-worktree.ts';
import { createProjectsRoute, projectRepos } from './projects.ts';
import { createUsersRoute } from './users.ts';
import { createRequestIds } from './request-ids.ts';
import { createSettingsService } from './settings-service.ts';
import { linkSessionSkills, skillIssue } from './session-skills.ts';
import { createSessionDefaults } from './session-defaults.ts';
import { polyforgeDataRoot } from './pi-extensions/common.ts';
import { createSubagentSettings } from './subagent-settings.ts';
import { WorkspaceShell } from './workspace-shell.ts';
import { createEventStreams, streamRoute } from './event-stream.ts';
import { watchHostMemory } from './host-memory.ts';
import { startResourceSampler } from './host-resource-history.ts';
import { handleResources, resourcesPath } from './host-resources.ts';
import { serveApp } from './static.ts';
import { isHarness, maxSessionTitle, SessionStore, validId, validTitle } from './store.ts';
import type { Harness, Session } from './store.ts';
import { createTeamMessagesRoute } from './team-messages.ts';
import { createAlertsRoute } from './alerts.ts';
import { createFeedbackRoute } from './feedback.ts';
import { maxUploadBytes, storeUpload } from './uploads.ts';
import { createWorkItemsRoute } from './work-items.ts';
import { createWorkflows } from './workflows.ts';
import { butlerPf, createButler, installedButlerFiles } from './butler.ts';
import { createLaneAnalysis } from './lane-analysis.ts';
import type { RouteHandler } from './workspace-index.ts';
import { createWorkspaces, nativeWorkspaceWrite } from './workspaces.ts';
import { offlinePf, pfEnv } from './station-pf.ts';
import { createSystemPackages } from './system-packages.ts';

const maintenanceLeaseMs = 60_000;
// Refusals a client shows as is (a work item answer, the dispatch settings).
const loginRequired = '主机登录已失效，请重新登录。';
const shuttingDown = '主机正在关闭，请稍后再试。';
const remoteReconnecting = '主机正在重新连接 Tailscale，请稍后重试。';
/** Retry-After (s) while 对外访问 reconnects: tailscaled's restart with a Bundle switch takes some 10–20 s. */
const remoteRetrySeconds = 2;
const readOnlySession = '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。';
const agentRoute = /^\/api\/agent\/([A-Za-z0-9_-]{1,128})(\/lease)?$/;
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

export function createStation(config: Config, nativeAdapters: Record<Harness, Adapter>, harnesses = createHarnesses(config)) {
  const startedAt = Date.now();
  const { state, workspace, web } = config;
  const { executable } = harnesses;
  // PF_STATION_ORIGIN and, while 对外访问 is connected, the tailnet name: each request is answered on the one its
  // Host names (origins.ts), and the 对外访问 module sets the remote one through `origins.setRemote`.
  const origins = createOrigins(config.origin, { remoteHttp: config.remoteHttp, preview: config.previewOrigin, native: config.native });
  const auth = new Auth(config.password, state);
  // A workspace's delete is held by a running session or an open terminal in its folder, and keeps its sessions.
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  // The host's built-in AIHub (host-aihub.ts): its status, start and stop through the Bundle supervisor, and the
  // default Cell's identity and state the project and workspace routes share.
  // The station's pf (station-pf.ts): every pf call below runs in this process.
  const pf = config.pfCalls ?? offlinePf();
  const aihub = createHostAihub({ state, pf, cwd: workspace, stateHost: config.stateHost,
    bootstrap: config.bootstrap, onChanged: () => workspaces.invalidate() });
  const workspaces = createWorkspaces({ pf, root: workspace, state, host: config.workspaceHost, nativeInstall: config.native?.installRoot,
    builtin: aihub.defaultCell, activity: {
    busy: path => {
      const lines = [...store.sessions.values()].filter(session => inside(session.cwd, path)).flatMap(session => {
        const host = hosts.get(session.id);
        const status = host?.status();
        const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
        return (status?.running || status?.awaitingInput || host?.held || (config.native && host?.backgroundRunning))
          ? [`会话「${title}」正在运行，请先停止。`] : [];
      });
      const terminals = workspaceShell.openIn(path);
      return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
    },
    sessions: path => [...store.sessions.values()].filter(session => inside(session.cwd, path)).length,
  } });
  function directoryRoot(cwd: string, history = false): string {
    if (!config.native || cwd === workspace) return workspace;
    const root = workspaces.workspaceOf(cwd) ?? (history ? workspaces.removedWorkspace(cwd)?.path : undefined);
    if (!root || workspaces.protectedPath(root)) throw new HttpError(403, '目录不在可用的工作空间内。');
    return root;
  }
  const readRoot = (cwd: string) => directoryRoot(cwd, true);
  const writeRoot = (cwd: string) => directoryRoot(cwd);
  const removedSession = config.native ? '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。' : readOnlySession;
  const fileReadOnly = (cwd: string) => workspaces.deletedAt(cwd) ? removedSession : undefined;
  const sessionDirectory = (input: unknown) => authorizedCwd(config.native ? '/' : workspace, input);
  function checkNativeSession(cwd: string): void {
    if (!config.native) return;
    writeRoot(cwd);
    if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
  }
  // The data routes read pf for the (workspace, Cell, project) pairs the workspace registry allows.
  const routes: RouteHandler[] = [workspaces.handle, createMemoryRoute(pf, workspaces.scope),
    createTeamMessagesRoute(pf, workspaces.scope), createWorkItemsRoute(pf, workspaces.scope),
    // 设置 → 项目 reads and changes each Cell's AIHub projects, not a workspace's pairs; 设置 → 用户 an admin's users.
    createProjectsRoute({ pf, cwd: workspace, builtin: aihub.defaultCell }), createUsersRoute({ pf, cwd: workspace, builtin: aihub.defaultCell }),
    // The AIHub 大盘 reads one Cell's AIHub as its key may read it, not a workspace's pairs (dashboard.ts).
    createDashboardRoute({ pf, cwd: workspace, scope: workspaces.scope, builtin: aihub.defaultCell }),
    // A paired phone's poll for its alert notifications: every serving Cell's open alert records (alerts.ts).
    createAlertsRoute({ pf, cwd: workspace }),
    // 反馈: pf feedback's preview and issue link for the page's dialog (feedback.ts).
    createFeedbackRoute({ pf, cwd: workspace, scope: workspaces.scope })];
  const claudeAccount = new ClaudeAccount(token => auth.active(token), undefined, () => executable('claude'));
  // Paired phones (devices.ts): claim, device login and the host's own CA (host-ca.ts) run before the session check; the
  // rest are session routes. A removed device's streams, terminals and Claude logins end at once.
  const devices = createDevices({ state, password: config.password, auth, origins, hostCa: hostCaReader(config.httpsCa), revoked: () => {
    claudeAccount.revokeInactive();
    workspaceShell.revokeInactive();
    events.revokeInactive();
  } });
  routes.push(devices.handle);
  // 设置 → 主机 → Git 与 GitHub, GitHub 账号 and gh (github.ts): this host's gh and its github.com login, shared with the terminal and the steps.
  const github = createGitHub({ state, workspace, stationIssue: config.stationIssue });
  routes.push(github.handle);
  // 设置 → 主机 → Git 与 GitHub, 提交身份 (git-identity.ts): the default identity and per-remote rules in this host's ~/.gitconfig.
  routes.push(createGitIdentity({ stationIssue: config.stationIssue }).handle);
  const workspaceShell = new WorkspaceShell(workspace, token => auth.active(token), config.native ? { sessionRoot: cwd => {
    if (workspaces.deletedAt(cwd)) throw new HttpError(409, removedSession);
    if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用。');
    return writeRoot(cwd);
  } } : undefined);
  // The page's update of its own host (host-update.ts): the Bundle bootstrap's upgrade, run detached; it closes the
  // terminals once the page confirmed, and reports `switching` while the update holds the maintenance lease.
  // The Bundle layer of the page's two-layer update; the image layer is the next route.
  if (!config.native) routes.push(createHostUpdate({ state, terminals: workspaceShell, bootstrap: config.bootstrap,
    maintaining: () => currentMaintenance() !== undefined, components: () => systemPackages.components() }).handle);
  // GET/POST /api/settings/host-info (host-info.ts): 开发版 and the update channel, chosen in 设置 › 主机; a change has
  // stage 1 check again at once.
  const hostInfo = createHostInfo({ state, changed: () => void settings.checkComponents(() => {}, { now: true }).catch(() => {}) });
  if (!config.native) {
    hostInfo.ensure();
    routes.push(hostInfo.handle);
  }
  // GET /api/host/image and /api/host/image/check (host-image.ts): the image facts (base.json, a legacy image), the
  // newest image of the channel the Bundle check names and whether it is an image update; that check's requires.base
  // gate rides along.
  if (!config.native) routes.push(createHostImage({ host: { stateHost: config.stateHost, workspaceHost: config.workspaceHost },
    checkBundle: () => settings.checkComponents(() => {}) }).handle);
  // GET/POST /api/host/aihub: the built-in AIHub's status, start and stop; a POST is admitted as a write.
  if (!config.native) routes.push(aihub.handle);
  // GET/POST /api/host/remote (对外访问, host-remote.ts): Tailscale through the Bundle launcher; every status read sets
  // or clears the remote origin. A POST is admitted as a write.
  const remote = config.native ? undefined : createHostRemote({ state, origins, serveHttp: config.remoteHttp, bootstrap: config.bootstrap });
  if (remote) routes.push(remote.handle);
  // GET/POST /api/host/containers (开发环境 › 容器引擎, host-containers.ts): Kiri installed on demand, run by the Bundle
  // launcher through the image's engine gate. Host login cookie only (no step agent); a POST is admitted as a write.
  const containers = createHostContainers({ state, bootstrap: config.bootstrap, stationIssue: config.stationIssue, fixup: config.ociFixup });
  if (!config.native) routes.push(containers.handle);
  // GET/POST /api/host/system-packages (开发环境 › 系统软件包, system-packages.ts): Ubuntu packages with apt-get into this
  // container, by a station that runs as root; their names on the state volume. Host login cookie only (no step agent);
  // a POST is admitted as a write. Its startup() below reinstalls, once and in the background, what a rebuilt container lacks.
  const systemPackages = createSystemPackages({ state, bootstrap: config.bootstrap, gh: github,
    workspaces: () => workspaces.registered()?.filter(entry => !workspaces.disabledAt(entry.path)).map(entry => entry.path) });
  if (!config.native) routes.push(systemPackages.handle);
  // GET/POST /api/host/health (健康检查, host-health.ts): the Bundle's pf --json doctor in a child process, with the
  // station pf's environment, the download origins asked once, the state volume's disk and,
  // while the container engine runs, one try of its network (container-network.ts); 清理 is the check with one of
  // doctor's prunes. Host login cookie only (no step agent).
  const hostPlatform = hostKind({ stateHost: config.stateHost, workspaceHost: config.workspaceHost }).platform;
  const health = createHostHealth({ state, pf: config.pf, env: pfEnv(), harnessNode: () => harnesses.nodeView(), containerNetwork: async signal => {
    if (config.native || (await containers.view()).state !== 'running') return;
    return probeContainerNetwork({ call: dockerApi(dockerSocket), platform: hostPlatform, signal });
  } });
  routes.push(health.handle);
  // GET/POST /api/host/rebuild (重建环境, env-rebuild.ts): a workspace's environment rebuilt from its repositories'
  // declarations, each step through the module above that owns it. Host login cookie only (a step agent never holds one,
  // so it cannot reach this route); a POST is admitted as a write.
  const rebuild = createEnvRebuild({ state, systemPackages, harnesses, health,
    workspaces: () => workspaces.registered()?.filter(entry => !workspaces.disabledAt(entry.path)).map(entry => entry.path),
    projectRepos: async path => {
      const pairs = await workspaces.scope.pairs(path).catch(() => undefined);
      if (!pairs) return { repos: [], error: '读不到这个工作空间绑定的 AIHub 项目，缺的项目仓库没有列出。' };
      const repos: { name: string; url: string }[] = [];
      const failed: string[] = [];
      for (const pair of pairs) {
        const read = await projectRepos(pf, workspace, pair.profile, pair.project);
        if (!Array.isArray(read)) failed.push(pair.project);
        else for (const repo of read) if (!repos.some(item => item.name === repo.name)) repos.push({ name: repo.name, url: repo.url });
      }
      return { repos, ...(failed.length ? { error: `读不到项目 ${failed.join('、')} 的仓库列表，它们缺的仓库没有列出。` } : {}) };
    } });
  if (!config.native) routes.push(rebuild.handle);
  // 预览 (preview.ts): /preview/<port>/ to a dev server inside the host behind the host login, never to the host's own
  // services; GET /api/preview/ports is the page's list and names the preview origin the 网页 tab loads a port from
  // (origins.ts). Step agents hold no host login: none of them answers them, the preview origins included.
  const preview = createPreview({ denied: [...hostPorts, config.port, ...(config.native ? [config.port + 1] : [])], workspace, previewOf: home => origins.previewOf(home) });
  routes.push(preview.route);
  // 静态文件 (www.ts): /files/<workspace>/<path> from the workspace's www/, on the preview origins only; step agents hold
  // no host login, so none of them reaches it.
  const www = createWww({ workspaces: () => config.native ? workspaces.registered()?.filter(({ path }) =>
    !workspaces.protectedPath(path) && authorizedCwd(path, path) === path) : workspaces.registered() });
  const modelConnections = createModelConnections({ state, cwd: workspace, ready: harnesses.ready,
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
  const piCatalog = nativeAdapters.pi.catalog;
  const namedAdapters: Record<Harness, Adapter> = { ...nativeAdapters, pi: { ...nativeAdapters.pi,
    ...(piCatalog && { catalog: async cwd => nameProviders(await piCatalog.call(nativeAdapters.pi, cwd), piConnectionNames()) }) } };
  const { adapters, ...sessionDefaults } = createSessionDefaults({ state, cwd: workspace, adapters: namedAdapters,
    readPiGatewayNames: piConnectionNames,
  });
  // 设置 → Harness → 子代理 (subagent-settings.ts): published where the Pi extensions read it, unless nothing may be
  // written under HOME (stationIssue, below).
  const subagentSettings = createSubagentSettings({ state, cwd: workspace, pf,
    dataRoot: config.stationIssue ? undefined : polyforgeDataRoot(homedir()),
    catalog: async () => await adapters.pi.catalog?.(workspace) ?? null,
    claudeCatalog: async () => await adapters.claude.catalog?.(workspace) ?? null });
  void subagentSettings.refresh();
  // Every start links the Bundle's polyforge skill for the harness sessions; after a Bundle switch the new release's
  // station moves the links to its own copy. An outdated Mac app or image (stationIssue) has HOME off the state
  // volume or names other configuration directories: nothing is written under that HOME. (stationIssue is transition
  // code: delete at the v0.3.0 release, station-preflight.ts.)
  const { stationIssue } = config;
  const home = homedir();
  const sessionSkills = config.skill && !stationIssue ? linkSessionSkills({ skill: config.skill, home }) : Promise.resolve([]);
  const settings = createSettingsService({ pf, bin: config.pf, cwd: workspace, state, bootstrap: config.bootstrap,
    selectPi: () => executable('pi'), catalogClaude: cwd => adapters.claude.catalog?.(cwd), piConnectionNames, stationIssue,
    engineIssue: config.engineDown, skillIssue: async () => skillIssue(await sessionSkills, home), onCellsChanged: () => workspaces.invalidate() });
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
    host: session => hostFor(session), shells: workspaceShell,
    backgrounds: () => [...hosts].flatMap(([session, host]) => host.backgroundTasks().map(task => ({ session, task }))) });
  // 主机页「工作流」(workflows.ts): lanes, drafts, saving to the installed lanes; a draft's workflow-author session is a Pi session with only
  // the wf_* tools, created by POST /api/sessions and left out of the session list.
  const authorSessions = (draftId: string) => [...store.sessions.values()].filter(session => session.kind === 'workflow-author' && session.draftId === draftId);
  const workflows = createWorkflows({ state, pf, extension: config.workflowAuthorExtension, factory: config.factoryWorkflows,
    registered: () => workspaces.registered(), scope: workspaces.scope,
    broadcast: frame => events.broadcast(frame), sessions: {
      of: draftId => authorSessions(draftId).map(session => session.id),
      draftOf: id => store.sessions.get(id)?.draftId,
      busy: id => sessionBusy(id),
      drop: id => dropSession(id),
    } });
  routes.push(workflows.handle);
  // 车道分析 (lane-analysis.ts): the station of the workspace's AIHub counts a lane's runs and asks a model.
  routes.push(createLaneAnalysis({ pf, scope: workspaces.scope }).handle);
  const authorAdapter = workflows.adapter(adapters.pi);
  // 管家 (butler.ts): one session per project this host maps. Its routes sit behind the host login, so a step agent
  // reaches none of them.
  const butlerReads = butlerPf(pf);
  const butler = createButler({ state, pairs: () => workspaces.scope.pairs(), disabled: path => workspaces.disabledAt(path),
    chain: butlerReads.chain, available, catalog: (harness, cwd) => adapters[harness].catalog?.(cwd) ?? Promise.resolve(null),
    handbook: butlerReads.handbook,
    files: installedButlerFiles(config.factoryWorkflows, butlerReads.dir),
    sessions: {
      all: () => store.sessions.values(),
      get: id => store.sessions.get(id),
      create: (harness, cwd, requested, key) => store.create(harness, cwd, { requested }, { kind: 'butler', butler: key }),
      host: session => hostFor(session),
      stop: id => { hosts.get(id)?.close(); hosts.delete(id); },
    } });
  routes.push(butler.handle);
  // Mapping, model and Harness changes all arrive as writes: each one lets the butlers line up with them again.
  let butlerAlign: ReturnType<typeof setTimeout> | undefined;
  const alignButlers = () => {
    if (closing || butlerAlign) return;
    butlerAlign = setTimeout(() => { butlerAlign = undefined; void butler.reconcile(); }, 2_000);
    butlerAlign.unref?.();
  };
  harnesses.onSettled(alignButlers);
  // 数据迁移 and the sidebar workspace menu's 「导出」 (import-v02-upload.ts); the export skill is the Bundle's migrate-v02.
  if (!config.native) routes.push(createImportV02Upload({ state, station: config, workspaces, store, available, initialOptions: harness => sessionDefaults.initialOptions(harness), prompt: (session, text) => hostFor(session).prompt(text), kit: config.skill && join(config.skill, '..', '..', 'migrate-v02') }).handle);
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
  routes.push(sessionFileDownload(readRoot, filePlace)); // 文件栏「下载」(files.ts)
  routes.push(sessionFileText(writeRoot, filePlace, fileReadOnly));
  // 文件树的新建、重命名、删除 (files.ts): the host login only, so a step agent (no login) gets 401.
  routes.push(sessionFileEntry(writeRoot, filePlace, fileReadOnly));
  routes.push(sessionImageRoute((id, name) => store.imagePath(id, name))); // 历史里的图片 (history-images.ts)
  // An OOM kill in the host's cgroup tells every open page (host-memory.ts).
  const hostMemory = watchHostMemory(frame => events.broadcast(frame));
  // The 主机资源 curves' history, from this start on (host-resource-history.ts).
  const resourceSampler = startResourceSampler();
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
    // A replay must pass the same listener and Origin guard as the original workspace write.
    if (config.native && nativeWorkspaceWrite(URL.parse(req.url!, origins.primary.origin)?.pathname ?? '') &&
        (!matched || req.socket.localPort === config.port + 1 || !req.headersDistinct.origin || !sameOrigin(req, matched.origin))) return;
    if (!validId(id)) throw new HttpError(400, 'Invalid Idempotency-Key.', { accepted: false, ok: false, outcome: 'refused' });
    const token = auth.authenticated(req);
    return token && `${token}\0${req.method} ${req.url}\0${id}`;
  }
  // A session the owner has not marked seen since this feature began has no `seenAt`: the list reports its latest
  // message time when this service first listed it, so only messages after that read as unread (nothing is written).
  const seenSince = new Map<string, number>();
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
      harnesses: harnesses.busy, terminals: workspaceShell.busy, claudeAccount: claudeAccount.busy, github: github.busy,
      remote: remote?.busy ?? false, containers: containers.busy, systemPackages: systemPackages.busy,
      rebuild: rebuild.busy,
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

  function hostFor(session: Session): SessionHost {
    let host = hosts.get(session.id);
    if (!host) {
      // A runtime killed by SIGKILL reads the OOM count at once: an OOM kill reaches the pages without the poll's wait.
      // A butler session's pf runs as the butler (PF_ACTOR: pf refuses it the admin verbs) on its project's Cell.
      const env = session.kind === 'butler' && session.butler ? { PF_ACTOR: 'butler', PF_PROFILE: session.butler.cell } : undefined;
      host = new SessionHost(store, session, session.kind === 'workflow-author' ? authorAdapter : adapters[session.harness], config.native ? () => {
        const refusal = fileReadOnly(session.cwd);
        if (refusal) throw new HttpError(409, refusal, { accepted: false });
        return writeRoot(session.cwd);
      } : workspace,
        () => void hostMemory.check().catch(() => undefined), task => events.broadcast({ type: 'background', session: session.id, task }), env);
      hosts.set(session.id, host);
    }
    return host;
  }

  function authorizeRequest(token: string): void {
    if (!auth.active(token)) throw new HttpError(401, loginRequired, { accepted: false });
    if (closing) throw new HttpError(503, shuttingDown, { accepted: false });
  }

  function verifyPermissionWrite(token: string, harness: Harness, access: Access | undefined) {
    if (!needsAttestation(access)) return () => authorizeRequest(token);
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
   * terminal running there. Deleting a session with its messages is POST …/delete (deleteWithHistory).
   */
  function removeSession(res: ServerResponse, url: URL, id: string): void {
    if (url.search) throw refused(400, '删除会话不接受查询参数。');
    const session = store.sessions.get(id);
    if (!session) throw refused(404, 'Session not found.');
    const host = hosts.get(id);
    const status = host?.status();
    if (status?.running || status?.awaitingInput || host?.held) {
      throw refused(409, '会话正在运行，不能删除。');
    }
    if (!store.unused(session)) throw refused(409, '会话已有消息，不能删除。');
    dropSession(id);
    json(res, 200, { ok: true, sessionId: id });
  }

  /** Drops a session the checks let go: its host (closing a runtime it still has), its streams and its directory. */
  function dropSession(id: string): void {
    // A workflow-author session's system prompt file goes with it, however it is deleted (b11).
    if (store.sessions.get(id)?.draftId) workflows.sessionGone(id);
    hosts.get(id)?.close();
    hosts.delete(id);
    events.endSession(id);
    seenSince.delete(id);
    store.remove(id);
  }

  /** Why session `id` cannot be archived or deleted now: a turn, an input request, a start, a fork or background work holds it. */
  function sessionBusy(id: string): boolean {
    const host = hosts.get(id);
    const status = host?.status();
    return Boolean(status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning);
  }

  /**
   * PATCH /api/sessions/<id>, admitted as a write, with exactly one of: `{name}` renames the session ('' drops the
   * name, so the list names it by its first message again); `{archived}` archives or restores it, an archive refused
   * while the session runs; `{seenAt}` records the latest message time the owner has seen (it only moves forward and
   * never past now). Answers the row's new `{name, archived, seenAt}`.
   */
  async function changeSession(req: IncomingMessage, res: ServerResponse, url: URL, token: string, id: string): Promise<void> {
    if (url.search) throw refused(400, '会话设置不接受查询参数。');
    const input = await readJson(req, 2048).catch((error: unknown) => {
      throw error instanceof HttpError ? refused(error.status, error.message) : error;
    });
    try { authorizeRequest(token); } catch (error) {
      throw error instanceof HttpError ? new HttpError(error.status, error.message, { ...error.extra, ok: false, outcome: 'refused' }) : error;
    }
    const keys = Object.keys(input);
    if (keys.length !== 1 || !['name', 'archived', 'seenAt'].includes(keys[0])) throw refused(400, '请只修改会话名称、归档状态或已读位置中的一项。');
    const session = store.sessions.get(id);
    if (!session) throw refused(404, 'Session not found.');
    if (keys[0] === 'name') {
      if (typeof input.name !== 'string') throw refused(400, '会话名称无效。');
      const name = input.name.trim();
      if (name && !validTitle(name)) throw refused(400, `会话名称须为一行文字，最多 ${maxSessionTitle} 个字符。`);
      if ((name || undefined) !== session.title) store.update(session, { title: name || undefined });
    } else if (keys[0] === 'archived') {
      if (typeof input.archived !== 'boolean') throw refused(400, '归档状态无效。');
      if (input.archived && sessionBusy(id)) throw refused(409, '会话正在运行，不能归档。');
      if (input.archived !== (session.archived === true)) store.update(session, { archived: input.archived || undefined });
    } else {
      const at = input.seenAt;
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) throw refused(400, '已读位置无效。');
      const seenAt = Math.min(at, Date.now());
      if (seenAt > (session.seenAt ?? 0)) store.update(session, { seenAt });
    }
    json(res, 200, { ok: true, sessionId: id, name: session.title ?? session.firstMessage ?? '新会话', archived: session.archived === true,
      ...(session.seenAt !== undefined && { seenAt: session.seenAt }) });
  }

  /**
   * POST /api/sessions/<id>/delete, admitted as a write: deletes a session for good, as pi-web's delete does — its
   * `sessions/<uuid>/` directory (metadata, history projection and the runtime directory holding Pi's own session JSONL)
   * and, for a Claude session, Claude Code's own transcript `~/.claude/projects/<project>/<id>.jsonl`; for a Pi session,
   * what the Bundle's extensions kept of its background work under `~/.pi/agent/polyforge/`. The working directory is
   * not touched. A runtime still there, running or idle, is stopped first and awaited (SessionHost.stopForDelete, at most
   * 10 s): Claude flushes its transcript on the way out and the extensions write their last records. After that the
   * checks and the removal run without awaiting, so a prompt that started meanwhile refuses the delete.
   */
  async function deleteWithHistory(res: ServerResponse, url: URL, id: string): Promise<void> {
    // `?worktrees=remove`: the owner chose to remove the session's kept sub-agent worktrees with it (pi-worktree.ts).
    const removeWorktrees = url.search === '?worktrees=remove';
    if (url.search && !removeWorktrees) throw refused(400, '删除会话不接受查询参数。');
    const session = store.sessions.get(id);
    if (!session) throw refused(404, 'Session not found.');
    await hosts.get(id)?.stopForDelete();
    // Before anything of the session goes: its agent records are what makes a worktree trusted for removal.
    if (removeWorktrees && session.harness === 'pi') {
      for (const { agentId } of await piSessionWorktrees(id, workspace)) {
        try { await removePiSubagentWorktree(id, agentId, workspace); }
        catch (error) {
          if (error instanceof HttpError) throw refused(409, `会话未删除：${error.message}`);
          throw error;
        }
      }
    }
    const transcript = session.harness === 'claude' ? (await claudeTranscript(id, join(home, '.claude')).catch(() => undefined))?.path : undefined;
    if (store.sessions.get(id) !== session) throw refused(404, 'Session not found.');
    if (sessionBusy(id)) throw refused(409, '会话又开始运行，未删除，请重试。');
    if (transcript) {
      try { unlinkSync(transcript); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refused(500, '无法删除 Claude Code 的会话文件，会话未删除。');
      }
    }
    dropSession(id);
    // The session is gone either way; background work left behind is only disk space.
    if (session.harness === 'pi') await removePiBackground(id).catch(() => undefined);
    json(res, 200, { ok: true, sessionId: id });
  }

  /**
   * What every request, and every preview upgrade, passes before any route: the station is not closing, the one Host
   * names an origin of this station (while 对外访问 reconnects, a retryable 503), 对外访问's D2, a plain path.
   */
  function admit(req: IncomingMessage, refused: (status: number, message: string, extra?: Data) => HttpError,
    setHeader: (name: string, value: string) => void): { origin: URL; url: URL; previewOf?: URL } {
    if (closing) throw refused(503, shuttingDown);
    const matched = origins.match(req);
    if (!matched) {
      // 对外访问 reconnecting (tailscaled restarting with a Bundle switch): retryable, never the 403 a phone reads as D2.
      const host = req.headersDistinct.host;
      if (host?.length === 1 && remote?.reconnecting(host[0])) {
        setHeader('retry-after', String(remoteRetrySeconds));
        throw refused(503, remoteReconnecting, { code: 'remote-reconnecting' });
      }
      throw refused(403, '请求的 Host 地址不属于此主机。');
    }
    if (config.native && (req.socket.localPort === config.port + 1) !== Boolean(matched.previewOf)) {
      throw refused(403, '请求的 Host 与监听端口不匹配。');
    }
    const outsider = remoteRefusal(req, matched);
    if (outsider) throw refused(403, outsider);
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
    if (!auth.authenticated(req)) return 401;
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
    if (!auth.authenticated(req, home)) return 401;
  }

  /** A preview origin answers dev pages and the 网页 tab's frame page alone (origins.ts): no API, no page, no login. */
  function previewOrigin(req: IncomingMessage, res: ServerResponse, url: URL, origin: URL, home: URL): Promise<void> | void {
    const path = url.pathname;
    const frame = path.startsWith('/frame/');
    const files = isFilesPath(path);
    if (!frame && !files && path !== '/preview' && !path.startsWith('/preview/')) throw new HttpError(404, 'Not found.');
    const refusal = previewOriginRefusal(req, origin, home, frame);
    if (refusal) return files ? www.refusePage(res, refusal, home) : preview.refusePage(res, refusal);
    if (files) return www.serve(req, res, url, home);
    return frame ? serveFrame(req, res, url, home) : preview.serve(req, res, url, origin, home);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    // A refusal before any route ran wrote nothing. On a write request it says so in the data routes' write
    // error contract (work-items.ts writeError), so a client never mistakes it for an unknown outcome.
    const write = method !== 'GET' && method !== 'HEAD';
    const refused = (status: number, message: string, extra: Data = {}) =>
      new HttpError(status, message, write ? { ...extra, ok: false, outcome: 'refused' } : extra);
    const { origin, url, previewOf } = admit(req, refused, (name, value) => res.setHeader(name, value));
    if (previewOf) return previewOrigin(req, res, url, origin, previewOf);
    const path = url.pathname;
    // A preview (preview.ts) writes nothing of the host's: no request IDs, no write admission, no maintenance refusal.
    if (path === '/preview' || path.startsWith('/preview/')) {
      if (config.native) throw refused(404, 'Not found.');
      const refusal = previewRefusal(req, origin);
      return refusal ? preview.refusePage(res, refusal) : preview.serve(req, res, url, origin);
    }
    // A static file opens on the preview origin, never as the host page's own origin (www.ts).
    if (isFilesPath(path)) return www.redirect(req, res, url, origins.previewOf(origin));
    if (web && (path === '/app' || path.startsWith('/app/'))) {
      // The page frames its 网页 tabs from its preview origin and nothing else (renderer index.html leaves frame-src to this).
      res.setHeader('content-security-policy', `frame-src ${origins.previewOf(origin)?.origin ?? "'none'"}`);
      return serveApp(req, res, web, url);
    }
    // The bare host address (typed on a phone, say) opens the page rather than the API's 404.
    if (web && path === '/' && (method === 'GET' || method === 'HEAD')) {
      res.writeHead(302, { location: `/app/${url.search}` }).end();
      return;
    }
    if (!path.startsWith('/api/')) throw new HttpError(404, 'Not found.');
    if (!sameOrigin(req, origin)) throw refused(403, '请求来源不被允许。');

    // Public on the page origin, including to a step agent; disclosure is limited to release compatibility.
    if (path === '/api/version' && config.native) {
      if (method !== 'GET') throw refused(405, 'Method not allowed.');
      return json(res, 200, config.native.release);
    }
    if (path === '/api/web-auth') {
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
        claudeAccount.revokeInactive();
        workspaceShell.revokeInactive();
        events.revokeInactive();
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
        claudeAccount.revokeInactive();
        workspaceShell.revokeInactive();
        return json(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    if (await devices.handleOpen(req, res, path, origin)) return;
    // The v0.2 import's session routes (import-v02-sessions.ts) take the import's own token, never the host login.
    if (!config.native && await importV02Sessions(req, res, url, { state, store, initial: harness => sessionDefaults.initialOptions(harness), busy: sessionBusy, stop: id => hosts.get(id)?.stopForDelete(), drop: dropSession })) return;

    const token = auth.authenticated(req);
    if (!token) throw refused(401, loginRequired, { accepted: false });
    if (config.native && (path === '/api/workspaces/delete' || path === '/api/workstation/maintenance')) {
      throw refused(404, 'Not found.');
    }
    if (path === '/api/workstation/maintenance') return changeMaintenance(req, res, url, token, origin);
    // A read for the 调试 panel: before write admission, so another method is 405 and a maintenance lease never holds it.
    if (path === debugPath) return handleDebug(req, res, url, token, debugSources, authorizeRequest);
    // The 主机资源 card's read (host-resources.ts): the host login only, so a step agent (no login) gets the 401 above.
    if (path === resourcesPath) return handleResources(req, res, url, token, authorizeRequest, resourceSampler.history);

    const agent = method === 'POST' && path === '/api/agent/new' ? null : agentRoute.exec(path);
    let writing: { route: string; since: number } | undefined;
    const admitWrite = () => {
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
    try {
      // Agent POSTs also carry read-only lease/options queries. Admit their
      // writes after decoding the command, before any runtime or store effects.
      // Watching a session and closing a channel of the page's event stream write nothing; a terminal does.
      if (method !== 'GET' && method !== 'HEAD' &&
          !(method === 'POST' && (agent || /\/(?:watch|close)$/.test(streamRoute.exec(path)?.[0] ?? '')))) {
        admitWrite();
      }
      return await handleApi(req, res, url, origin, token, agent, admitWrite);
    } finally {
      if (writing) {
        writes.delete(writing);
        alignButlers();
      }
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, origin: URL, token: string,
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
      } else if (input && Object.hasOwn(input, 'node')) {
        // `{node:'install'}` (「安装 Node.js」, node-install.ts): nodejs.org's LTS into ~/.local, the harnesses' default Node.
        if (Object.keys(input).length !== 1 || input.node !== 'install') throw new HttpError(400, 'Expected only node: install.');
        if (stationIssue) throw new HttpError(409, stationIssue);
        if (config.native) throw new HttpError(404, 'Not found.');
        harnesses.installNode(() => authorizeRequest(token));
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
        if (updating) {
          await harnesses.update(harness, verify, () =>
            harnessUpdateBlock(harness, sessionDefaults.initialOptions(harness)?.access, store.sessions.values()));
        }
        else await harnesses.initialize(harness, verify);
      }
      const snapshot = await harnesses.snapshot();
      authorizeRequest(token);
      const installing = requested && snapshot.harnesses.some(row => row.id === requested && row.state === 'installing');
      // The Pi extensions' state rides along: the Harness page reads this again on entering it and on focus, so its line
      // follows the first native Pi session without a page reload.
      const piExtensions = await nativeAdapters.pi.extensionStatus?.();
      return json(res, installing ? 202 : 200, { ...snapshot, ...(piExtensions && { piExtensions }) });
    }
    const ctx = { token, verify: () => authorizeRequest(token), origin };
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
    // 设置 › Harness › 环境变量 (harness-env.ts): names only, one value per explicit reveal. Like every settings route it
    // needs the host login cookie, which step agents never hold, so a step agent can neither read nor change them.
    if (path === '/api/settings/harness-env') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      const verify = () => authorizeRequest(token);
      if (method === 'GET') return json(res, 200, harnessEnv.read(verify));
      if (method === 'POST') {
        const body = await readJson(req, maxHarnessEnvRequestBytes);
        verify();
        // A paired phone (its app or its browser) never gets a value: its page only says to edit them on a computer.
        if (body.action === 'reveal' && devices.sessionDevice(token)) throw new HttpError(403, '环境变量的值请在电脑上查看。');
        return json(res, 200, harnessEnv.write(body, verify));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    // 设置 › Harness › AGENTS.md (harness-instructions.ts). Like every settings route it needs the host login cookie, which
    // step agents never hold, so a step agent can neither read nor change the files.
    if (path === '/api/settings/harness-instructions') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      const verify = () => authorizeRequest(token);
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const body = method === 'POST' ? await readJson(req, maxInstructionsRequestBytes) : undefined;
      verify();
      // A paired phone (its app or its browser) neither reads nor writes them: its page says to edit them on a computer.
      if (devices.sessionDevice(token)) throw new HttpError(403, 'AGENTS.md 请在电脑上编辑。');
      return json(res, 200, body ? harnessInstructions.write(body, verify) : harnessInstructions.read(verify));
    }
    if (path === '/api/settings/subagents') {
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
    // SA3: custom subagent types (subagent-types.ts); the list is part of the GET above.
    if (path === '/api/settings/subagents/types') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const verify = () => authorizeRequest(token);
      const body = await readJson(req, 64 * 1024);
      verify();
      return json(res, 200, await subagentSettings.writeType(body, verify));
    }
    if (path === '/api/settings/session-defaults') {
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      const verify = () => authorizeRequest(token);
      if (method === 'GET') return json(res, 200, await sessionDefaults.read(verify));
      if (method === 'POST') {
        const body = await readJson(req, 4096);
        verify();
        // A new-session default point ({harness, access}); the defaults service words a body that does not read.
        let point: Access | undefined;
        try { point = isHarness(body.harness) && Object.hasOwn(body, 'access') ? postedAccess(body, ['harness', 'access']) : undefined; }
        catch { point = undefined; }
        const verifyWrite = point && isHarness(body.harness) ? verifyPermissionWrite(token, body.harness, point) : verify;
        return json(res, 200, catalogsChanged(await sessionDefaults.write(body, verifyWrite)));
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    if (path === '/api/settings' || path === '/api/settings/config' || path === '/api/settings/components') {
      const verify = () => authorizeRequest(token);
      if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
      if (path === '/api/settings' && method === 'GET') return json(res, 200, await settings.read(verify));
      if (path === '/api/settings/components' && method === 'GET') return json(res, 200, await settings.checkComponents(verify));
      // The same answer from a check of the channels made now; like every settings route, the host login only.
      if (path === '/api/settings/components' && method === 'POST') return json(res, 200, await settings.checkComponents(verify, { now: true }));
      if (path === '/api/settings/config' && method === 'POST') {
        const input = await readJson(req, 24 * 1024);
        if ((input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-server' || input.kind === 'cell-remove') && req.headers.origin !== origin.origin) {
          throw new HttpError(403, 'Workstation Origin required.');
        }
        verify();
        const written = await settings.write(input, verify, requestAborted(res));
        // A subagent model on the host default chain (`[step_tiers]` `default`) follows its new candidates.
        if (input.kind === 'tier') void subagentSettings.refresh();
        return json(res, 200, written);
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
      const backgroundSessionIds: string[] = [];
      const sessions = [...store.sessions.values()].filter(session => !session.kind).sort((a, b) => b.createdAt - a.createdAt).map(session => {
        const status = hosts.get(session.id)?.status();
        if (status?.running) runningSessionIds.push(session.id);
        if (status?.awaitingInput) awaitingSessionIds.push(session.id);
        if (status?.background) backgroundSessionIds.push(session.id);
        const deleted = workspaces.deletedAt(session.cwd);
        const lastMessageAt = store.lastMessageAt(session);
        if (session.seenAt === undefined && !seenSince.has(session.id)) seenSince.set(session.id, lastMessageAt);
        return {
          id: session.id, cwd: session.cwd, harness: session.harness, createdAt: session.createdAt, modified: store.modified(session),
          name: session.title ?? session.firstMessage ?? '新会话', archived: session.archived === true,
          lastMessageAt, seenAt: session.seenAt ?? seenSince.get(session.id), interrupted: status?.interrupted ?? session.inFlight,
          // Grouping follows the registry only: a registered workspace, the root itself (general), or neither; outside
          // them, a deleted workspace's name marks read-only history.
          workspace: workspaces.workspaceOf(session.cwd) ?? null, general: session.cwd === workspace,
          ...(deleted && { deletedWorkspace: deleted }),
        };
      });
      return json(res, 200, { sessions, runningSessionIds, awaitingSessionIds, backgroundSessionIds, defaultCwd: workspace, ...(stationIssue && { stationIssue }) });
    }
    // POST /api/sessions {kind:'workflow-author', draftId}: the draft's one workflow-author session, made on the first
    // call (workflows.ts; lanes/D26-dist/WFS/interface.md §5). Its cwd is the draft's workspace; Pi runs in the draft.
    if (path === '/api/sessions' && method === 'POST') {
      const input = await readJson(req, 1024);
      const { draftId } = input;
      if (Object.keys(input).length !== 2 || input.kind !== 'workflow-author' || typeof draftId !== 'string') {
        throw new HttpError(400, 'Expected {kind: "workflow-author", draftId}.', { ok: false, outcome: 'refused' });
      }
      const draft = workflows.draft(draftId);
      if (!draft) throw new HttpError(404, '草稿不存在。', { ok: false, outcome: 'refused', code: 'not-found' });
      const answer = (session: Session, created: boolean) => json(res, 200, { success: true, sessionId: session.id, harness: session.harness,
        cwd: session.cwd, kind: 'workflow-author', draftId, created });
      const existing = authorSessions(draftId)[0];
      if (existing) return answer(existing, false);
      const cwd = sessionDirectory(draft.workspace);
      if (!cwd || (config.native && workspaces.protectedPath(cwd)) || !workspaces.workspaceOf(cwd)) throw new HttpError(409, '草稿所属的工作空间已不在主机上。', { ok: false, outcome: 'refused' });
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。', { ok: false, outcome: 'refused' });
      if (!await available('pi')) throw new HttpError(503, 'Session harness is unavailable.', { ok: false, outcome: 'refused' });
      authorizeRequest(token);
      const again = authorSessions(draftId)[0];
      if (again) return answer(again, false);
      checkNativeSession(cwd);
      const { requested } = sessionDefaults.initialOptions('pi') ?? {};
      return answer(store.create('pi', cwd, requested ? { requested } : undefined, { kind: 'workflow-author', draftId }), true);
    }
    if (path === '/api/agent/new' && method === 'POST') {
      const input = await readJson(req);
      if (input.type !== 'ensure_session' || !isHarness(input.harness)) throw new HttpError(400, 'Expected ensure_session and a supported harness.');
      const cwd = sessionDirectory(input.cwd);
      if (!cwd) throw new HttpError(403, 'Working directory must resolve inside the workstation workspace.');
      if (cwd !== workspace && (!workspaces.workspaceOf(cwd) || (config.native && workspaces.protectedPath(cwd)))) {
        throw new HttpError(403, '会话只能建在工作空间或主机根目录。');
      }
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
      if (!await available(input.harness)) throw new HttpError(503, 'Session harness is unavailable.');
      authorizeRequest(token);
      checkNativeSession(cwd);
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
      // {access: <point> | null}: the host login cookie only (authorizeRequest), which a step agent does not hold.
      const access = postedAccess(await readJson(req, 4096), ['access']);
      return json(res, 200, await host.configurePermissions(access, verifyPermissionWrite(token, session.harness, access)));
    }
    // A session's background work. Pi (pi-background.ts): a command's log, a sub-agent's own session, a stop, and a
    // steer for a running sub-agent (pi-steer.ts), and an isolated sub-agent's worktree (pi-worktree.ts). Claude: a
    // sub-agent's own session from its sidecar (claude-background.ts), a command's output tail and its stop, and a
    // foreground sub-agent's move to the background (detach), through the live runtime's task requests (host.ts). Every
    // part needs the host login (authorizeRequest), which a step agent does not hold: a step agent cannot reach these routes.
    const backgroundRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/background\/([^/]{1,128})\/(output|transcript|stop|detach|steer|worktree)$/.exec(path);
    if (backgroundRoute) {
      const [, id, taskId, part] = backgroundRoute;
      const session = store.sessions.get(id);
      if (session?.harness === 'claude' && (part === 'output' || part === 'transcript' || part === 'stop' || part === 'detach')) {
        if (part === 'detach') {
          if (url.search) throw new HttpError(400, 'Moving a sub-agent to the background does not accept query parameters.');
          if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
          authorizeRequest(token);
          if (!backgroundId(taskId)) throw new HttpError(404, '找不到这个子 Agent。');
          await hostFor(session).detachAgent(taskId);
          return json(res, 200, { ok: true });
        }
        if (part === 'stop') {
          if (url.search) throw new HttpError(400, 'Stopping a background task does not accept query parameters.');
          if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
          authorizeRequest(token);
          if (!backgroundId(taskId)) throw new HttpError(404, '找不到这个后台任务。');
          await hostFor(session).stopBackground(taskId);
          return json(res, 200, { ok: true });
        }
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        const tail = url.searchParams.get('tail');
        if (tail !== null && (!/^\d{1,4}$/.test(tail) || Number(tail) > piTranscriptRows)) throw new HttpError(400, 'Invalid tail.');
        authorizeRequest(token);
        // A task id goes to Claude only as one of its own ids are written.
        if (part === 'output' && !backgroundId(taskId)) throw new HttpError(404, '找不到这个后台任务。');
        // Claude serves only the tail of a command's output: `before` and `maxBytes` are taken and answered with it.
        return json(res, 200, part === 'output' ? await hostFor(session).backgroundOutput(taskId)
          : await claudeBackgroundTranscript(id, taskId, Number(tail) || undefined));
      }
      if (!session || session.harness !== 'pi' || part === 'detach') throw new HttpError(404, 'Session not found.');
      if (part === 'worktree') {
        if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        if (url.search) throw new HttpError(400, 'The worktree route does not accept query parameters.');
        if (method === 'GET') {
          const view = await piSubagentWorktree(id, taskId, workspace);
          authorizeRequest(token);
          return json(res, 200, view);
        }
        authorizeRequest(token);
        const input = await readJson(req, 256);
        if (input.action !== 'remove' || Object.keys(input).length !== 1) {
          throw new HttpError(400, 'Expected {"action": "remove"}.', { ok: false, outcome: 'refused' });
        }
        return json(res, 200, { ok: true, ...await removePiSubagentWorktree(id, taskId, workspace) });
      }
      if (part === 'steer') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        if (url.search) throw new HttpError(400, 'Steering a sub-agent does not accept query parameters.');
        authorizeRequest(token);
        const message = steerMessage(await readJson(req, 64 * 1024));
        const task = hosts.get(id)?.runningBackground(taskId);
        if (task?.kind !== 'agent' || task.steerable !== true) {
          throw new HttpError(409, '子 Agent 已经结束或不接受插话。', { ok: false, outcome: 'refused' });
        }
        return json(res, 200, { ok: true, ...await steerPiSubagent(id, taskId, message) });
      }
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
    const filesRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/(files|file-preview|file-image|file-search|file-index|workspace-search)$/.exec(path);
    if (filesRoute) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      const route = filesRoute[2] as 'files' | 'file-preview' | 'file-image' | 'file-search' | 'file-index' | 'workspace-search';
      // workspace-search asks for a session: its link, its directory searched already, its own workspace first.
      const session = route === 'workspace-search' ? store.sessions.get(filesRoute[1]) : filePlace(filesRoute[1]);
      if (!session) throw new HttpError(404, 'Session not found.');
      const own = (place: WorkspacePlace) => Number(place.path === workspaces.workspaceOf(session.cwd));
      // file-search: a reply's file link not found where it says (files.ts searchSessionFiles); workspace-search: nor
      // anywhere in the session's directory (searchWorkspaces); file-index: the files the composer's 「@」 menu filters.
      const root = readRoot(session.cwd);
      const result = route === 'file-search' ? await searchSessionFiles(root, session.cwd, url.search)
        : route === 'file-index' ? await indexSessionFiles(root, session.cwd, url.search)
        : route === 'workspace-search' ? await searchWorkspaces(config.native ? writeRoot : workspace,
          workspacePlaces().sort((a, b) => own(b) - own(a)), url.search, session.cwd)
        : await readSessionFiles(root, session.cwd, url.search, route, Boolean(workspaces.deletedAt(session.cwd)));
      authorizeRequest(token);
      return json(res, 200, result);
    }
    const uploadRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/uploads$/.exec(path);
    if (uploadRoute) {
      try {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        const session = store.sessions.get(uploadRoute[1]);
        if (!session) throw new HttpError(404, 'Session not found.');
        if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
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
        const savedPath = await storeUpload(writeRoot(session.cwd), session.cwd, names[0], Buffer.concat(chunks, size), () => {
          verify();
          if (config.native && workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession);
        });
        return json(res, 200, { path: savedPath });
      } catch (error) {
        if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
        throw error;
      }
    }
    const worktreesRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/worktrees$/.exec(path);
    if (worktreesRoute) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      if (url.search) throw new HttpError(400, 'The worktrees route does not accept query parameters.');
      const session = store.sessions.get(worktreesRoute[1]);
      if (!session) throw new HttpError(404, 'Session not found.');
      const worktrees = session.harness === 'pi' ? await piSessionWorktrees(session.id, workspace) : [];
      authorizeRequest(token);
      return json(res, 200, { worktrees });
    }
    const deleteRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/delete$/.exec(path);
    if (deleteRoute) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      return deleteWithHistory(res, url, deleteRoute[1]);
    }
    const historyRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})(\/context)?$/.exec(path);
    if (historyRoute && !historyRoute[2] && method === 'DELETE') return removeSession(res, url, historyRoute[1]);
    if (historyRoute && !historyRoute[2] && method === 'PATCH') return changeSession(req, res, url, token, historyRoute[1]);
    if (historyRoute && method === 'GET') {
      const [, id, contextRoute] = historyRoute;
      if (!store.sessions.has(id)) throw new HttpError(404, 'Session not found.');
      const before = contextRoute ? url.searchParams.get('before') : undefined;
      const tail = Number(url.searchParams.get('tail') ?? '50');
      if ((contextRoute && !validId(before)) || !Number.isInteger(tail) || tail < 1 || tail > 200) throw new HttpError(400, 'Invalid history page.');
      return compressedJson(req, res, 200, { sessionId: id, before, context: store.history(id, tail, before ?? undefined) });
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
      if (workspaces.deletedAt(session.cwd)) throw new HttpError(409, removedSession, { accepted: false });
      admitWrite();
      switch (input.type) {
        // The composer's 「/」 palette; a Pi session's own Pi answers, so it may start here as 恢复 starts it.
        case 'get_commands':
          if (Object.keys(input).length !== 1) throw new HttpError(400, 'get_commands takes no other field.', { accepted: false });
          return json(res, 200, { ...await host.commands(() => authorizeRequest(token)) });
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
          // The page's request ID names the message it echoes (host.ts stamp); requestKey has checked it.
          const header = req.headers['idempotency-key'];
          const sendId = typeof header === 'string' && validId(header) ? header : undefined;
          if (typeof input.message !== 'string' || input.message.length > 100_000 || input.message.includes('\0') ||
              (!input.message.trim() && !images.length)) {
            throw new HttpError(400, 'Prompt is empty or invalid.', { accepted: false });
          }
          if (input.editOf !== undefined) {
            if (!validId(input.editOf) || input.streamingBehavior !== undefined) throw new HttpError(400, 'Invalid message to edit from.', { accepted: false });
            const rowId = input.editOf;
            await host.edit(input.message, images, rowId, () => rewindSession(store, session, rowId), () => authorizeRequest(token), sendId);
          } else if (input.streamingBehavior === undefined) host.prompt(input.message, images, undefined, sendId);
          else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
            await host.deliver(input.message, input.streamingBehavior, images, sendId);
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

  const failure = (error: unknown) => error instanceof HttpError ? { status: error.status, value: { error: error.message, ...error.extra } }
    : { status: 500, value: { error: 'Workstation could not complete the request.' } };
  // Only a preview's upgrade (a dev server's WebSocket) is one; any other request that asks for one is served as plain.
  // Node 24's shouldUpgradeCallback, which the @types/node 22 the check borrows does not declare: passed as a variable.
  const serverOptions = { requestTimeout: 30_000, headersTimeout: 15_000, shouldUpgradeCallback: (req: IncomingMessage) => isPreviewTarget(req.url) };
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
    const headers: Record<string, string> = {};
    try {
      const { origin, url, previewOf } = admit(req, (status, message) => new HttpError(status, message), (name, value) => { headers[name] = value; });
      if (config.native && !previewOf) return rawReply(socket, 404, 'Not found.');
      const refusal = previewOf ? previewOriginRefusal(req, origin, previewOf, false) : previewRefusal(req, origin);
      if (refusal) return rawReply(socket, refusal, refusal === 401 ? loginRequired : '请求来源不被允许。');
      void preview.upgrade(req, socket, head, url, origin).catch(() => socket.destroy());
    } catch (error) {
      const { status, value } = failure(error);
      rawReply(socket, status, String(value.error), headers);
    }
  };
  const server = createServer(serverOptions, onRequest).on('upgrade', onUpgrade);
  const previewServer = config.native ? createServer(serverOptions, onRequest).on('upgrade', onUpgrade) : undefined;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    const harnessesClosed = harnesses.close();
    const accountClosed = claudeAccount.close();
    const githubClosed = github.close();
    // A login's or serve's CLI ends with the station; tailscaled is the launcher's and stays.
    const remoteClosed = remote?.close();
    // An install stops (its scratch directory goes); the engine is the launcher's and stays.
    const containersClosed = containers.close();
    // An apt job and a check stop with the station (the next one's dpkg --configure -a finishes an interrupted install).
    const packagesClosed = systemPackages.close();
    const healthClosed = health.close();
    // A rebuild's own command stops (its pid file stays only if the station is killed, for the next one to stop).
    const rebuildClosed = rebuild.close();
    // Terminals tell their pages why (an exit frame) before the streams end.
    const shellClosed = workspaceShell.close();
    hostMemory.stop();
    resourceSampler.stop();
    events.close();
    butler.close();
    clearTimeout(butlerAlign);
    for (const host of hosts.values()) host.close();
    preview.close(); // open WebSocket tunnels; server.closeAllConnections() does not see them
    await Promise.all([server, previewServer].map(listener => new Promise<void>(resolve => {
      if (!listener) return resolve();
      listener.close(() => resolve());
      listener.closeAllConnections();
    })));
    await Promise.allSettled([harnessesClosed, accountClosed, githubClosed, remoteClosed, containersClosed, packagesClosed, healthClosed, rebuildClosed, shellClosed, ...forks]);
  }

  // 主机启动后自动重装 (system-packages.ts): never awaited, never on the start's path.
  if (!config.native) systemPackages.startup();
  void butler.reconcile();
  return { server, previewServer, close, origins, components: () => systemPackages.components(),
    onComponentsSettled: (listener: () => void) => systemPackages.onSettled(listener) };
}
