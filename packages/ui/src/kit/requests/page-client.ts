import {
  client, pageAgent, pageAgents, pageButler, pageHarnesses, pageJobs, pageSessions, pageStream, pageWorkspaces, laneOps,
  contextUsage, harnessChange, parseHarnessOptions, sessionCommands, isCandidateHarness, AnswerLost,
  CommandOutcomeUnknown, HostUnavailable, TimedOut, TurnRefused, WriteRefused, jobDetail, jobDispatchResult,
  jobDispatchView, jobList, jobRefusal, backgroundOutput, backgroundTranscript, historyNotice, historyTool, message,
  randomUuid, record, runnerName, subagentWorktreeState, bindingResult, initResult, projectCandidates, workspaceBrowse,
  workspaceDeregistered, workspaceFolder, workspaceFolderDeleted, workspaceIndex, workspaceRegistered,
} from '@polyforge/contract';
import type {
  Operation, InitResult, SessionCommands, WorkspaceBrowse, WorkspaceFolder, WorkspaceFolderDeleted, WorkspaceIndex,
  Answer, Config, Harness, HarnessInstallations, History, HistoryNotice, HistoryTool, HistoryTurn, ImageAttachment,
  JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchView, Lease, Message, Output, Session, SessionList,
  BackgroundOutput, BackgroundTranscript, SubagentWorktreeState, BindingResult, ProjectCandidates, WorkspaceBinding,
  AgentChange, AgentsReply, LastReply,
} from '@polyforge/contract';
import { tryoutEnsureBody, tryoutSessionFrom, type TryoutEnsureResponse } from './tryout-request.ts';

const string = (value: unknown) => typeof value === 'string' ? value : '';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
// Longer than the host's own 65 s (listTimeout in packages/workitem/src/work-items.ts).
const listReadTimeout = 100_000;

const deliveryRefusals: Record<string, string> = {
  'claude-self-started': '这一轮由 Claude 自行发起，暂不能插话；这一轮结束后自动发送。',
  'claude-steer-not-ready': 'Claude 还没准备好接收插话；这一轮结束后自动发送。',
  'pi-compacting': '正在压缩上下文；压缩结束后自动发送。',
  'turn-ended': '这一轮刚结束；接着作为下一条消息自动发送。',
  'turn-starting': '这一轮还在启动，暂不能插话；这一轮结束后自动发送。',
  'turn-stopping': '这一轮正在停止；停止后自动发送。',
  'turn-busy': '会话正在处理别的请求，暂不能插话；这一轮结束后自动发送。',
  'steer-unsupported': '当前 Harness 不支持在回复中插话；这一轮结束后自动发送。',
  'session-busy': '会话正在处理另一条命令，请稍后再试。',
  'lifecycle': '会话正在切换；可用后自动发送。',
};
const availabilityRefusals = new Set(['session-busy', 'lifecycle']);
const switchTimeout = 90_000;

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

const noAnswer = (error: unknown) => error instanceof HostUnavailable || error instanceof TimedOut;

const expired = (error: unknown): error is HttpError => error instanceof HttpError && error.status === 401;

export const refusedAtLogin = (error: unknown): error is Error => expired(error) && error.payload.accepted === false;

function writeFailure(error: unknown, unknown?: string): unknown {
  const refusal = error instanceof HttpError ? jobRefusal(error.payload) : undefined;
  if (refusal) return new WriteRefused(refusal);
  return unknown === undefined || expired(error) ? error : new CommandOutcomeUnknown(unknown, { cause: error });
}

function workspaceRefusal(error: unknown) {
  if (!(error instanceof HttpError) || error.status === 401) return error;
  const detail = string(error.payload.error).slice(0, 2000);
  return new HttpError(detail || workspaceStatus[error.status] || error.message, error.status, error.payload);
}

export type PageSend = (request: { method: string; path: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number;
  stream?: boolean; key?: string }) => Promise<Response>;

type PageCall = {
  params?: Record<string, string>;
  query?: string | URLSearchParams;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  key?: string;
  stream?: boolean;
};

type Command = { type: 'prompt'; message: string; images?: ImageAttachment[]; streamingBehavior?: 'steer' | 'followUp'; editOf?: string; harness?: Harness; stops?: string[]; queued?: true; asked?: number } | { type: 'abort' | 'resume' } | ({ type: 'extension_ui_response'; id: string } & Answer);

function harnessSnapshot(data: Record<string, unknown>): HarnessInstallations & { kind: 'snapshot' } {
  const { harnesses, registry, piExtensions, node } = data as Omit<HarnessInstallations & { kind: 'snapshot' }, 'kind'>;
  return { kind: 'snapshot', harnesses, ...(registry && { registry }), ...(piExtensions && { piExtensions }), ...(node && { node }) };
}

