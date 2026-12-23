// The page's online calls (the former shared/pi-web.ts): every /api route the page reads or writes, as typed
// methods over client(transport) (client.ts) and the page operations (ops/http.ts pageOps) — the transport that signs
// in, renews a lost login and times each attempt is the page's own (ui/kit requests/page-transport.ts).
import type { Operation } from '../../op.ts';
import { client } from '../../client.ts';
import { pageAgent, pageButler, pageHarnesses, pageJobs, pageSessions, pageStream, pageWorkspaces } from '../../ops/http.ts';
import { laneOps } from '../../ops/management.ts';
import { contextUsage, harnessChange, parseHarnessOptions, sessionCommands } from '../../index.ts';
import { isCandidateHarness } from '../../candidate.ts';
import type { InitResult, SessionCommands, WorkspaceBrowse, WorkspaceFolder, WorkspaceFolderDeleted, WorkspaceIndex } from '../../index.ts';
import { AnswerLost, CommandOutcomeUnknown, HostUnavailable, TimedOut, TurnRefused, WriteRefused } from '../../index.ts';
import type { Answer, Config, Harness, HarnessInstallations, History, HistoryNotice, HistoryTool, ImageAttachment, JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchView, Lease, Message, Output, Session, SessionList } from '../../index.ts';
import { jobDetail, jobDispatchResult, jobDispatchView, jobList, jobRefusal, runningCount, taskList } from '../../index.ts';
import { backgroundOutput, backgroundTranscript, historyNotice, historyTool, message, randomUuid, record, subagentWorktreeState } from '../../index.ts';
import type { BackgroundOutput, BackgroundTranscript, SubagentWorktreeState } from '../../index.ts';
import type { BindingResult, ProjectCandidates, WorkspaceBinding } from '../../index.ts';
import { bindingResult, initResult, projectCandidates, workspaceBrowse, workspaceDeregistered, workspaceFolder, workspaceFolderDeleted, workspaceIndex, workspaceRegistered } from '../../index.ts';

const string = (value: unknown) => typeof value === 'string' ? value : '';
/** A page id as the routes take it: the host's own session, stream and task ids. */
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
// The side panel's lists: the host waits up to 65 s for a pf queue or task list on a slow link (listTimeout in
// packages/workitem/src/work-items.ts), and the cards read pf ops status and each job's watch first (10 s each).
const listReadTimeout = 100_000;

/** A steer the runtime refuses before writing anything, by the host's `reason` (adapters/types.ts DeliveryRefused). */
const deliveryRefusals: Record<string, string> = {
  // Each holds only until the running turn ends: the page sends the message then (TurnRefused).
  // Claude takes no message into a turn it started by itself.
  'claude-self-started': '这一轮由 Claude 自行发起，暂不能插话；这一轮结束后自动发送。',
  // Claude's process cannot take a steer yet (it is still starting the turn).
  'claude-steer-not-ready': 'Claude 还没准备好接收插话；这一轮结束后自动发送。',
  // Pi runs no turn while it compacts (/compact): a steer or follow-up would not be taken in.
  'pi-compacting': '正在压缩上下文；压缩结束后自动发送。',
  // The host's own refusals (host.ts deliver): the turn is at a point where nothing can be delivered into it.
  'turn-ended': '这一轮刚结束；接着作为下一条消息自动发送。',
  'turn-starting': '这一轮还在启动，暂不能插话；这一轮结束后自动发送。',
  'turn-stopping': '这一轮正在停止；停止后自动发送。',
  'turn-busy': '会话正在处理别的请求，暂不能插话；这一轮结束后自动发送。',
  'steer-unsupported': '当前 Harness 不支持在回复中插话；这一轮结束后自动发送。',
  'session-busy': '会话正在处理另一条命令，请稍后再试。',
  'lifecycle': '会话正在切换；可用后自动发送。',
};
const availabilityRefusals = new Set(['session-busy', 'lifecycle']);

