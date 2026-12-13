import { unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { backgroundId, matchWorkspace, nameProviders } from '../../../packages/contract/src/index.ts';
import type { DebugHolds, MaintenanceHold } from '../../../packages/contract/src/index.ts';
import { createGitHub, createHostHealth, startResourceSampler, type DebugSources } from '../../../packages/host/index.ts';
import { claudeTranscript } from '../../../packages/session/src/adapters/claude-fork.ts';
import type { Adapter } from '../../../packages/session/src/adapters/types.ts';
import { authorize } from '@polyforge/identity';
import { ClaudeAccount, maxClaudeLoginRequestBytes } from '../../../packages/session/src/claude-account.ts';
import {
  createClientState, maxClientStateRequestBytes, authorizedCwd, type Config, createHarnessEnv, maxHarnessEnvRequestBytes,
  createModelConnections, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes, createSettingsService,
} from '../../../packages/settings/index.ts';
import { createSessionDefaults } from './settings/session-defaults.ts';
import { createSubagentSettings } from './settings/subagent-settings.ts';
import { minimumHarnessVersions } from '@polyforge/session/service';
import {
  readSessionFiles, indexSessionFiles, searchSessionFiles, searchWorkspaces, workspacePlaceId, type WorkspacePlace, maxSessionCommandBytes, readImages,
  hostPorts, isPreviewTarget, isFilesPath,
  maxUploadBytes, storeUpload,
} from '../../../packages/files/src/index.ts';
import { sessionImageRoute } from '../../../packages/session/src/history-images.ts';
import { forkSession, rewindSession } from '../../../packages/session/src/fork.ts';
import { createHarnesses } from '../../../packages/session/src/harnesses.ts';
import { SessionHost } from '../../../packages/session/src/host.ts';
import { createHostAihub } from '@polyforge/hub/host';
import { compressedJson, HttpError, json, readJson, refused, requestAborted } from './http.ts';
import type { Data } from './http.ts';
import { watchHostMemory } from '../../../packages/memory/index.ts';
import { createHarnessInstructions, maxInstructionsRequestBytes } from '../../../packages/session/src/harness-instructions.ts';
import { postedAccess } from '../../../packages/session/src/permissions.ts';
import { claudeBackgroundTranscript } from '../../../packages/session/src/claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, removePiBackground, stopPiBackground } from '../../../packages/session/src/pi-background.ts';
import { steerMessage, steerPiSubagent } from '../../../packages/session/src/pi-steer.ts';
import { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from '../../../packages/session/src/pi-worktree.ts';
import { createRequestIds } from './request-ids.ts';
import { linkSessionSkills, skillIssue } from '../../../packages/session/src/session-skills.ts';
import { polyforgeDataRoot } from '../../../packages/session/src/pi-extensions/common.ts';
import type { Bus } from '@polyforge/events';
import { createEventStreams } from './event-stream.ts';
import { serveApp } from './static.ts';
import { isHarness, maxSessionTitle, SessionStore, validId, validTitle } from '../../../packages/session/src/store.ts';
import type { Harness, Session } from '../../../packages/session/src/store.ts';
import { createWorkflows } from './workflows.ts';
import { butlerPf, createButler, installedButlerFiles } from '../../../packages/execution/src/butler.ts';
import { createLaneAnalysis } from '../../../packages/execution/src/lane-analysis.ts';
import { offlinePf, pfEnv } from '@polyforge/contract/host';

import { accounts, Auth, createDevices, createOrigins, createWorkspaces, sameOrigin } from './faces/accounts.ts';
import { host as hostPages } from './faces/host.ts';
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

export function createStation(config: Config, nativeAdapters: Record<Harness, Adapter>, harnesses = createHarnesses(config),
  bus?: Bus, resourceRoots?: { cgroup: string; proc: string }, extra?: ReturnType<typeof scenario>) {
  const rows = extra ? [...pageRows, ...extra.operations.filter(row => row.face === 'http')] : pageRows;
  const startedAt = Date.now();
  const { state, workspace, web } = config;
  const { executable } = harnesses;
  // Each request is answered on the origin its Host names (origins.ts).
  const origins = createOrigins(config.origin, { preview: config.previewOrigin, native: config.native });
  const auth = new Auth(config.password, state);
  // A workspace's deregistration is held by a running session or an open terminal in its folder, and keeps its sessions.
  const inside = (cwd: string, path: string) => matchWorkspace([{ path }], cwd) !== undefined;
  // The station's pf (assemble.ts): every pf call below runs in this process.
  const pf = config.pfCalls ?? offlinePf();
  // The default Cell's identity the project and workspace routes share (host-aihub.ts).
  const aihub = createHostAihub({ state, pf, cwd: workspace });
  const workspaces = createWorkspaces({ pf, root: workspace, state, installRoot: config.native?.installRoot,
    builtin: aihub.defaultHub, activity: {
    busy: path => {
      const lines = [...store.sessions.values()].filter(session => inside(session.cwd, path)).flatMap(session => {
        const host = hosts.get(session.id);
        const status = host?.status();
        const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
        return (status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning)
          ? [`会话「${title}」正在运行，请先停止。`] : [];
      });
      const terminals = workspaceShell.openIn(path);
      return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
    },
    sessions: path => [...store.sessions.values()].filter(session => inside(session.cwd, path)).length,
  } });
  function directoryRoot(cwd: string, history = false): string {
    if (cwd === workspace) return workspace;
    const root = workspaces.workspaceOf(cwd) ?? (history ? workspaces.removedWorkspace(cwd)?.path : undefined);
    if (!root || workspaces.protectedPath(root)) throw new HttpError(403, '目录不在可用的工作空间内。');
    return root;
  }
  const readRoot = (cwd: string) => directoryRoot(cwd, true);
  const writeRoot = (cwd: string) => directoryRoot(cwd);
  const removedSession = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';
  const fileReadOnly = (cwd: string) => workspaces.deletedAt(cwd) ? removedSession : undefined;
  const sessionDirectory = (input: unknown) => authorizedCwd('/', input);
  function checkSessionPlace(cwd: string): void {
    writeRoot(cwd);
    if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
  }
  const claudeAccount = new ClaudeAccount(token => auth.active(token), undefined, () => executable('claude'));
  // Paired phones (devices.ts): claim and device login run before the session check; the rest are session routes. A
  // removed device's streams, terminals and Claude logins end at once.
  const devices = createDevices({ state, password: config.password, auth, revoked: () => {
    claudeAccount.revokeInactive();
    workspaceShell.revokeInactive();
    events.revokeInactive();
  } });
  // 设置 → 主机 → Git 与 GitHub, GitHub 账号 and gh (github.ts): this host's gh and its github.com login, shared with the terminal and the steps.
  const github = createGitHub({ state, workspace });
  const workspaceShell = new WorkspaceShell(workspace, token => auth.active(token), {
    ...config.native ? { darwinPty: join(dirname(config.pf), 'pf-pty') } : {},
    sessionRoot: cwd => {
      if (workspaces.deletedAt(cwd)) throw new HttpError(409, removedSession);
      if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用。');
      return writeRoot(cwd);
    },
  });
  // Only a signed-in page can read host health; step agents have no host login cookie.
  const health = createHostHealth({ state, pf: config.pf, env: pfEnv(), harnessNode: () => harnesses.nodeView(),
    async origins() {
      const { savedRegistry } = await import('@polyforge/session/service');
      return [{ id: 'npm', url: savedRegistry(state) }, { id: 'github', url: 'https://github.com/' }];
    },
    resourceRoots,
    ...(config.native && process.platform === 'linux' ? { nativeLinux: { port: config.port } } : {}) });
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
  const piCatalog = nativeAdapters.pi.catalog;
  const namedAdapters: Record<Harness, Adapter> = { ...nativeAdapters, pi: { ...nativeAdapters.pi,
    ...(piCatalog && { catalog: async cwd => nameProviders(await piCatalog.call(nativeAdapters.pi, cwd), piConnectionNames()) }) } };
  const { adapters, ...sessionDefaults } = createSessionDefaults({ state, cwd: workspace, adapters: namedAdapters,
    readPiGatewayNames: piConnectionNames,
  });
  // 设置 → Harness → 子代理 (subagent-settings.ts): published where the Pi extensions read it.
  const subagentSettings = createSubagentSettings({ state, cwd: workspace, pf, dataRoot: polyforgeDataRoot(homedir()),
    catalog: async () => await adapters.pi.catalog?.(workspace) ?? null,
    claudeCatalog: async () => await adapters.claude.catalog?.(workspace) ?? null });
  void subagentSettings.refresh();
  // Every start links the Bundle's polyforge skill for the harness sessions; after a Bundle switch the new release's
  // station moves the links to its own copy.
  const home = homedir();
  const sessionSkills = config.skill ? linkSessionSkills({ skill: config.skill, home }) : Promise.resolve([]);
  const settings = createSettingsService({ pf, cwd: workspace, state,
    selectPi: () => executable('pi'), catalogClaude: cwd => adapters.claude.catalog?.(cwd), piConnectionNames,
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
  const events = createEventStreams({ bus, active: token => auth.active(token), session: id => store.sessions.get(id),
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
  // Mapping, model and Harness changes all arrive as writes: each one lets the butlers line up with them again.
  let butlerAlign: ReturnType<typeof setTimeout> | undefined;
  const alignButlers = () => {
    if (closing || butlerAlign) return;
    butlerAlign = setTimeout(() => { butlerAlign = undefined; void butler.reconcile(); }, 2_000);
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
      host = new SessionHost(store, session, session.kind === 'workflow-author' ? authorAdapter : adapters[session.harness], () => {
        const refusal = fileReadOnly(session.cwd);
        if (refusal) throw new HttpError(409, refusal, { accepted: false });
        return writeRoot(session.cwd);
      },
        () => void hostMemory.check().catch(() => undefined), task => events.broadcast({ type: 'background', session: session.id, task }), env);
      hosts.set(session.id, host);
    }
    return host;
  }

  function authorizeRequest(token: string): void {
    if (!auth.active(token)) throw new HttpError(401, loginRequired, { accepted: false });
    if (closing) throw new HttpError(503, shuttingDown, { accepted: false });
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

  const workflow = respond(workflows.handle);
  const analysis = respond(createLaneAnalysis({ pf, scope: workspaces.scope }).handle);
  const manage = respond(butler.handle);
  const image = respond(sessionImageRoute((id, name) => store.imagePath(id, name)));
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
  const pages: PageBindings = {
    ...extra?.pages,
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
    ...items(pf, workspace, workspaces.scope, aihub.defaultHub),
    ...files(preview, readRoot, writeRoot, filePlace, fileReadOnly),
    ...hostPages(pf, workspace, workspaces.scope, github, health, debugSources, resourceSampler, resourceRoots),
    'GET /api/workflows': workflow,
    'GET /api/workflows/{lane}': workflow,
    'DELETE /api/workflows/{lane}': workflow,
    'GET /api/workflows/{lane}/factory': workflow,
    'POST /api/workflows/{lane}/factory': workflow,
    'POST /api/workflows/{lane}/keep': workflow,
    'POST /api/workflow-drafts': workflow,
    'GET /api/workflow-drafts/{id}': workflow,
    'DELETE /api/workflow-drafts/{id}': workflow,
    'POST /api/workflow-drafts/{id}/patch': workflow,
    'POST /api/workflow-drafts/{id}/validate': workflow,
    'POST /api/workflow-drafts/{id}/simulate': workflow,
    'GET /api/workflow-drafts/{id}/diff': workflow,
    'GET /api/workflow-drafts/{id}/save': workflow,
    'POST /api/workflow-drafts/{id}/save': workflow,
    'GET /api/workflow-analyses': analysis,
    'POST /api/workflow-analyses': analysis,
    'GET /api/workflow-analyses/{id}': analysis,
    'GET /api/butler': manage,
    'PUT /api/butler/settings': manage,
    'GET /api/butler/handbook': manage,
    'PUT /api/butler/handbook': manage,
    'POST /api/butler/handbook/restore': manage,
    'POST /api/butler/{profile}/{project}/restart': manage,
    'POST /api/butler/{profile}/{project}/answer': manage,
    'GET /api/sessions/{id}/images/{name}': image,
    'HEAD /api/sessions/{id}/images/{name}': image,
    'GET /api/stream': streamOpen,
    'POST /api/workstation/maintenance': maintenancePage,
    'GET /api/sessions': listSessions,
    'POST /api/sessions': authorSession,
    'GET /api/sessions/{id}': history,
    'GET /api/sessions/{id}/context': history,
    'DELETE /api/sessions/{id}': ({ res, url, params }) => removeSession(res, url, params.id),
    'PATCH /api/sessions/{id}': ({ req, res, url, token, params }) => changeSession(req, res, url, token, params.id),
    'POST /api/sessions/{id}/delete': ({ res, url, params }) => deleteWithHistory(res, url, params.id),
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
    'GET /api/settings/claude-account': account,
    'GET /api/settings/claude-login': login,
    'POST /api/settings/claude-login': login,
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
      const verify = () => authorizeRequest(token);
      if (updating) await harnesses.update(harness, verify);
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
      // A subagent model on the host default chain (`[step_tiers]` `default`) follows its new candidates.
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

  async function account(call: PageCall) {
    const { res, token } = call;
    const method = call.operation.method;
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const status = await claudeAccount.status();
    authorizeRequest(token);
    return json(res, 200, status);
  }

  async function login(call: PageCall) {
    const { req, res, url, token } = call;
    const method = call.operation.method;
    if (method === 'GET') {
      const login = claudeAccount.get(token, url.searchParams.get('id'));
      return json(res, 200, login.state === 'done' ? catalogsChanged(login) : login);
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const body = await readJson(req, maxClaudeLoginRequestBytes);
    authorizeRequest(token);
    return json(res, 200, catalogsChanged(await claudeAccount.action(token, body)));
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

  async function streamOpen(call: PageCall) {
    const { res, url, token } = call;
    const method = call.operation.method;
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'The event stream does not accept query parameters.');
    authorizeRequest(token);
    return events.open(res, token);
  }

  async function listSessions(call: PageCall) {
    const { res } = call;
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
    return json(res, 200, { sessions, runningSessionIds, awaitingSessionIds, backgroundSessionIds, defaultCwd: workspace });
  }

  async function authorSession(call: PageCall) {
    const { req, res, token } = call;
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
    if (!cwd || workspaces.protectedPath(cwd) || !workspaces.workspaceOf(cwd)) throw new HttpError(409, '草稿所属的工作空间已不在主机上。', { ok: false, outcome: 'refused' });
    if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。', { ok: false, outcome: 'refused' });
    if (!await available('pi')) throw new HttpError(503, 'Session harness is unavailable.', { ok: false, outcome: 'refused' });
    authorizeRequest(token);
    const again = authorSessions(draftId)[0];
    if (again) return answer(again, false);
    checkSessionPlace(cwd);
    const { requested } = sessionDefaults.initialOptions('pi') ?? {};
    return answer(store.create('pi', cwd, requested ? { requested } : undefined, { kind: 'workflow-author', draftId }), true);
  }

  async function newAgent(call: PageCall) {
    const { req, res, token } = call;
    const input = await readJson(req);
    if (input.type !== 'ensure_session' || !isHarness(input.harness)) throw new HttpError(400, 'Expected ensure_session and a supported harness.');
    const cwd = sessionDirectory(input.cwd);
    if (!cwd) throw new HttpError(403, 'Working directory must resolve inside the workstation workspace.');
    if (cwd !== workspace && (!workspaces.workspaceOf(cwd) || workspaces.protectedPath(cwd))) {
      throw new HttpError(403, '会话只能建在工作空间或主机根目录。');
    }
    if (workspaces.disabledAt(cwd)) throw new HttpError(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
    if (!await available(input.harness)) throw new HttpError(503, 'Session harness is unavailable.');
    authorizeRequest(token);
    checkSessionPlace(cwd);
    const session = store.create(input.harness, cwd, sessionDefaults.initialOptions(input.harness));
    return json(res, 200, { success: true, sessionId: session.id, harness: session.harness, cwd });
  }

  async function permissions(call: PageCall) {
    const { req, res, token, params } = call;
    const method = call.operation.method;
    if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const session = store.sessions.get(params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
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
    const part = operation.path.split('/').at(-1);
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
    const worktrees = session.harness === 'pi' ? await piSessionWorktrees(session.id, workspace) : [];
    authorizeRequest(token);
    return json(res, 200, { worktrees });
  }

  async function history(call: PageCall) {
    const { req, res, url, params, operation } = call;
    const id = params.id;
    const contextRoute = operation.path.endsWith('/context');
    if (!store.sessions.has(id)) throw new HttpError(404, 'Session not found.');
    const before = contextRoute ? url.searchParams.get('before') : undefined;
    const tail = Number(url.searchParams.get('tail') ?? '50');
    if ((contextRoute && !validId(before)) || !Number.isInteger(tail) || tail < 1 || tail > 200) throw new HttpError(400, 'Invalid history page.');
    return compressedJson(req, res, 200, { sessionId: id, before, context: store.history(id, tail, before ?? undefined) });
  }

  async function agent(call: PageCall) {
    const { req, res, token, params, operation } = call;
    const method = call.operation.method;
    const id = params.id;
    const action = operation.path.endsWith('/lease') ? '/lease' : '';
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
    call.admitWrite();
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
      if (denial) return previewOf && isFilesPath(path) ? www.refusePage(res, denial, previewOf) : preview.refusePage(res, denial);
    } else if (!allowed) {
      if (!token) throw refused(401, loginRequired, { accepted: false });
      if (path === '/api/devices/pairing') throw refused(403, '只有用主机密钥登录的页面能添加手机。', { code: 'pairing-needs-host-key' });
      if (path === '/api/settings/harness-instructions') throw new HttpError(403, 'AGENTS.md 请在电脑上编辑。');
      throw refused(403, '请用主机密钥登录。');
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
      if (method !== 'GET' && method !== 'HEAD' && handler !== agent &&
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
  const server = createServer(serverOptions, onRequest).on('upgrade', onUpgrade);
  const previewServer = config.native ? createServer(serverOptions, onRequest).on('upgrade', onUpgrade) : undefined;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    const harnessesClosed = harnesses.close();
    const accountClosed = claudeAccount.close();
    const githubClosed = github.close();
    const healthClosed = health.close();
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
    await Promise.allSettled([harnessesClosed, accountClosed, githubClosed, healthClosed, shellClosed, ...forks]);
  }

  void butler.reconcile();
  const operations = mountedPages(pages, previewPages, onUpgrade, rows);
  return { server, previewServer, close, origins, operations };
}