export class PageClient {
  private readonly send: PageSend;
  constructor(send: PageSend) {
    this.send = send;
  }

  protected async raw(operation: Operation, input: PageCall = {}): Promise<Response> {
    const expand = client<Response>(request => this.send({ ...request, timeoutMs: input.timeoutMs, key: input.key, stream: input.stream }));
    return expand(operation, input);
  }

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
    const { sessions: rows, runningSessionIds, awaitingSessionIds, backgroundSessionIds, workingSince, defaultCwd } = await this.json(pageSessions.list) as {
      sessions: { id: string; name?: string; cwd: string; harness: Session['harness']; archived?: boolean; public?: boolean; workspace?: string | null;
        general?: boolean; deletedWorkspace?: string; createdAt?: number; modified?: number; lastMessageAt?: number; messageCount?: number; seenAt?: number; pinnedAt?: number; blank?: boolean; startedBy?: string; fromStep?: Session['fromStep'];
        agent?: Session['agent']; onDuty?: true; timed?: true; handedTo?: string; continued?: true; handover?: Session['handover']; outdated?: true; modelOut?: Session['modelOut']; age?: Session['age'] }[];
      runningSessionIds?: readonly string[]; awaitingSessionIds?: readonly string[]; backgroundSessionIds?: readonly string[]; workingSince?: Record<string, number>;
      defaultCwd?: string };
    const sessions = rows.map(({ id, name, cwd, harness, archived, public: shared, workspace, general, deletedWorkspace, createdAt, modified,
      lastMessageAt, messageCount, seenAt, pinnedAt, blank, agent, onDuty, timed, startedBy, fromStep, handedTo, continued, handover, outdated, modelOut, age }): Session => ({ id, title: name || '未命名会话', cwd,
      harness: isCandidateHarness(harness) ? harness : 'unknown', archived: archived === true, ...(shared && { public: true }),
      workspace: workspace ?? null, general: general === true,
      ...(deletedWorkspace && { deletedWorkspace }), ...(createdAt !== undefined && { createdAt }), ...(modified !== undefined && { modified }),
      ...(lastMessageAt !== undefined && { lastMessageAt }), ...(messageCount !== undefined && { messageCount }),
      ...(seenAt !== undefined && { seenAt }), ...(pinnedAt !== undefined && { pinnedAt }), ...(blank && { blank }), ...(agent && { agent }), ...(startedBy && { startedBy }), ...(fromStep && { fromStep }),
      ...(onDuty && { onDuty }), ...(timed && { timed }), ...(handedTo && { handedTo }), ...(continued && { continued }), ...(handover && { handover }), ...(outdated && { outdated }), ...(modelOut && { modelOut }), ...(age && { age }) }));
    return { sessions, running: [...runningSessionIds ?? []], awaiting: [...awaitingSessionIds ?? []],
      background: [...backgroundSessionIds ?? []], ...(workingSince && { workingSince }), ...(defaultCwd && { defaultCwd }) };
  }

  private async workspaceJson(operation: Operation, input: PageCall = {}) {
    try { return await this.json(operation, input); }
    catch (error) { throw workspaceRefusal(error); }
  }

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
      if (expired(error) || noAnswer(error)) throw error;
      return { cards: null, error: '无法读取工单列表，请检查连接。', failures: [] };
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
      // Longer than the 60 s the host gives pf override.
      data = await this.json(pageJobs.writeDispatch, { body: { wi, profile, step, ...change }, timeoutMs: 65_000 });
    } catch (error) {
      throw writeFailure(error);
    }
    const result = jobDispatchResult(data);
    if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
    return result;
  }


  async history(id: string, before?: string, tail = 50, from?: string): Promise<History> {
    const response = before
      ? await this.json(pageSessions.context, { params: { id }, query: `tail=${tail}&before=${encodeURIComponent(before)}${from ? `&from=${encodeURIComponent(from)}` : ''}`,
        ...(from && { timeoutMs: 65_000 }) })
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
    const woken = record(context.wake);
    const wake = validId(woken.entryId) ? historyNotice(woken.message, woken.entryId) : undefined;
    return { messages, tools, ...(notices.length ? { notices } : {}), entryIds: entryIds.filter(validId), hasMore: context.hasMore === true, before: cursor,
      ...(response.lastReply !== undefined && { lastReply: response.lastReply as LastReply }),
      ...(wake && { wake }),
      ...(response.turns !== undefined && { turns: response.turns as HistoryTurn[] }) };
  }

  async agents(): Promise<AgentsReply> {
    try { return await this.json(pageAgents.read) as AgentsReply; }
    catch (error) { throw workspaceRefusal(error); }
  }

  async changeAgent(input: AgentChange): Promise<AgentsReply> {
    try { return await this.json(pageAgents.write, { body: input }) as AgentsReply; }
    catch (error) { throw workspaceRefusal(error); }
  }

  async create(start: Harness | { agent: string; project?: string }, cwd: string, replaces?: string): Promise<Session & { existing?: true }> {
    const plain = typeof start === 'string';
    const response = await this.json(pageAgent.create, { body: { type: 'ensure_session', ...(plain ? { harness: start } : start), cwd, replaces } })
      .catch((error: unknown) => { throw plain ? error : workspaceRefusal(error); });
    const { sessionId, harness, agent, onDuty, existing } = response;
    if (response.success !== true || !validId(sessionId) || !isCandidateHarness(harness) || (plain && harness !== start)) {
      throw new Error('主机未确认新会话，请刷新列表核对。');
    }
    return { id: sessionId, harness, cwd, title: '新会话', archived: false, workspace: null, general: false,
      ...(agent === undefined ? { blank: true } : { agent: agent as Session['agent'] }), ...(onDuty === true && { onDuty }), ...(existing === true && { existing }) };
  }

  agentDraftSession(draft: string): Promise<Session> { return this.editingSession({ draft }); }
  skillDraftSession(skill: string): Promise<Session> { return this.editingSession({ skill }); }
  automationDraftSession(automation: string): Promise<Session> { return this.editingSession({ automation }); }
  tryoutSession(tryout: { kind: 'agent' | 'skill'; id: string }, cwd: string, opts?: { project?: string; harness?: Harness }) {
    return this.editingSession(tryoutEnsureBody(tryout, cwd, opts));
  }
  private async editingSession(subject: Record<string, unknown>): Promise<Session & { opening?: string }> {
    try { return tryoutSessionFrom(await this.json(pageAgent.create, { body: { type: 'ensure_session', ...subject } }) as TryoutEnsureResponse); }
    catch (error) { throw workspaceRefusal(error); }
  }

  async butlerSession(cell: string, project: string, wi: string): Promise<Session> {
    const rows = await this.json(pageButler.rows, { query: new URLSearchParams({ wi }) });
    const row = (Array.isArray(rows.rows) ? rows.rows : []).map(record).find(item => item.cell === cell && item.project === project);
    const ended = (Array.isArray(row?.ended) ? row.ended : []).map(record).find(item => item.wi === wi);
    const target = row?.ticket ? record(row.ticket) : ended;
    const harness = isCandidateHarness(target?.harness) ? target.harness : undefined;
    if (!target || !harness || !validId(target.sessionId) || typeof target.cwd !== 'string' || !target.cwd.trim()) {
      throw new Error(`主机上没有 ${wi} 的${runnerName(wi)}会话。`);
    }
    return { id: target.sessionId, harness, cwd: target.cwd, title: `${wi} 的${runnerName(wi)}`, archived: target === ended,
      workspace: null, general: false, run: { hub: cell, project, wi } };
  }

  async ensureWorkflowSession(id: string): Promise<Session> {
    const response = await this.json(laneOps.ensureSession, { body: { id } }) as { sessionId: string; harness: Harness; cwd: string };
    return { id: response.sessionId, harness: response.harness, cwd: response.cwd, title: '', archived: false,
      workspace: null, general: false, kind: 'workflow' };
  }

  async deleteSession(id: string): Promise<void> {
    try {
      await this.json(pageSessions.remove, { params: { id }, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error);
    }
  }

  async updateSession(id: string, change: { name: string } | { archived: boolean } | { public: boolean } | { pinned: boolean } | { seenAt: number }): Promise<string> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(pageSessions.patch, { params: { id }, body: change, timeoutMs: 'archived' in change ? 30_000 : 15_000 });
    } catch (error) {
      throw writeFailure(error);
    }
    if (typeof response.name !== 'string') throw new Error('主机未确认会话的修改，请刷新列表核对。');
    return response.name;
  }

  async deleteSessionWithHistory(id: string, removeWorktrees = false): Promise<void> {
    try {
      await (removeWorktrees ? this.json(pageSessions.erase, { params: { id }, query: 'worktrees=remove', timeoutMs: 180_000 })
        : this.json(pageSessions.erase, { params: { id }, timeoutMs: 30_000 }));
    } catch (error) {
      throw writeFailure(error);
    }
  }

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
    const usage = contextUsage({ ...record(response.contextUsage), stats: response.usageStats });
    const background = typeof response.background === 'number' && Number.isSafeInteger(response.background) && response.background > 0
      ? response.background : undefined;
    return { running: response.running, awaiting: response.awaitingInput === true, ...(usage ? { contextUsage: usage } : {}),
      ...(background ? { background } : {}) };
  }

  async backgroundOutput(id: string, taskId: string, before?: number): Promise<BackgroundOutput> {
    const query = `maxBytes=8192${before === undefined ? '' : `&before=${before}`}`;
    const output = backgroundOutput(await this.json(pageSessions.backgroundOutput,
      { params: { id, task: taskId }, query, timeoutMs: 15_000 }));
    if (!output) throw new Error('主机未返回这个任务的日志。');
    return output;
  }

  async stopBackground(id: string, taskId: string): Promise<void> {
    try {
      await this.json(pageSessions.stopBackground, { params: { id, task: taskId }, timeoutMs: 15_000 });
    } catch (error) {
      throw writeFailure(error, '停止结果未知，请稍后查看任务状态。');
    }
  }

  async detachAgent(id: string, taskId: string): Promise<void> {
    try {
      await this.json(pageSessions.detachAgent, { params: { id, task: taskId }, timeoutMs: 15_000 });
    } catch (error) {
      // A host without this route answers 404: nothing moved.
      if (error instanceof HttpError && error.status === 404) throw new WriteRefused('此主机版本不能转话前台运行的子 agent，请先升级主机。');
      throw writeFailure(error, '转到后台的结果未知，没有转话。');
    }
  }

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
    if (!transcript) throw new Error('主机未返回这个子 agent 的会话记录。');
    return transcript;
  }

  async sessionWorktrees(id: string): Promise<SubagentWorktreeState[]> {
    const response = await this.json(pageSessions.worktrees, { params: { id }, timeoutMs: 30_000 });
    const rows = Array.isArray(response.worktrees) ? response.worktrees.map(row => subagentWorktreeState(row, String(record(row).agentId))) : undefined;
    if (!rows || rows.some(row => !row)) throw new Error('主机未返回有效的子代理工作树列表。');
    return rows as SubagentWorktreeState[];
  }

  async subagentWorktree(id: string, taskId: string): Promise<SubagentWorktreeState> {
    const state = subagentWorktreeState(await this.json(pageSessions.worktree, { params: { id, task: taskId }, timeoutMs: 30_000 }), taskId);
    if (!state) throw new Error('主机未返回这个子 agent 的 worktree。');
    return state;
  }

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

  async sessionCommands(id: string): Promise<SessionCommands> {
    const response = await this.json(pageAgent.command, { params: { id }, body: { type: 'get_commands' } });
    if (!Array.isArray(response.commands)) throw new Error('主机未返回命令列表。');
    return { commands: sessionCommands(response.commands), ...(typeof response.unavailable === 'string' && response.unavailable
      ? { unavailable: response.unavailable.slice(0, 200) } : {}) };
  }

  async reloadSession(id: string): Promise<void> {
    try { await this.json(pageAgent.command, { params: { id }, body: { type: 'reload' }, timeoutMs: 30_000 }); }
    catch (error) { throw workspaceRefusal(error); }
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

  async command(id: string, command: Command, requestId?: string) {
    try {
      const response = await this.json(pageAgent.command, { params: { id }, body: command, key: requestId,
        ...(command.type === 'prompt' && command.images?.length ? { timeoutMs: 300_000 }
          : (command.type === 'abort' || command.type === 'prompt' && command.harness) && { timeoutMs: switchTimeout }) });
      if (response.success !== true) throw new HttpError(string(response.error).slice(0, 2000) || '主机未确认命令。', 200, response);
      return response as { sessionId?: string; taken?: string };
    } catch (error) {
      if (command.type === 'prompt' && error instanceof HttpError && error.payload.accepted === false) {
        const code = string(error.payload.reason);
        const reason = deliveryRefusals[code];
        if (reason) throw new TurnRefused(reason, availabilityRefusals.has(code));
        const words = string(error.payload.error).slice(0, 2000);
        if (error.payload.tasks) throw Object.assign(new WriteRefused(words), { tasks: error.payload.tasks });
        throw words ? new WriteRefused(words) : error;
      }
      if (refusedAtLogin(error)) throw new WriteRefused(error.message);
      if (error instanceof HostUnavailable || error instanceof TimedOut) throw new AnswerLost('网络中断，命令结果未知。', { cause: error });
      throw new CommandOutcomeUnknown('命令结果未知，请查看会话状态。', { cause: error });
    }
  }

  async openStream(signal: AbortSignal) {
    const response = await this.raw(pageStream.open, { signal, stream: true });
    if (!response.body) throw new Error('主机未返回事件流。');
    return response.body;
  }

  async streamCommand(stream: string, action: 'watch' | 'shell' | 'close', body: Record<string, unknown>) {
    if (!validId(stream)) throw new Error('事件流标识无效。');
    await this.json(pageStream[action], { params: { id: stream }, body, timeoutMs: 15_000 });
  }
}

export type PageConnection = PageClient & {
  readonly origin: string;
  readonly device?: boolean;
  authenticate(config: Config): Promise<void>;
  close(): void;
};