/** The host service answered, but not with what the request asked for: `status` and its JSON answer. */
export class HttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;
  constructor(message: string, status: number, payload: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

const workspaceStatus: Record<number, string> = {
  400: '主机拒绝了这个请求。',
  403: '该目录不在主机根目录内，或不能登记为工作空间。',
  404: '工作空间不存在，请刷新后重试。',
  409: '目录已登记、与工作空间嵌套或状态已变化，请刷新后重试。',
  422: '有 AIHub 或项目未通过校验，未做任何更改。',
  503: '无法读取工作空间登记表。',
};

/** No answer from the host service (the connection, the request's own time, a proxy that could not reach it). */
const noAnswer = (error: unknown) => error instanceof HostUnavailable || error instanceof TimedOut;

/** A lost login: thrown as is, so the page shows its reconnect hint, never a read's or an answer's own failure. */
const expired = (error: unknown): error is HttpError => error instanceof HttpError && error.status === 401;

/** A lost login the host answered from its login check (`accepted: false`): it ran nothing of the request. */
export const refusedAtLogin = (error: unknown): error is Error => expired(error) && error.payload.accepted === false;

/**
 * A write's failure as the page reads it: the workstation's `outcome: 'refused'` wrote nothing (WriteRefused with its
 * reason). Given `unknown`, any other failure but a lost login may have taken effect (CommandOutcomeUnknown, that text).
 */
function writeFailure(error: unknown, unknown?: string): unknown {
  const refusal = error instanceof HttpError ? jobRefusal(error.payload) : undefined;
  if (refusal) return new WriteRefused(refusal);
  return unknown === undefined || expired(error) ? error : new CommandOutcomeUnknown(unknown, { cause: error });
}

/** A workspace refusal reads as the workstation's own text; a lost login keeps its reconnect hint. */
function workspaceRefusal(error: unknown) {
  if (!(error instanceof HttpError) || error.status === 401) return error;
  const detail = string(error.payload.error).slice(0, 2000);
  return new HttpError(detail || workspaceStatus[error.status] || error.message, error.status, error.payload);
}

/** One request as the page transport takes it: `timeoutMs` each attempt's own time, `key` a write's request ID
 *  (README「Request IDs」), `stream` the event stream's text/event-stream answer. */
export type PageSend = (request: { method: string; path: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number;
  stream?: boolean; key?: string }) => Promise<Response>;

/** One page operation's inputs as the typed methods below take them. */
type PageCall = {
  params?: Record<string, string>;
  query?: string | URLSearchParams;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  key?: string;
  stream?: boolean;
};

type Command = { type: 'prompt'; message: string; images?: ImageAttachment[]; streamingBehavior?: 'steer' | 'followUp'; editOf?: string } | { type: 'abort' | 'resume' } | ({ type: 'extension_ui_response'; id: string } & Answer);

/** `GET`/`POST /api/harnesses`: each harness's install (with why a failed one failed) and the chosen npm registry. */
function harnessSnapshot(data: Record<string, unknown>): HarnessInstallations & { kind: 'snapshot' } {
  // The page is served by this very host (main/index.ts), so its answer is the snapshot as the host wrote it.
  const { harnesses, registry, piExtensions, node } = data as Omit<HarnessInstallations & { kind: 'snapshot' }, 'kind'>;
  return { kind: 'snapshot', harnesses, ...(registry && { registry }), ...(piExtensions && { piExtensions }), ...(node && { node }) };
}

/**
 * The page's online calls, every route a typed method: `send` is the page transport (ui/kit requests/page-transport.ts),
 * which expands no path of its own — client(transport) (client.ts) fills each operation's path parameters here.
 */
export class PageClient {
  private readonly send: PageSend;
  constructor(send: PageSend) {
    this.send = send;
  }

  /** One operation's request: the transport times each attempt (`timeoutMs`), carries a write's request ID and renews a lost login. */
  protected async raw(operation: Operation, input: PageCall = {}): Promise<Response> {
    const expand = client<Response>(request => this.send({ ...request, timeoutMs: input.timeoutMs, key: input.key, stream: input.stream }));
    return expand(operation, input);
  }

  /** One operation's JSON answer; a write carries its request ID (`key`, README「Request IDs」), the same on its repeat after a new login. */
  protected async json(operation: Operation, input: PageCall = {}) {
    const response = await this.raw(operation, { ...input, timeoutMs: input.timeoutMs ?? 25_000,
      ...(input.key === undefined && operation.method !== 'GET' && { key: randomUuid() }) });
    return record(await response.json());
  }

  async harnessInstallations(signal: AbortSignal, harness?: Harness, action?: 'update'): Promise<HarnessInstallations> {
    try {
      const snapshot = harnessSnapshot(await this.json(harness ? pageHarnesses.write : pageHarnesses.read,
        { signal, timeoutMs: 15_000, ...(harness ? { body: { harness, ...(action && { action }) } } : {}) }));
      if (harness && !snapshot.harnesses.some(row => row.id === harness)) throw new Error('主机未返回有效的 Harness 安装状态。');
      return snapshot;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) return { kind: 'expired' };
      throw error;
    }
  }

  /** Chooses the npm registry the host installs and updates the harnesses from; a refusal reads as the host's reason. */
  async setHarnessRegistry(signal: AbortSignal, registry: string): Promise<HarnessInstallations> {
    try {
      return harnessSnapshot(await this.json(pageHarnesses.write, { signal, timeoutMs: 15_000, body: { registry } }));
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) return { kind: 'expired' };
        const reason = string(error.payload.error).slice(0, 300);
        if (error.status === 400 && reason) throw new Error(reason);
      }
      throw error;
    }
  }

  async list(): Promise<SessionList> {
    // The host's own answer: rows as it wrote them, renamed and grouped as the page reads them.
    const { sessions: rows, runningSessionIds, awaitingSessionIds, backgroundSessionIds, defaultCwd } = await this.json(pageSessions.list) as {
      sessions: { id: string; name?: string; cwd: string; harness: Session['harness']; archived?: boolean; workspace?: string | null;
        general?: boolean; deletedWorkspace?: string; modified?: number; lastMessageAt?: number; seenAt?: number }[];
      runningSessionIds?: readonly string[]; awaitingSessionIds?: readonly string[]; backgroundSessionIds?: readonly string[];
      defaultCwd?: string };
    const sessions = rows.map(({ id, name, cwd, harness, archived, workspace, general, deletedWorkspace, modified,
      lastMessageAt, seenAt }): Session => ({ id, title: name || '未命名会话', cwd,
      // The host names its own harnesses; anything else it may name is an unknown one, read only (M12's rule).
      harness: isCandidateHarness(harness) ? harness : 'unknown', archived: archived === true,
      workspace: workspace ?? null, general: general === true,
      ...(deletedWorkspace && { deletedWorkspace }), ...(modified !== undefined && { modified }),
      ...(lastMessageAt !== undefined && { lastMessageAt }), ...(seenAt !== undefined && { seenAt }) }));
    return { sessions, running: [...runningSessionIds ?? []], awaiting: [...awaitingSessionIds ?? []],
      background: [...backgroundSessionIds ?? []], ...(defaultCwd && { defaultCwd }) };
  }

  // Workspaces (/api/workspaces…). A refusal shows the workstation's own text; for a pf failure that is pf's text.
  private async workspaceJson(operation: Operation, input: PageCall = {}) {
    try { return await this.json(operation, input); }
    catch (error) { throw workspaceRefusal(error); }
  }

  /** The reply of a request whose 409/422 answers carry a result, not just an error. */
  private async workspaceReply(operation: Operation, input: PageCall, statuses: readonly number[]) {
    try { return { status: 200, payload: await this.json(operation, input) }; }
    catch (error) {
      if (error instanceof HttpError && statuses.includes(error.status)) return { status: error.status, payload: error.payload };
      throw workspaceRefusal(error);
    }
  }

  private async nativeWorkspaceWrite<T>(operation: Operation, path: string, read: (value: unknown) => T, unknownText: string): Promise<T> {
    try { return read(await this.workspaceJson(operation, { body: { path }, timeoutMs: 65_000 })); }
    catch (error) {
      if (error instanceof HttpError && (error.status < 500 || error.status === 503)) throw error;
      throw new CommandOutcomeUnknown(unknownText, { cause: error });
    }
  }

  registerWorkspace(path: string) {
    return this.nativeWorkspaceWrite(pageWorkspaces.register, path, workspaceRegistered, '无法确认工作空间是否已登记，请刷新后核对。');
  }

  deregisterWorkspace(path: string) {
    return this.nativeWorkspaceWrite(pageWorkspaces.deregister, path, workspaceDeregistered, '无法确认工作空间是否已注销，请刷新后核对。');
  }

  async workspaces(signal?: AbortSignal): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson(pageWorkspaces.read, { signal }));
  }

  async renameWorkspace(path: string, name: string): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson(pageWorkspaces.patch, { body: { path, name } }));
  }

  /** 停用 or 启用: the registry only (pf's mappings and the folder stay). */
  async setWorkspaceDisabled(path: string, disabled: boolean): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson(pageWorkspaces.patch, { body: { path, disabled } }));
  }

  async initWorkspace(path: string, profile: string | null): Promise<InitResult> {
    return initResult(record(await this.workspaceJson(pageWorkspaces.init, { body: { path, profile }, timeoutMs: 125_000 })).init);
  }

  async workspaceProjects(profile: string, signal?: AbortSignal): Promise<ProjectCandidates> {
    return projectCandidates(await this.workspaceJson(pageWorkspaces.projects,
      { query: new URLSearchParams({ profile }), timeoutMs: 65_000, signal }));
  }

  async bindWorkspace(input: WorkspaceBinding): Promise<BindingResult> {
    const { path, profile, projects, expectHash, release } = input;
    let reply;
    try {
      reply = await this.workspaceReply(pageWorkspaces.bind,
        { body: { path, profile, projects, expectHash, ...(release ? { release } : {}) }, timeoutMs: release ? 905_000 : 185_000 }, [409, 422]);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new Error('无法确认项目配置是否已保存，请刷新后核对。', { cause: error });
    }
    const result = bindingResult(reply.status, reply.payload);
    if (!result) throw new Error('主机返回了无效的项目配置结果。');
    return result;
  }

  async browseWorkspace(path?: string, hidden = false, signal?: AbortSignal): Promise<WorkspaceBrowse> {
    const query = new URLSearchParams();
    if (path !== undefined) query.set('path', path);
    if (hidden) query.set('hidden', '1');
    return workspaceBrowse(await this.workspaceJson(pageWorkspaces.browse, { query, timeoutMs: 15_000, signal }));
  }

  async createWorkspaceFolder(parent: string, name: string, hidden = false): Promise<WorkspaceFolder> {
    const body = { parent, name, ...(hidden && { hidden: true }) };
    return workspaceFolder(await this.workspaceJson(pageWorkspaces.folder, { body, timeoutMs: 15_000 }));
  }

  async renameWorkspaceFolder(path: string, name: string, hidden = false): Promise<WorkspaceFolder> {
    const body = { path, name, ...(hidden && { hidden: true }) };
    return workspaceFolder(await this.workspaceJson(pageWorkspaces.renameFolder, { body, timeoutMs: 15_000 }));
  }

  async deleteWorkspaceFolder(path: string): Promise<WorkspaceFolderDeleted> {
    return workspaceFolderDeleted(await this.workspaceJson(pageWorkspaces.deleteFolder, { body: { path }, timeoutMs: 15_000 }));
  }

  async jobs(): Promise<Output<'jobs'>> {
    try {
      return jobList(await this.json(pageJobs.cards, { timeoutMs: listReadTimeout }));
    } catch (error) {
      // No answer is the connection bar's to say; the pane reads again once the connection is back.
      if (expired(error) || noAnswer(error)) throw error;
      return { cards: null, error: '无法读取工单列表，请检查连接。', failures: [] };
    }
  }

  /** The side panel's running tasks: `pf task list` of every registered workspace's Cells (no workspace parameter). */
  async tasks(): Promise<Output<'tasks'>> {
    try {
      return taskList(await this.json(pageJobs.tasks, { timeoutMs: listReadTimeout }));
    } catch (error) {
      if (expired(error) || noAnswer(error)) throw error;
      return { tasks: null, reason: '无法读取任务列表，请检查连接。' };
    }
  }

  /** The top bar's count: one `pf ops status` on the workstation, no per-job watch. */
  async runningJobs(): Promise<number | null> {
    try {
      return runningCount(await this.json(pageJobs.running));
    } catch (error) {
      if (expired(error)) throw error;
      return null;
    }
  }

  async jobDetail(wi: string, profile: string): Promise<JobDetail | null> {
    return jobDetail(await this.json(pageJobs.watch, { query: new URLSearchParams({ wi, profile }) }), wi, profile);
  }

  async jobDispatch(wi: string, profile: string): Promise<JobDispatchView> {
    const view = jobDispatchView(await this.json(pageJobs.readDispatch, { query: new URLSearchParams({ wi, profile }) }), wi);
    if (!view) throw new Error('主机返回了无效的派发设置。');
    return view;
  }

  async jobOverride(wi: string, profile: string, step: string, change: JobDispatchChange): Promise<JobDispatchResult> {
    let data: Record<string, unknown>;
    try {
      // The host gives pf override 60 s. Time out the client slightly later.
      data = await this.json(pageJobs.writeDispatch, { body: { wi, profile, step, ...change }, timeoutMs: 65_000 });
    } catch (error) {
      // Only the workstation's `outcome: 'refused'` says nothing was written.
      throw writeFailure(error);
    }
    const result = jobDispatchResult(data);
    if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
    return result;
  }


  /** `tail`: the rows a page holds, 1–200 as the host takes them. */
  async history(id: string, before?: string, tail = 50): Promise<History> {
    const response = before
      ? await this.json(pageSessions.context, { params: { id }, query: `tail=${tail}&before=${encodeURIComponent(before)}` })
      : await this.json(pageSessions.read, { params: { id }, query: `tail=${tail}` });
    const context = record(response.context);
    if ((before ? response.before !== before : response.sessionId !== id) || !Array.isArray(context.messages)) {
      throw new Error('主机未返回此会话的历史。');
    }
    const entryIds: unknown[] = Array.isArray(context.entryIds) && context.entryIds.length === context.messages.length ? context.entryIds : [];
    const messages: Message[] = [];
    const tools: HistoryTool[] = [];
    const notices: HistoryNotice[] = [];
    context.messages.forEach((item, index) => {
      const entryId = entryIds[index];
      const row = message(item);
      if (row) messages.push(validId(entryId) ? { ...row, entryId } : row);
      else if (validId(entryId)) {
        const tool = historyTool(item, entryId);
        if (tool) tools.push(tool);
        const notice = historyNotice(item, entryId);
        if (notice) notices.push(notice);
      }
    });
    const cursor = validId(context.oldestEntryId) ? context.oldestEntryId : undefined;
    if (before && context.hasMore === true && (!cursor || cursor === before)) throw new Error('主机未推进历史分页。');
    return { messages, tools, ...(notices.length ? { notices } : {}), entryIds: entryIds.filter(validId), hasMore: context.hasMore === true, before: cursor };
  }

  async create(harness: Harness, cwd: string): Promise<Session> {
    const response = await this.json(pageAgent.create, { body: { type: 'ensure_session', harness, cwd } });
    if (response.success !== true || !validId(response.sessionId) || response.harness !== harness) {
      throw new Error('主机未确认新会话，请刷新列表核对。');
    }
    // The list places a session by its cwd; until the next list the shell places it the same way.
    return { id: response.sessionId, harness, cwd, title: '新会话', archived: false, workspace: null, general: false };
  }


  async butlerSession(cell: string, project: string, wi?: string): Promise<Session> {
    const rows = await this.json(pageButler.rows, wi ? { query: new URLSearchParams({ wi }) } : {});
    const row = (Array.isArray(rows.rows) ? rows.rows : []).map(record).find(item => item.cell === cell && item.project === project);
    const ended = wi ? (Array.isArray(row?.ended) ? row.ended : []).map(record).find(item => item.wi === wi) : undefined;
    const ticket = wi && row?.ticket ? record(row.ticket) : undefined;
    const target = wi ? (ticket ?? ended) : row;
    if (!target || !validId(target.sessionId) || typeof target.cwd !== 'string' || !target.cwd.trim()) {
      throw new Error(wi ? '主机没有这张票的管家会话。' : '主机没有这个项目的管家会话。');
    }
    const harness = isCandidateHarness(target.harness) ? target.harness : undefined;
    if (!harness) throw new Error(wi ? '主机没有这张票的管家会话。' : '主机没有这个项目的管家会话。');
    return { id: target.sessionId, harness, cwd: target.cwd, title: wi ? `${wi} 的票管家` : `${project} 的管家`, archived: target === ended,
      workspace: null, general: false };
  }

  /** The workflow edit session of one copy, as the host's session ensure opens or continues it. */
  async ensureWorkflowSession(input: { workspace: string; project: string;
    profile?: string; id: string; harness: Harness }): Promise<Session> {
    const query = new URLSearchParams({ workspace: input.workspace, project: input.project,
      ...(input.profile ? { profile: input.profile } : {}) });
    const response = await this.json(laneOps.ensureSession, { query, body: { id: input.id, harness: input.harness } }) as { success: boolean; sessionId: string; harness: string; cwd: string };
    return { id: response.sessionId, harness: input.harness, cwd: response.cwd, title: '', archived: false,
      workspace: input.workspace, general: false, kind: 'workflow' };
  }

  /**
   * Deletes a session nobody used; a terminal running in its directory keeps running. The workstation refuses one with
   * messages or a run (409) and a missing one (404), with `outcome: 'refused'`: nothing was deleted.
   */
  async deleteSession(id: string): Promise<void> {
    try {
      await this.json(pageSessions.remove, { params: { id }, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error);
    }
  }

  /**
   * PATCH /api/sessions/<id> with one change — `{name}`, `{archived}` or `{seenAt}` — answering the row's new name. A
   * refusal (`outcome: 'refused'`) changed nothing and reads as the host's reason.
   */
  async updateSession(id: string, change: { name: string } | { archived: boolean } | { seenAt: number }): Promise<string> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(pageSessions.patch, { params: { id }, body: change, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error);
    }
    if (typeof response.name !== 'string') throw new Error('主机未确认会话的修改，请刷新列表核对。');
    return response.name;
  }

  /**
   * Deletes a session for good with its history and the harness's own session file. The host stops a running one first
   * and waits up to 10 s for it, so the request may take that long.
   */
  async deleteSessionWithHistory(id: string, removeWorktrees = false): Promise<void> {
    try {
      // Removing worktrees runs git for each (pi-worktree.ts): a large checkout takes a while.
      await (removeWorktrees ? this.json(pageSessions.erase, { params: { id }, query: 'worktrees=remove', timeoutMs: 180_000 })
        : this.json(pageSessions.erase, { params: { id }, timeoutMs: 30_000 }));
    } catch (error) {
      throw writeFailure(error);
    }
  }

  /** A new session holding the history before the user message of history row `entryId`. */
  async fork(id: string, entryId: string, harness: Harness): Promise<Session> {
    try {
      const response = await this.json(pageAgent.command, { params: { id }, body: { type: 'fork', entryId } });
      if (response.success !== true || !validId(response.sessionId) || response.sessionId === id ||
          response.harness !== harness || typeof response.cwd !== 'string' || !response.cwd.trim()) {
        throw new Error('主机未确认新会话。');
      }
      return { id: response.sessionId, harness, cwd: response.cwd, title: '分支会话', archived: false, workspace: null, general: false };
    } catch (error) {
      if (error instanceof HttpError && error.payload.accepted === false) throw error;
      throw new CommandOutcomeUnknown('分支结果未知，请刷新会话列表核对。', { cause: error });
    }
  }

  async status(id: string): Promise<Lease> {
    const response = await this.json(pageAgent.lease, { params: { id } });
    if (response.success !== true || typeof response.running !== 'boolean') throw new Error('主机未返回会话运行状态。');
    // The lease keeps the statistics next to the usage (`usageStats`); the client reads them as one report.
    const usage = contextUsage({ ...record(response.contextUsage), stats: response.usageStats });
    const background = typeof response.background === 'number' && Number.isSafeInteger(response.background) && response.background > 0
      ? response.background : undefined;
    return { running: response.running, awaiting: response.awaitingInput === true, ...(usage ? { contextUsage: usage } : {}),
      ...(background ? { background } : {}) };
  }

  /** At most 8 KiB of a task's log: its tail, or the bytes just before `before` (scrolling back). */
  async backgroundOutput(id: string, taskId: string, before?: number): Promise<BackgroundOutput> {
    const query = `maxBytes=8192${before === undefined ? '' : `&before=${before}`}`;
    const output = backgroundOutput(await this.json(pageSessions.backgroundOutput,
      { params: { id, task: taskId }, query, timeoutMs: 15_000 }));
    if (!output) throw new Error('主机未返回这个任务的日志。');
    return output;
  }

  /** The host checks the task's process before it signals it; a task already ended is refused, nothing stopped. */
  async stopBackground(id: string, taskId: string): Promise<void> {
    try {
      await this.json(pageSessions.stopBackground, { params: { id, task: taskId }, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error, '停止结果未知，请稍后查看任务状态。');
    }
  }

  /** Claude answers whether it moved the sub-agent to the background; a host without the route answers 404. */
  async detachAgent(id: string, taskId: string): Promise<void> {
    try {
      await this.json(pageSessions.detachAgent, { params: { id, task: taskId }, timeoutMs: 15_000 });
    } catch (error) {
      // A host before the move had no route for it: nothing moved, the text stays to send again.
      if (error instanceof HttpError && error.status === 404) throw new WriteRefused('此主机版本不能转话前台运行的子 Agent，请先升级主机。');
      throw writeFailure(error, '转到后台的结果未知，没有转话。');
    }
  }

  /** The host hands the steer to the sub-agent's Pi and answers once it is queued (at most ~5 s). */
  async steerBackground(id: string, taskId: string, message: string): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(pageSessions.steerBackground, { params: { id, task: taskId }, body: { message }, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error, '插话结果未知，请查看子会话记录核对。');
    }
    if (response.disposition !== 'queued') throw new CommandOutcomeUnknown('主机未确认插话，请查看子会话记录核对。');
  }

  async backgroundTranscript(id: string, taskId: string): Promise<BackgroundTranscript> {
    const transcript = backgroundTranscript(await this.json(pageSessions.backgroundTranscript,
      { params: { id, task: taskId }, query: 'tail=100', timeoutMs: 15_000 }), taskId);
    if (!transcript) throw new Error('主机未返回这个子 Agent 的会话记录。');
    return transcript;
  }

  /** The worktrees a session's sub-agents kept (`GET /api/sessions/<id>/worktrees`). */
  async sessionWorktrees(id: string): Promise<SubagentWorktreeState[]> {
    const response = await this.json(pageSessions.worktrees, { params: { id }, timeoutMs: 30_000 });
    const rows = Array.isArray(response.worktrees) ? response.worktrees.map(row => subagentWorktreeState(row, String(record(row).agentId))) : undefined;
    if (!rows || rows.some(row => !row)) throw new Error('主机未返回有效的子代理工作树列表。');
    return rows as SubagentWorktreeState[];
  }

  /** An isolated sub-agent's worktree as the host reads it now. */
  async subagentWorktree(id: string, taskId: string): Promise<SubagentWorktreeState> {
    const state = subagentWorktreeState(await this.json(pageSessions.worktree, { params: { id, task: taskId }, timeoutMs: 30_000 }), taskId);
    if (!state) throw new Error('主机未返回这个子 Agent 的 worktree。');
    return state;
  }

  /** The host removes the kept worktree of an ended sub-agent (git may take a while on a large checkout). */
  async removeSubagentWorktree(id: string, taskId: string): Promise<SubagentWorktreeState> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(pageSessions.removeWorktree, { params: { id, task: taskId }, body: { action: 'remove' }, timeoutMs: 120_000 });
    } catch (error) {
      throw writeFailure(error, '移除结果未知，请稍后重新查看 worktree 状态。');
    }
    const state = response.ok === true ? subagentWorktreeState(response, taskId) : undefined;
    if (!state) throw new CommandOutcomeUnknown('主机未确认移除，请稍后重新查看 worktree 状态。');
    return state;
  }

  async harnessOptions(id: string, catalog: boolean) {
    const response = await this.json(pageAgent.command, { params: { id }, body: { type: 'get_harness_options', catalog } });
    return parseHarnessOptions(response);
  }

  /** The session's commands for the 「/」 palette (host.ts commands). */
  async sessionCommands(id: string): Promise<SessionCommands> {
    const response = await this.json(pageAgent.command, { params: { id }, body: { type: 'get_commands' } });
    if (!Array.isArray(response.commands)) throw new Error('主机未返回命令列表。');
    return { commands: sessionCommands(response.commands), ...(typeof response.unavailable === 'string' && response.unavailable
      ? { unavailable: response.unavailable.slice(0, 200) } : {}) };
  }

  async configureHarness(id: string, input: unknown) {
    const change = harnessChange(input);
    if (!change) throw new Error('请选择一个有效的模型或 Effort。');
    try {
      const response = await this.json(pageAgent.command, { params: { id }, body: { type: 'set_harness_options', change } });
      return parseHarnessOptions(response);
    } catch (error) {
      if (error instanceof HttpError && error.payload.accepted === false) throw error;
      throw new CommandOutcomeUnknown('选项变更结果未知，请核对当前值。', { cause: error });
    }
  }

  /** `requestId`: the command's request ID, the same when it goes again after its answer was lost (AnswerLost). */
  async command(id: string, command: Command, requestId?: string) {
    try {
      const response = await this.json(pageAgent.command, { params: { id }, body: command, key: requestId });
      if (response.success !== true) throw new HttpError(string(response.error).slice(0, 2000) || '主机未确认命令。', 200, response);
    } catch (error) {
      if (command.type === 'prompt' && error instanceof HttpError && error.payload.accepted === false) {
        // The runtime refused the message before writing it, for a reason the page can name (host.ts deliver).
        const code = string(error.payload.reason);
        const reason = deliveryRefusals[code];
        if (reason) throw new TurnRefused(reason, availabilityRefusals.has(code));
        // Another refusal the host names (a busy session, an edit that cannot run now) changed nothing: it reads as the
        // host's own words, not as a status.
        const words = string(error.payload.error).slice(0, 2000);
        throw code && words ? new WriteRefused(words) : error;
      }
      // A lost login that could not be renewed, refused at the host's login check: nothing ran, the command may go again.
      if (refusedAtLogin(error)) throw new WriteRefused(error.message);
      if (error instanceof HostUnavailable || error instanceof TimedOut) throw new AnswerLost('网络中断，命令结果未知。', { cause: error });
      throw new CommandOutcomeUnknown('命令结果未知，请查看会话状态。', { cause: error });
    }
  }

  /** The page's one event stream (`GET /api/stream`); its first frame names it. */
  async openStream(signal: AbortSignal) {
    const response = await this.raw(pageStream.open, { signal, stream: true });
    if (!response.body) throw new Error('主机未返回事件流。');
    return response.body;
  }

  /** A short request on the page's event stream: watch a session, a terminal command, or close a channel. */
  async streamCommand(stream: string, action: 'watch' | 'shell' | 'close', body: Record<string, unknown>) {
    if (!validId(stream)) throw new Error('事件流标识无效。');
    await this.json(pageStream[action], { params: { id: stream }, body, timeoutMs: 15_000 });
  }
}

/**
 * A page client as a workstation connection holds it (session/connection.ts): its transport (ui/kit
 * requests/page-transport.ts) signs in, renews a lost login, tracks the page's requests and closes itself.
 */
export type PageConnection = PageClient & {
  readonly origin: string;
  readonly device?: boolean;
  authenticate(config: Config): Promise<void>;
  close(): void;
};
