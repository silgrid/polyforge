import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { catalogModel, contextUsage, harnessEfforts, namedBy, pictureName, readHandover, readPicks, sameModel, sessionBusyText, subagentWorktree } from '@polyforge/contract';
import type { BackgroundTask, Catalog, DebugSessionRow, Harness, HarnessPicks, SessionBusy, SessionCommand, SessionCommands, SessionHold, TurnWord } from '@polyforge/contract';
import { allowAll, compileClaudeSession, sameAccess } from './access/index.ts';
import type { Access } from './access/index.ts';
import { accountNotice, DeliveryRefused, reloadNote, turnMark, usageReadyMark } from './adapters/types.ts';
import type { AccessCapability, Adapter, ImageAttachment, InputSource, NextDispatchInput, Runtime } from './adapters/types.ts';
import { authorizedCwd } from '@polyforge/settings/host';
import { toolImages } from './history-images.ts';
import { object as record } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';
import { refused } from './errors.ts';
import type { Data } from './errors.ts';
import { LiveReply, Writing } from './live-reply.ts';
import { permissionChoice, permissionPresets, permissionRefusal } from './permissions.ts';
import { permissionsLocked, switchRefusal } from './refusals.ts';
import { modelLabel, toolResultText } from './store.ts';
import { carriedText } from './carry.ts';
import type { Session, SessionStore, ToolProjection } from './store.ts';
import { backgroundTask, subagentProjection, toolArgs, toolDiff } from './tool-projection.ts';
import { TurnRecorder, type TurnEndHow, type TurnRecordOptions } from './turn-record.ts';
import { WorkClock } from './work-clock.ts';

type RuntimeSlot = {
  starting?: Promise<Runtime>; runtime?: Runtime; retiring?: boolean;
  listing?: boolean;
  resumeAt?: string; cut?: string; echo?: Data; exited?: () => void; note?: string;
};
const ownEvents = new Set(['connected', 'agent_start', 'queue_update', 'prompt_error', 'background_task']);
type ToolCall = { toolKey: string; toolName: string; ended: boolean; saved: ToolProjection; agentSaved?: boolean; startedAt: number };
export type DispatchBoundary = {
  beforeSettle(id: string, turn: { token: string; dispatch?: string }): Promise<NextDispatchInput | undefined>;
  stopped?(id: string): boolean;
  requestStarted?(id: string): void;
};
type Turn = {
  token: string;
  started: boolean;
  boundary?: boolean;
  openingRecorded?: boolean;
  hasError?: boolean;
  error?: string;
  resetsAt?: number;
  model?: string;
  writePending?: boolean;
  buffered?: Data[];
  abortRequested: boolean;
  tools: Map<string, ToolCall>;
  queue?: Data;
  reply?: LiveReply;
  writing?: Writing;
  since: number;
  clock: WorkClock;
  source: InputSource;
  sendId?: string;
  dispatch?: string;
};
export type HostReservation =
  | { outcome: 'accepted'; token: string; start(onCommitted?: () => void): Promise<void> }
  | { outcome: 'deferred'; reason: string; detail: string }
  | { outcome: 'refused'; reason: string; detail: string };
type KeptRead<T> = { result: Promise<T | null>; account: string | undefined; expiresAt: number };
/** `holds`: the turn waits for the answer; a sub-agent in the background asks beside it. */
type Dialog = { nativeId: string; event: Data; holds: boolean };
type Listener = (event: Data, seq?: number) => void;
export const journalEvents = 2000;
export const journalBytes = 2 * 1024 * 1024;
const coalescedTypes = new Set(['tool_execution_update', 'subagent_update']);
export const coalesceMs = 150;

const claudeRules = '规则已下发，由 Claude 执行。';
const queuePreviewItems = 20;
const queuePreviewText = 200;
const agentCallMemory = 256;
// 137 comes from a wrapper whose child was killed; both are what the kernel's OOM killer leaves.
const killedExit = /\bexited \((?:SIGKILL|137)\)/;
const plainEventType = /^[a-z_]{1,40}$/;
const killedMessage = '会话运行时被系统强制结束（SIGKILL），本轮未完成。可能因为内存不足。';
const noHarnessCommands = '工作流编辑会话和管家会话不提供扩展命令与技能。';
export const notStarted = 'Could not start the session runtime.', exitedEarly = 'Runtime exited before the prompt completed.';
const startFailure = () => failure(502, notStarted, { accepted: false });

function selection(value: unknown, harness: Harness): HarnessPicks {
  const picks = readPicks(value, harness);
  if (!picks || Boolean(picks.model) === Boolean(picks.effort)) {
    throw failure(400, '请选择一个有效的模型或 Effort。', { accepted: false });
  }
  return picks;
}

export class SessionHost {
  private slot?: RuntimeSlot;
  private turn?: Turn;
  private dispatching = false;
  private delivering = false;
  private controlling = false;
  private sends: { id: string; text?: string; prompt?: true }[] = [];
  private echoBuffered: Data[] = [];
  private lastTurnToken?: string;
  private settledBoundaryToken?: string;
  private catalogRead?: KeptRead<Catalog>;
  private commandRead?: KeptRead<SessionCommand[]>;
  private forkLock?: { changed: boolean };
  closed = false;
  stopped = false;
  /** Who opened the running turn, or the last one: the id of the message sent, `own` for the harness itself. */
  opener?: string;
  private exiting = false;
  private firstNote?: string;
  private readonly listeners = new Set<Listener>();
  readonly epoch = randomUUID();
  private seq = 0;
  private readonly progress = new Map<string, Data>();
  private holding?: ReturnType<typeof setTimeout>;
  private readonly journal: { seq: number; event: Data; size: number }[] = [];
  private journalSize = 0;
  private readonly dialogs = new Map<string, Dialog>();
  private readonly background = new Map<string, BackgroundTask>();
  private readonly agentCalls = new Map<string, ToolCall>();
  private runtimeAt?: number;
  private starts = 0;
  private lastEvent?: { type: string; at: number };
  private lastExit?: { at: number; killed: boolean };

  constructor(store: SessionStore, session: Session, adapter: Adapter, workspace: string | (() => string), onKilled?: () => void,
    onBackground?: (task: BackgroundTask) => void, env?: Readonly<Record<string, string>>, onRow?: (event: Data) => void,
    onIdle?: () => void, boundaryPort?: DispatchBoundary, onDeliverable?: () => void,
    wordOf?: (letter: string) => TurnWord | 'none' | undefined, turnRecord?: TurnRecordOptions) {
    this.onRow = onRow;
    this.onIdle = onIdle;
    this.boundaryPort = boundaryPort;
    this.onDeliverable = onDeliverable;
    this.wordOf = wordOf;
    this.store = store;
    this.session = session;
    this.adapter = adapter;
    this.workspace = workspace;
    this.onKilled = onKilled;
    this.onBackground = onBackground;
    this.env = env;
    this.turns = turnRecord ? new TurnRecorder(turnRecord, session, store.hasChatHistory(session.id)) : undefined;
  }

  private readonly store: SessionStore;
  private readonly session: Session;
  private readonly adapter: Adapter;
  private readonly workspace: string | (() => string);
  private readonly onKilled?: () => void;
  private readonly onBackground?: (task: BackgroundTask) => void;
  private readonly onRow?: (event: Data) => void;
  private readonly onIdle?: () => void;
  private readonly boundaryPort?: DispatchBoundary;
  private readonly onDeliverable?: () => void;
  private readonly wordOf?: (letter: string) => TurnWord | 'none' | undefined;
  private readonly env?: Readonly<Record<string, string>>;
  private readonly turns?: TurnRecorder;
  private readonly exitWatchers = new Set<() => void>();

  watchExit(listener: () => void): () => void {
    this.exitWatchers.add(listener);
    return () => this.exitWatchers.delete(listener);
  }

  status() {
    const running = this.turn !== undefined;
    const awaitingInput = this.dialogs.size > 0;
    const { contextUsage, usageStats } = this.session;
    return { running, awaitingInput, interrupted: !running && this.session.inFlight, ...(contextUsage ? { contextUsage } : {}),
      ...(usageStats ? { usageStats } : {}), ...(this.working ? { background: this.working } : {}) };
  }

  get gone(): boolean { return !this.slot || this.slot.retiring === true; }

  get held(): boolean { return this.holds().length > 0; }

  openingAvailable(): boolean {
    const slot = this.slot;
    return !this.exiting && !this.forkLock && !this.turn && !this.dispatching && !this.delivering && !this.controlling &&
      !slot?.retiring && !(slot?.starting && !slot.listing);
  }

  holds(): SessionHold[] {
    const slot = this.slot;
    const flags: Record<SessionHold, unknown> = {
      turn: this.turn, awaitingInput: this.status().awaitingInput, runtimeBusy: this.runtimeBusy(), starting: slot?.starting,
      retiring: slot?.retiring, dispatching: this.dispatching, delivering: this.delivering, controlling: this.controlling,
      forking: this.forkLock,
    };
    return (Object.keys(flags) as SessionHold[]).filter(key => flags[key]);
  }

  private runtimeBusy(): boolean {
    try { return this.slot?.runtime?.options?.().busy === true; }
    catch { return false; }
  }

  runningBackground(taskId: string): BackgroundTask | undefined { return this.background.get(taskId); }

  backgroundTasks(): BackgroundTask[] { return [...this.background.values()]; }

  get leavesAccount(): boolean {
    const runtime = this.slot?.runtime;
    return Boolean(runtime && runtime.account !== this.adapter.account?.().key && !runtime.permissionsBusy?.());
  }

  get backgroundRunning(): boolean { return this.working > 0; }

  get cutShort(): boolean { return !this.stopped && !this.dialogs.size && (this.turn !== undefined || this.working > 0); }

  private get work(): BackgroundTask[] { return this.backgroundTasks().filter(task => task.kind !== 'cron'); }

  private get working(): number { return this.work.length; }

  /** When its turn began, else its oldest background work. */
  get workingSince(): number | undefined { return this.turn?.since ?? (this.working ? Math.min(...this.work.map(task => task.startedAt!)) : undefined); }

  debug(): DebugSessionRow {
    const { slot, turn } = this;
    const runtime = !slot ? 'none' : slot.retiring ? 'retiring' : slot.runtime ? 'ready' : slot.starting ? 'starting' : 'none';
    const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
    const holds = this.holds();
    return {
      id: this.session.id, harness: this.session.harness, kind: 'chat',
      runtime, runtimeSince: runtime === 'none' ? null : this.runtimeAt ?? null, starts: this.starts,
      turn: !turn ? 'idle' : turn.started ? 'running' : 'waiting', turnSince: turn?.since ?? null,
      abortRequested: turn?.abortRequested ?? false,
      queued: count(turn?.queue?.steeringCount) + count(turn?.queue?.followUpCount),
      tools: [...turn?.tools.values() ?? []].filter(call => !call.ended).length,
      awaitingInput: this.dialogs.size,
      background: this.background.size, watchers: this.listeners.size,
      busy: { dispatching: this.dispatching, delivering: this.delivering, controlling: this.controlling, forking: this.forkLock !== undefined },
      runtimeBusy: holds.includes('runtimeBusy'), locked: holds.length > 0,
      journal: { head: this.seq, kept: this.journal.length, bytes: this.journalSize },
      lastEvent: this.lastEvent ? { ...this.lastEvent } : null,
      lastExit: this.lastExit ? { ...this.lastExit } : null,
    };
  }

  async stopFor(action: '删除' | '归档' | '注销' | '停下'): Promise<void> {
    if (this.forkLock) throw refused(409, `会话正在创建分支，请稍后再${action}。`);
    for (let left = 100; action === '停下' && left && (this.controlling || this.delivering); left--) await delay(100);
    if (this.controlling || this.delivering) throw refused(409, `会话正在处理另一条命令，请稍后再${action}。`);
    const slot = this.slot;
    if (!slot) return;
    await this.stop(slot, `${action === '注销' ? '工作空间' : '会话'}已${action}，本轮已停止。`, refused(504, `会话没能在 10 秒内停止${action === '停下' ? '' : `，未${action}`}。`));
  }

  private catalog(): Promise<Catalog | null> {
    this.catalogRead = this.keptRead(this.catalogRead, async () => {
      const catalog = await this.adapter.catalog?.(this.session.cwd) ?? null;
      if (!catalog || !this.session.kind) return catalog;
      const taken = harnessEfforts[this.session.harness];
      return { ...catalog, models: catalog.models.map(row => ({ ...row, efforts: row.efforts?.filter(level => taken.includes(level)) })) };
    });
    return this.catalogRead.result;
  }

  private keptRead<T>(kept: KeptRead<T> | undefined, read: () => Promise<T | null>): KeptRead<T> {
    const account = this.adapter.account?.().key;
    if (kept && kept.account === account && kept.expiresAt > Date.now()) return kept;
    const result = read().catch(() => null);
    const next = { result, account, expiresAt: Infinity };
    void result.then(value => { next.expiresAt = value ? Date.now() + 30_000 : 0; });
    return next;
  }

  forgetCatalog(): void {
    this.catalogRead = this.commandRead = undefined;
  }

  async commands(verify: () => void): Promise<SessionCommands> {
    this.authorizeCommand();
    if (this.session.kind) return { commands: [], unavailable: noHarnessCommands };
    let commands: SessionCommand[];
    if (this.adapter.commands) {
      this.commandRead = this.keptRead(this.commandRead, () => this.adapter.commands!(this.session.cwd));
      const [described, live] = await Promise.all([this.commandRead.result, this.slot?.runtime?.commands?.().catch(() => undefined)]);
      if (!described && !live) throw failure(502, '未能读取 Claude 的命令列表。', { accepted: false });
      const descriptions = new Map(described?.map(command => [command.name, command.description]));
      commands = live?.map(({ name, source }) => {
        const description = descriptions.get(name);
        return { name, ...(description ? { description } : {}), source };
      }) ?? described!;
    } else {
      const slot = this.slot ?? {};
      if (this.forkLock || this.controlling || slot.retiring) throw this.busy();
      let starting = slot.starting;
      if (!slot.runtime && !starting) {
        slot.listing = true;
        starting = this.start(slot, this.store.runtimeDir(this.session.id)).finally(() => { slot.listing = false; });
      }
      const runtime = slot.runtime ?? await starting!;
      try { commands = await runtime.commands?.() ?? []; }
      catch { throw failure(502, '运行时没有报告命令列表。', { accepted: false }); }
    }
    verify();
    return { commands };
  }

  get runningPicks(): HarnessPicks | undefined {
    return this.turn && this.slot?.runtime?.options?.();
  }

  private optionsSnapshot() {
    const { busy: _busy, ...runtime } = this.slot?.runtime?.options?.() ?? {};
    const switchRefused = switchRefusal(this.session);
    return { requested: this.session.requested ?? {}, runtime, locked: this.held, ...(switchRefused && { switchRefused }) };
  }

  async permissions(verify: () => void) {
    this.authorizeCommand();
    const capability = await this.permissionCapability();
    verify();
    return this.permissionsSnapshot(capability);
  }

  private async permissionCapability(requested = this.session.requested): Promise<AccessCapability | undefined> {
    try {
      return await this.adapter.accessCapability?.(this.session.cwd, requested, this.store.runtimeDir(this.session.id));
    } catch {
      return undefined;
    }
  }

  private permissionsSnapshot(capability: AccessCapability | undefined) {
    const harness = this.session.harness;
    const requested = this.session.access ?? allowAll;
    const runtime = this.slot?.runtime;
    const active = this.slot?.retiring ? undefined : runtime?.access?.();
    const refusal = permissionRefusal(requested, capability);
    const pending = active ? !sameAccess(requested, active) : !sameAccess(requested, allowAll);
    const state = refusal ? `已请求的权限不可用：${refusal}`
      : pending ? runtime && !this.slot?.retiring ? '运行时未确认已请求的权限。' : '下次启动会话时生效。' : '';
    // Claude echoes its mode and the tools a deny removed, never its ask/deny rules.
    const rules = harness === 'claude' && active && compileClaudeSession(active).permissions
      ? claudeRules : '';
    const locked = permissionsLocked(this.session);
    const reason = locked ?? state + rules;
    return {
      requested: permissionChoice(harness, requested), active: active ? permissionChoice(harness, active) : null,
      presets: locked ? [] : permissionPresets(harness, capability), ...(reason ? { reason } : {}),
    };
  }

  async configurePermissions(access: Access, verify: () => void) {
    verify();
    this.authorizeCommand();
    const locked = permissionsLocked(this.session);
    if (locked) throw failure(409, locked, { accepted: false, reason: 'permissions-locked' });
    const slot = this.slot;
    const runtime = slot?.runtime;
    const picks = this.session.requested;
    if (this.optionsSnapshot().locked || runtime?.permissionsBusy?.()) throw this.busy();
    const capability = await this.permissionCapability();
    verify();
    this.authorizeCommand();
    if (this.slot !== slot || this.session.requested !== picks || this.optionsSnapshot().locked || runtime?.permissionsBusy?.()) throw this.busy();
    const refusal = permissionRefusal(access, capability);
    if (refusal) throw failure(409, refusal, { ...this.permissionsSnapshot(capability), reason: refusal, accepted: false });
    const requested = this.session.access ?? allowAll;
    const active = this.slot?.retiring ? undefined : runtime?.access?.();
    if (sameAccess(requested, allowAll) && sameAccess(access, allowAll)) return this.permissionsSnapshot(capability);
    this.controlling = true;
    try {
      if (!sameAccess(requested, access)) this.store.update(this.session, { access });
      if (runtime && slot && !(active && sameAccess(active, access))) this.interrupt(slot, 'The permission profile will apply on the next launch.', false, 'closed');
    } finally {
      this.controlling = false;
      this.onIdle?.();
    }
    return this.permissionsSnapshot(capability);
  }

  async harnessOptions(includeCatalog: boolean, verify: () => void) {
    this.authorizeCommand();
    const catalog = includeCatalog ? await this.catalog() : undefined;
    verify();
    return { ...this.optionsSnapshot(), catalog };
  }

  async configureHarness(input: unknown, verify: () => void) {
    this.authorizeCommand();
    const listing = this.slot?.listing ? this.slot.starting : undefined;
    if (listing) {
      await listing.catch(() => undefined);
      verify();
    }
    if (this.optionsSnapshot().locked) throw this.busy();
    const change = selection(input, this.session.harness);
    this.controlling = true;
    try {
      const catalog = await this.catalog();
      verify();
      this.authorizeCommand();
      const slot = this.slot;
      const runtime = slot?.runtime;
      const observed = runtime?.options?.();
      if (this.turn || observed?.busy || this.status().awaitingInput) throw this.busy();
      const old = this.session.requested ?? {};
      const model = catalogModel(catalog, change.model ?? old.model ?? observed?.model ?? catalog?.defaultModel);
      const selected = change.model && catalog?.models.find(row => sameModel(row, change.model));
      const efforts = observed?.efforts && (!old.model || sameModel(old.model, observed.model)) ? observed.efforts : model?.efforts;
      if (change.model && !selected) throw failure(409, '主机的模型目录未报告此模型。', { accepted: false });
      if (change.effort && !efforts?.includes(change.effort)) {
        throw failure(409, '主机未报告当前模型支持此 Effort。', { accepted: false });
      }
      const requested: HarnessPicks = { ...old, ...change };
      if (selected && old.effort && !selected.efforts?.includes(old.effort)) delete requested.effort;
      const access = this.session.access;
      if (selected && access && this.adapter.accessCapability) {
        const capability = await this.permissionCapability(requested);
        verify();
        this.authorizeCommand();
        if (slot !== this.slot || this.turn || runtime?.options?.().busy || this.status().awaitingInput) throw this.busy();
        const refusal = permissionRefusal(access, capability);
        if (refusal) throw failure(409, refusal, { accepted: false });
      }
      if (runtime) {
        if (!runtime.configure) throw failure(409, '运行时不支持修改选项。', { accepted: false });
        try { await runtime.configure(change); }
        catch { throw failure(502, '运行时未确认选项变更，请查看当前值。', { accepted: false }); }
        // Save the result even if the browser disconnects while the runtime acknowledges it.
      }
      this.store.update(this.session, { requested });
    } finally {
      this.controlling = false;
      this.onIdle?.();
    }
    return this.optionsSnapshot();
  }

  get head(): number { return this.seq; }

  missed(epoch: string, since: number): { seq: number; event: Data }[] | undefined {
    if (epoch !== this.epoch || since > this.seq) return;
    const oldest = this.journal[0]?.seq ?? this.seq + 1;
    if (since < oldest - 1) return;
    return this.journal.slice(since - oldest + 1).map(({ seq, event }) => ({ seq, event }));
  }

  subscribe(listener: Listener, snapshot = true): () => void {
    this.listeners.add(listener);
    if (!snapshot) return () => this.listeners.delete(listener);
    const { contextUsage: usage, usageStats: stats } = this.session;
    if (usage || stats) listener({ type: 'context_usage', ...usage, ...(stats ? { stats } : {}) });
    const queue = this.turn?.queue;
    if (queue) listener(queue);
    for (const dialog of this.dialogs.values()) listener(dialog.event);
    for (const [toolCallId, call] of this.turn?.tools ?? []) {
      const { agent, args } = call.saved;
      const runningAgent = agent?.status === 'running';
      if (call.ended && !runningAgent) continue;
      const identity = { toolCallId, toolName: call.toolName, toolKey: call.toolKey };
      listener({ type: 'tool_execution_start', ...identity, ...(args ? { args } : {}), startedAt: call.startedAt });
      if (runningAgent) listener({ type: 'subagent_update', ...identity, agent });
    }
    for (const task of this.background.values()) listener({ type: 'background_task', ...task });
    const reply = this.turn?.reply;
    if (reply) listener(reply.start());
    for (const frame of this.turn?.writing?.current() ?? []) listener(frame);
    return () => this.listeners.delete(listener);
  }

  async resume(): Promise<void> {
    this.authorizeCommand();
    this.rejectDuringFork();
    const slot = this.slot ?? {};
    if (this.controlling || slot.retiring) throw this.busy();
    if (slot.runtime) return;
    await (slot.starting ?? this.start(slot, this.store.runtimeDir(this.session.id)));
  }

  /** Synchronous, before any I/O: an accepted reservation must be started by the caller. */
  reserve(input: {
    text: string; images?: readonly ImageAttachment[]; rewound?: { resumeAt: string; cut: string }; sendId?: string;
    source?: InputSource; dispatch?: string; edited?: boolean;
    preface?: () => Promise<string>;
  }): HostReservation {
    this.authorizeCommand();
    const slot = this.slot ?? {};
    const { rewound } = input;
    if (this.forkLock || this.turn || this.dispatching || this.delivering || this.controlling || slot.retiring ||
        (slot.starting && (rewound || !slot.listing))) {
      return { outcome: 'deferred', reason: 'session-busy', detail: '会话正在处理另一条命令，请稍后再试。' };
    }
    if (rewound) Object.assign(slot, rewound);
    this.sends = input.sendId ? [{ id: input.sendId, text: input.text, prompt: true }] : [];
    this.echoBuffered = [];
    const stateDir = this.store.runtimeDir(this.session.id);
    const wasInterrupted = this.session.inFlight;
    this.stopped = false;
    this.opener = input.sendId;
    const { kind, dispatch, startedBy } = this.session;
    const hostSays = input.source === 'workflow-system' || input.sendId?.startsWith('go-on:') || readHandover(input.text);
    const word = this.turnWordFor(input, Boolean(hostSays));
    const turnWord = word === undefined ? this.session.turnWord : word === 'none' ? undefined : word;
    this.store.update(this.session, { inFlight: true, turnWord,
      ...(!kind && !dispatch && !startedBy && !hostSays && { doing: input.text }) });
    const turn = this.beginTurn({
      started: false,
      source: input.source ?? 'user',
      sendId: input.sendId,
      dispatch: input.dispatch,
      text: input.text,
      edited: input.edited,
    });
    this.dispatching = true;
    return { outcome: 'accepted', token: turn.token,
      start: onCommitted => this.dispatch(slot, turn, input.text, input.images ?? [], stateDir, wasInterrupted, onCommitted, input.preface) };
  }

  private turnWordFor(input: { source?: InputSource; sendId?: string }, hostSays: boolean): TurnWord | 'none' | undefined {
    if ((input.source ?? 'user') === 'user') return 'own';
    if (hostSays || !input.sendId) return undefined;
    return this.wordOf?.(input.sendId);
  }

  prompt(text: string, images: readonly ImageAttachment[] = [], rewound?: { resumeAt: string; cut: string }, sendId?: string): Promise<void> {
    const reservation = this.reserve({ text, images, ...(rewound ? { rewound } : {}), ...(sendId ? { sendId } : {}) });
    if (reservation.outcome !== 'accepted') throw this.reservationFailure(reservation);
    return reservation.start().catch(() => undefined);
  }

  reservationFailure(reservation: Exclude<HostReservation, { outcome: 'accepted' }>): PfError {
    return failure(409, reservation.detail, { accepted: false, reason: reservation.reason });
  }

  async edit(text: string, images: readonly ImageAttachment[], rowId: string, rewind: () => Promise<{ resumeAt?: string }>,
    verify: () => void, sendId?: string): Promise<void> {
    const { resumeAt } = await this.stopIdle('从此处编辑', verify, rewind);
    this.controlling = false;
    const reservation = this.reserve({
      text,
      images,
      ...(resumeAt === undefined ? {} : { rewound: { resumeAt, cut: rowId } }),
      ...(sendId ? { sendId } : {}),
      edited: true,
    });
    if (reservation.outcome !== 'accepted') throw this.reservationFailure(reservation);
    void reservation.start().catch(() => undefined);
  }

  /** Returns still holding `controlling`, so that nothing comes between the stop and what the caller starts. */
  private async stopIdle<T>(action: '从此处编辑' | '重新加载', verify: () => void, then: () => Promise<T>): Promise<T> {
    this.authorizeCommand();
    this.rejectDuringFork();
    const refusal = this.stopRefusal(action);
    if (refusal) throw failure(409, refusal.text, { accepted: false, reason: refusal.reason });
    this.controlling = true;
    try {
      await this.slot?.starting?.catch(() => undefined);
      const slot = this.slot;
      if (slot?.retiring) await this.exitOf(slot);
      else if (slot?.runtime) await this.stop(slot);
      verify();
      this.authorizeCommand();
      return await then();
    } catch (error) {
      this.controlling = false;
      this.onIdle?.();
      throw error;
    }
  }

  async reload(verify: () => void): Promise<void> {
    await this.stopIdle('重新加载', verify, async () => {});
    this.controlling = false;
    await this.resume();
    this.forgetCatalog();
    void this.noteReload(this.slot!);
  }

  private async noteReload(slot: RuntimeSlot): Promise<void> {
    const runtime = slot.runtime!;
    const text = !runtime.mcp ? '已重新加载插件和 MCP。连没连上，看「设置 › Harness › MCP」。'
      : await runtime.mcp().then(reloadNote, () => '已重新加载插件和 MCP，没能读到 MCP 的状态。');
    if (this.slot !== slot || slot.retiring) return;
    if (this.turn) slot.note = text;
    else this.note(text);
  }

  /** Of a session not begun yet it waits for the process: Antigravity opens none over a history it does not know. */
  note(text: string): void {
    if (!this.slot?.runtime && this.store.unused(this.session)) {
      this.firstNote = text;
      return;
    }
    this.publish(this.recordMessage(this.stamp({ type: 'message_end', message: accountNotice(text) }, randomUUID())));
  }

  private async stop(slot: RuntimeSlot, message = 'The session is continuing from an earlier message.',
    stopFailure = failure(502, 'The runtime did not stop.', { accepted: false })): Promise<void> {
    const exited = this.exitOf(slot, stopFailure);
    this.stopped = true;
    this.interrupt(slot, message, false, 'closed');
    await exited;
  }

  private async exitOf(slot: RuntimeSlot, stopFailure = failure(502, 'The runtime did not stop.', { accepted: false })): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const told = slot.exited;
    slot.exited = () => {
      told?.();
      resolve();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(stopFailure), 10_000);
    });
    try { await Promise.race([promise, timeout]); }
    finally { clearTimeout(timer); }
  }

  async deliver(text: string, mode: 'steer' | 'followUp', images: readonly ImageAttachment[], sendId?: string): Promise<void> {
    this.authorizeCommand();
    this.rejectDuringFork();
    if (mode === 'followUp' && this.session.harness !== 'pi') {
      throw failure(400, 'Only Pi supports follow-up delivery.', { accepted: false });
    }
    const turn = this.turn;
    const slot = this.slot;
    const runtime = slot?.runtime;
    const notNow = !turn ? 'turn-ended' : !turn.started ? 'turn-starting'
      : turn.abortRequested || slot?.retiring ? 'turn-stopping'
      : this.delivering || this.controlling || this.status().awaitingInput ? 'turn-busy' : undefined;
    if (!turn || !slot || !runtime?.deliver || notNow) {
      const reason = notNow ?? 'steer-unsupported';
      throw failure(409, 'The session cannot accept a message during this turn.', { accepted: false, reason });
    }
    this.delivering = true;
    this.echoBuffered = [];
    const send = sendId === undefined ? undefined : { id: sendId, text };
    if (send) this.sends.push(send);
    try {
      await runtime.deliver(text, mode, images, turn.token);
      const buffered = this.echoBuffered;
      this.echoBuffered = [];
      this.delivering = false;
      for (const event of buffered) this.onEvent(slot, event);
    } catch (error) {
      const buffered = this.echoBuffered;
      this.echoBuffered = [];
      this.delivering = false;
      if (send) this.sends = this.sends.filter(item => item !== send);
      for (const event of buffered) {
        if (!(event.type === 'message_end' && record(event.message)?.role === 'user')) this.onEvent(slot, event);
      }
      if (error instanceof DeliveryRefused) throw failure(409, error.message, { accepted: false, reason: error.reason });
      throw failure(502, 'The runtime did not confirm message delivery.');
    } finally {
      this.delivering = false;
      if (!this.turn) this.sends = [];
      this.onIdle?.();
    }
  }

  async fork<T>(run: (verify: () => void) => Promise<T>): Promise<T> {
    this.authorizeCommand();
    this.rejectDuringFork();
    const lock = { changed: false };
    const verify = () => {
      this.authorizeCommand();
      if (lock.changed || this.turn || this.dispatching || this.delivering || this.controlling ||
          this.slot?.starting || this.slot?.retiring || this.status().awaitingInput) throw this.busy();
    };
    verify();
    this.forkLock = lock;
    try { return await run(verify); }
    finally {
      this.forkLock = undefined;
      this.onIdle?.();
    }
  }

  private busy(): PfError {
    return failure(409, '会话正在处理另一条命令，请稍后再试。', { accepted: false, reason: 'session-busy' });
  }

  stopRefusal(action: '从此处编辑' | '重新加载' | '交接' | '换 Harness'): { reason: SessionBusy; text: string } | undefined {
    const { slot } = this;
    const reason = this.status().awaitingInput ? 'awaiting-input'
      : this.turn || this.dispatching ? 'turn-running'
      : this.delivering || this.controlling ? 'session-busy'
      : !slot?.retiring && slot?.runtime?.permissionsBusy?.() ? 'background-work' : undefined;
    return reason && { reason, text: sessionBusyText(reason, action) };
  }

  private rejectDuringFork(): void {
    if (this.forkLock) throw this.busy();
  }

  authorizeCommand(): void {
    if (this.closed) throw failure(503, 'Workstation is shutting down.', { accepted: false });
    const root = typeof this.workspace === 'string' ? this.workspace : this.workspace();
    if (authorizedCwd(root, this.session.cwd) !== this.session.cwd) {
      throw failure(403, 'Session working directory is no longer authorized.', { accepted: false });
    }
  }

  private start(slot: RuntimeSlot, stateDir: string): Promise<Runtime> {
    this.slot = slot;
    this.starts++;
    this.runtimeAt = Date.now();
    slot.starting = this.initialize(slot, stateDir).finally(() => { slot.starting = undefined; this.onIdle?.(); });
    return slot.starting;
  }

  private async initialize(slot: RuntimeSlot, stateDir: string): Promise<Runtime> {
    let runtime: Runtime;
    try {
      runtime = await this.adapter.start({
        id: this.session.id, cwd: this.session.cwd, stateDir, requested: this.session.requested,
        ...(this.session.kind ? { kind: this.session.kind } : {}),
        ...(this.session.agent ? { agentPrompt: this.session.agent.prompt } : {}),
        ...(this.session.carried ? { carried: carriedText(this.session.carried) } : {}),
        access: this.session.access, ...(slot.resumeAt !== undefined ? { resumeAt: slot.resumeAt } : {}),
        ...(this.env ? { env: this.env } : {}),
        authorizePermissionApplication: () => this.authorizeCommand(),
        saveImage: image => this.store.saveImage(this.session.id, image),
        onEvent: event => this.onEvent(slot, event),
        onDeliverable: () => queueMicrotask(() => { if (this.slot === slot && !slot.retiring) this.onDeliverable?.(); }),
        onExit: error => {
          const killed = killedExit.test(error?.message ?? '');
          this.lastExit = { at: Date.now(), killed };
          if (killed) this.onKilled?.();
          const current = this.slot === slot, own = current && !slot.retiring;
          if (own) this.exiting = true;
          try {
            this.interrupt(slot, killed ? killedMessage : exitedEarly, true);
            if (own) for (const listener of this.exitWatchers) listener();
          } finally {
            if (own) this.exiting = false; if (current) this.onIdle?.();
          }
        },
      });
    } catch (error) {
      const refusal = error instanceof PfError ? failure(error.httpStatus, error.detail, { accepted: false }) : startFailure();
      if (this.slot === slot && this.turn && !this.turn.started) this.slot = undefined;
      else this.interrupt(slot, refusal.detail, true);
      throw refusal;
    }
    if (this.slot !== slot || slot.retiring) {
      await this.closeRuntime(runtime);
      throw startFailure();
    }
    slot.runtime = runtime;
    this.runtimeAt = Date.now();
    if (this.firstNote) this.note(this.firstNote);
    this.firstNote = undefined;
    return runtime;
  }

  private async dispatch(slot: RuntimeSlot, turn: Turn, text: string, images: readonly ImageAttachment[], stateDir: string,
    wasInterrupted: boolean, onCommitted?: () => void, preface?: () => Promise<string>): Promise<void> {
    turn.writePending = true;
    turn.buffered = [];
    try {
      if (slot.runtime && slot.runtime.account !== this.adapter.account?.().key) slot = await this.onAccountInUse(slot, slot.runtime, turn);
      const runtime = slot.runtime ?? await (slot.starting ?? this.start(slot, stateDir));
      const ahead = preface && await preface();
      if (this.slot !== slot || this.turn !== turn) throw failure(409, 'Session is not running.', { accepted: false, reason: 'session-stopped' });
      if (ahead) {
        text = `${ahead}\n\n${text}`;
        if (this.sends[0]) this.sends[0].text = text;
      }
      if (turn.abortRequested) {
        turn.writePending = false;
        turn.buffered = [];
        this.finish(wasInterrupted, 'stopped');
        this.publish({ type: 'prompt_done', aborted: true });
        return Promise.reject(failure(409, 'Prompt was cancelled before it was written.', { accepted: false, reason: 'cancelled-before-write' }));
      }
      turn.started = true;
      turn.since = Date.now();
      turn.clock = new WorkClock();
      this.nameBy(text);
      if (this.session.dispatch === 'step' && runtime.continuable === true) this.boundaryPort?.requestStarted?.(this.session.id);
      await runtime.prompt(text, images, turn.token);
      turn.writePending = false;
      onCommitted?.();
      this.flushBuffered(slot, turn);
    } catch (error) {
      turn.writePending = false;
      turn.buffered = [];
      this.sends = [];
      const detail = turn.started ? 'Runtime could not complete the prompt.'
        : (error instanceof PfError ? error : startFailure()).detail;
      const rejection = turn.started ? failure(502, detail)
        : !(error instanceof PfError) ? failure(502, detail)
          : error.httpStatus < 500 ? error : failure(error.httpStatus, detail);
      if (this.turn === turn) {
        if (turn.started) this.interrupt(slot, detail, false, 'failed');
        else {
          try { this.finish(wasInterrupted, 'failed', { error: detail }); } catch {}
          this.publish({ type: 'prompt_error', errorMessage: detail });
          this.publish({ type: 'prompt_done', aborted: true, interrupted: wasInterrupted });
        }
      }
      throw rejection;
    } finally {
      this.dispatching = false;
      this.onIdle?.();
    }
  }

  private async onAccountInUse(slot: RuntimeSlot, runtime: Runtime, turn: Turn): Promise<RuntimeSlot> {
    if (runtime.permissionsBusy?.()) {
      this.note('后台任务还在跑，这条先用原来的账号');
      return slot;
    }
    this.slot = undefined;
    this.endBackground();
    await this.closeRuntime(runtime);
    if (this.closed || this.turn !== turn) throw failure(409, 'Session is not running.', { accepted: false, reason: 'session-stopped' });
    this.note(`已改用「${this.adapter.account!().name}」`);
    return this.slot ?? {};
  }

  private flushBuffered(slot: RuntimeSlot, turn: Turn): void {
    const pending = turn.buffered ?? [];
    turn.buffered = [];
    for (const event of pending) this.onEvent(slot, event);
  }

  async abort(): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.abortRequested) return;
    if (this.controlling) throw failure(409, 'Another session command is in progress.');
    turn.abortRequested = this.stopped = true;
    if (!turn.started) return;
    const slot = this.slot;
    this.controlling = true;
    try {
      const runtime = slot?.runtime ?? await slot?.starting;
      if (this.slot === slot && this.turn === turn) await runtime?.abort();
      if (slot && this.slot === slot && this.turn === turn && turn.boundary) this.settleAborted(slot, turn);
    } catch {
      turn.abortRequested = false;
      throw failure(502, 'Runtime did not confirm abort.');
    } finally {
      this.controlling = false;
      this.onIdle?.();
    }
  }

  async answer(id: string, input: Data): Promise<void> {
    const dialog = this.dialogs.get(id);
    const slot = this.slot;
    const runtime = slot?.runtime;
    if (!dialog || !slot || slot.retiring || !runtime?.answer) throw failure(409, 'Input request is closed or unavailable.');
    if (this.controlling) throw failure(409, 'Another session command is in progress.');
    const answer = this.validateAnswer(dialog, input);
    try { this.authorizeCommand(); }
    catch (error) {
      this.interrupt(slot, 'Session working directory is no longer authorized.');
      throw error;
    }
    this.controlling = true;
    this.closeDialog(id);
    try { await runtime.answer(dialog.nativeId, answer); }
    catch { throw failure(502, 'Runtime did not confirm the input response.'); }
    finally {
      this.controlling = false;
      this.onIdle?.();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.endTurn('closed');
    clearTimeout(this.holding);
    this.holding = undefined;
    this.progress.clear();
    const slot = this.slot;
    this.slot = undefined;
    this.sends = [];
    this.echoBuffered = [];
    this.dialogs.clear();
    for (const task of this.background.values()) this.onBackground?.({ ...task, status: 'stopped' });
    this.background.clear();
    this.agentCalls.clear();
    this.listeners.clear();
    if (slot?.runtime) await this.closeRuntime(slot.runtime);
    else await slot?.starting?.catch(() => undefined);
  }

  private onEvent(slot: RuntimeSlot, event: Data): void {
    if (this.slot !== slot || slot.retiring || typeof event.type !== 'string') return;
    if (event.type === 'context_usage') {
      const marker = (event as Record<symbol, unknown>)[turnMark];
      const token = typeof marker === 'string' ? marker : undefined;
      const parsed = contextUsage(event);
      if (parsed?.stats) this.turns?.usage(token ?? this.turn?.token, parsed.stats);
      if (token !== undefined && this.turn && this.turn.token !== token) return;
    }
    if (this.turn?.writePending) {
      (this.turn.buffered ??= []).push(event);
      return;
    }
    if (this.delivering) {
      this.echoBuffered.push(event);
      return;
    }
    if (this.forkLock && ['agent_start', 'message_end', 'extension_ui_request', 'tool_execution_start',
      'tool_execution_update', 'tool_execution_end', 'subagent_update'].includes(event.type)) this.forkLock.changed = true;
    try {
      if (slot.cut !== undefined) {
        if (event.type === 'message_end' && record(event.message)?.role === 'user' && !slot.echo) {
          slot.echo = this.stamp(event, randomUUID());
          this.publish(slot.echo);
          return;
        }
        if (!ownEvents.has(event.type)) {
          if (!this.store.truncateHistory(this.session.id, slot.cut)) this.store.update(this.session, { firstMessage: undefined });
          const echo = slot.echo;
          slot.cut = slot.echo = undefined;
          if (echo) this.recordMessage(echo);
        }
      }
      if (this.turn) {
        this.turn.reply = LiveReply.follow(this.turn.reply, event);
        (this.turn.writing ??= new Writing()).follow(event);
      }
      switch (event.type) {
        case 'connected': return;
        case 'agent_start':
          if (!this.turn?.started) {
            this.stopped = false;
            this.opener = 'own';
            const queued = this.turn;
            if (queued) {
              this.endTurn(queued.abortRequested ? 'stopped' : 'failed', {
                error: queued.abortRequested ? undefined : 'A native turn is already running. The prompt was not sent.',
              });
            }
            if (!this.session.inFlight) this.store.update(this.session, { inFlight: true });
            const marker = (event as Record<symbol, unknown>)[turnMark];
            this.beginTurn({
              token: typeof marker === 'string' ? marker : undefined,
              started: true,
              source: 'user',
              native: true,
            });
            if (queued && !queued.abortRequested) {
              this.publish({ type: 'prompt_error', errorMessage: 'A native turn is already running. The prompt was not sent.' });
            }
          }
          break;
        case 'extension_ui_request':
          this.openDialog(event);
          return;
        case 'extension_ui_closed': {
          for (const [id, dialog] of this.dialogs) if (dialog.nativeId === event.id) this.closeDialog(id);
          return;
        }
        case 'queue_update': {
          if (!this.turn) return;
          const texts = (value: unknown): string[] => Array.isArray(value) && value.every(item => typeof item === 'string') ? value : [];
          const preview = (items: string[]) => items.slice(0, queuePreviewItems).map(text =>
            text.length > queuePreviewText ? `${text.slice(0, queuePreviewText).replace(/[\uD800-\uDBFF]$/u, '')}…` : text);
          const steering = texts(event.steering);
          const followUp = texts(event.followUp);
          const queue = {
            type: 'queue_update', steeringCount: steering.length, followUpCount: followUp.length,
            steering: preview(steering), followUp: preview(followUp),
          };
          this.turn.queue = queue;
          this.publish(queue);
          return;
        }
        case 'prompt_error':
          if (this.turn) {
            this.turn.hasError = true;
            if (typeof event.errorMessage === 'string') this.turn.error = event.errorMessage;
            if (typeof event.resetsAt === 'number') this.turn.resetsAt = event.resetsAt;
          }
          break;
        case 'context_usage': {
          const marker = (event as Record<symbol, unknown>)[turnMark];
          if (typeof marker === 'string' && this.turn && this.turn.token !== marker) return;
          const { stats, ...counts } = contextUsage(event) ?? {};
          const usage = Object.keys(counts).length ? counts : undefined;
          if (!usage && !stats) return;
          if (JSON.stringify([usage, stats]) !== JSON.stringify([this.session.contextUsage, this.session.usageStats])) {
            this.store.update(this.session, { contextUsage: usage, usageStats: stats });
          }
          this.publish({ type: 'context_usage', ...usage, ...(stats ? { stats } : {}) });
          return;
        }
        case 'tool_execution_start':
        case 'tool_execution_update':
        case 'tool_execution_end':
          this.toolEvent(event);
          return;
        case 'subagent_update':
          this.subagentEvent(event);
          return;
        case 'background_task':
          this.backgroundEvent(event);
          return;
        case 'message_end': {
          const message = record(event.message);
          if (this.turn && message?.role === 'assistant' && modelLabel(message.model)) {
            this.turn.model = modelLabel(message.provider) ? `${message.provider}/${message.model}` : message.model;
          }
          if (this.turn?.openingRecorded && message?.role === 'user') {
            this.turn.openingRecorded = false;
            return;
          }
          event = this.recordMessage(this.stamp(event, randomUUID()));
          break;
        }
        case 'agent_settled':
        case 'prompt_done':
          if (!this.settlementFor(slot, event)) return;
          break;
      }
      this.publish(event);
    } catch {
      this.interrupt(slot, 'Session could not record runtime output.');
    }
  }

  private settlementFor(slot: RuntimeSlot, event: Data): boolean {
    const marker = (event as Record<symbol, unknown>)[turnMark];
    const token = typeof marker === 'string' ? marker : undefined;
    const turn = this.turn;
    if (token !== undefined) {
      if (turn) {
        if (turn.token !== token) return false;
        return this.settleEvent(slot, turn, event);
      }
      if (token === this.settledBoundaryToken) return false;
      return token === this.lastTurnToken;
    }
    if (turn) return this.settleEvent(slot, turn, event);
    return true;
  }

  private settleEvent(slot: RuntimeSlot, turn: Turn, event: Data): boolean {
    const aborted = event.aborted === true || event.interrupted === true;
    const ready = (event as Record<symbol, unknown>)[usageReadyMark];
    const usageReady = ready instanceof Promise ? ready as Promise<void> : undefined;
    if (turn.abortRequested && !aborted) { this.settleAborted(slot, turn, usageReady); return false; }
    const settled = turn.abortRequested || aborted;
    if (turn.boundary && !settled) return false;
    const continuable = this.session.dispatch === 'step' && slot.runtime?.continuable === true && this.boundaryPort !== undefined &&
      !settled && !turn.hasError && !turn.abortRequested && !this.closed && !slot.retiring;
    if (continuable) {
      turn.boundary = true;
      void this.continueBoundary(slot, turn, event);
      return false;
    }
    turn.boundary = false;
    const how: TurnEndHow = settled ? 'stopped' : turn.hasError ? 'failed' : 'done';
    if (turn.started) this.finish(false, how, { usageReady });
    return true;
  }

  private turnCurrent(slot: RuntimeSlot, turn: Turn): boolean {
    return this.slot === slot && this.turn === turn && !this.closed && !slot.retiring;
  }

  private async continueBoundary(slot: RuntimeSlot, turn: Turn, event: Data): Promise<void> {
    const finish = () => {
      turn.boundary = false;
      if (!this.turnCurrent(slot, turn)) return;
      const ready = (event as Record<symbol, unknown>)[usageReadyMark];
      const usageReady = ready instanceof Promise ? ready as Promise<void> : undefined;
      if (turn.started) this.finish(false, turn.hasError ? 'failed' : 'done', { usageReady });
      this.publish(event);
    };
    let next: NextDispatchInput | undefined;
    try {
      next = await this.boundaryPort!.beforeSettle(this.session.id,
        { token: turn.token, ...(turn.dispatch ? { dispatch: turn.dispatch } : {}) });
    } catch { next = undefined; }
    if (!this.turnCurrent(slot, turn)) return;
    if (turn.abortRequested) { this.settleAborted(slot, turn); return; }
    if (!next || turn.hasError || this.boundaryPort!.stopped?.(this.session.id)) { finish(); return; }
    const runtime = slot.runtime;
    if (!runtime) { finish(); return; }
    this.boundaryPort!.requestStarted?.(this.session.id);
    if (!this.turnCurrent(slot, turn)) return;
    if (turn.abortRequested) { this.settleAborted(slot, turn); return; }
    if (turn.hasError || this.boundaryPort!.stopped?.(this.session.id)) { finish(); return; }
    if (next.sendId) this.sends.push({ id: next.sendId, text: next.text });
    turn.hasError = false;
    turn.writePending = true;
    turn.buffered = [];
    turn.boundary = false;
    try {
      await runtime.prompt(next.text, next.images ?? [], turn.token);
      turn.writePending = false;
      if (this.turnCurrent(slot, turn)) this.flushBuffered(slot, turn);
    } catch {
      turn.writePending = false;
      turn.buffered = [];
      if (!this.turnCurrent(slot, turn)) return;
      this.sends = [];
      this.interrupt(slot, 'Runtime could not complete the prompt.');
    }
  }

  private settleAborted(slot: RuntimeSlot, turn: Turn, usageReady?: Promise<void>): boolean {
    if (!this.turnCurrent(slot, turn) || this.turn !== turn) return false;
    turn.boundary = false;
    const token = turn.token;
    if (turn.started) this.finish(false, 'stopped', { usageReady });
    this.settledBoundaryToken = token;
    this.publish({ type: 'prompt_done', aborted: true });
    return true;
  }

  private stamp(event: Data, entryId: string): Data {
    const message = record(event.message);
    if (!message) return event;
    const sendId = message.role === 'user' ? this.claimSend(message) : undefined;
    return { ...event, message: { ...message, entryId, ...(sendId ? { requestId: sendId } : {}) } };
  }

  private claimSend(message: Record<string, unknown>): string | undefined {
    const text = (typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content
      .flatMap(block => record(block)?.type === 'text' && typeof record(block)?.text === 'string' ? [record(block)!.text as string] : []) : []).join('\n');
    let at = this.sends.findIndex(send => send.text !== undefined && send.text === text);
    if (at < 0) at = this.sends.findIndex(send => send.prompt === true);
    return at < 0 ? undefined : this.sends.splice(at, 1)[0].id;
  }

  private recordMessage(event: Data): Data {
    const message = record(event.message);
    const { entryId, requestId, ...input } = message ?? {};
    const clock = message?.role === 'assistant' ? this.turn?.clock : undefined;
    const recorded = this.store.append(this.session.id, input, entryId as string, requestId as string | undefined, this.opener, clock?.worked);
    if (recorded) clock?.lap();
    if (!recorded && message) event = { ...event, message: { ...input, ...(requestId ? { requestId } : {}) } };
    if (recorded && message?.role === 'user') {
      const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }];
      const text = blocks.map(block => record(block)).find(block => block?.type === 'text' && typeof block.text === 'string')?.text;
      this.nameBy(typeof text === 'string' ? text : '');
    }
    return event;
  }

  recordOpening(text: string, images: readonly ImageAttachment[] = [], requestId?: string): void {
    if (this.store.turns(this.session.id).length) return;
    const content = [...(text ? [{ type: 'text', text }] : []), ...images.map(image => this.store.saveImage(this.session.id, image))];
    this.publish(this.recordMessage(this.stamp({ type: 'message_end', message: { role: 'user', content, timestamp: Date.now(), ...(requestId && { requestId }) } }, randomUUID())));
    if (this.turn) this.turn.openingRecorded = true;
  }

  private nameBy(text: string): void {
    const { firstMessage = pictureName } = this.session, name = namedBy(text);
    if (firstMessage === pictureName && name !== this.session.firstMessage) this.store.update(this.session, { firstMessage: name });
  }

  private toolEvent(event: Data): void {
    const turn = this.turn;
    const { toolCallId, toolName } = event;
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
    if (!turn?.started || !valid(toolCallId) || !valid(toolName)) return;

    const existing = turn.tools.get(toolCallId);
    if (existing && (existing.ended || existing.toolName !== toolName || event.type === 'tool_execution_start')) return;
    const toolKey = existing?.toolKey ?? randomUUID();
    const startedAt = existing?.startedAt ?? Date.now();
    const { args, agent } = existing?.saved ?? { args: toolArgs(event.args), agent: undefined };
    const tool: ToolProjection = { type: 'tool', toolKey, toolName, ...(args ? { args } : {}), ...(agent ? { agent } : {}) };
    const ended = event.type === 'tool_execution_end';
    const published: Data = { ...event, toolKey, args, ...(event.type === 'tool_execution_start' ? { startedAt } : {}) };
    delete published.diff;
    delete published.worktree;
    delete published.images;
    let saved = existing?.saved ?? tool;
    if (ended) {
      const isError = event.result != null && typeof event.isError === 'boolean' ? event.isError : undefined;
      const diff = isError === false ? toolDiff(event.diff) : undefined;
      const worktree = subagentWorktree(event.worktree);
      const images = toolImages(event.images);
      saved = { ...tool, ended: true, isError, output: toolResultText(event.result), ...(diff ? { diff } : {}), ...(worktree ? { worktree } : {}),
        ...(images.length ? { images } : {}) };
      this.store.appendTool(this.session.id, saved);
      Object.assign(published, { isError, diff }, worktree ? { worktree } : {}, images.length ? { images } : {});
    } else if (!existing) {
      this.store.appendTool(this.session.id, tool);
    }
    turn.tools.set(toolCallId, { toolKey, toolName, ended, saved, agentSaved: ended && agent !== undefined && agent.status !== 'running', startedAt });
    this.publish(published);
  }

  private subagentEvent(event: Data): void {
    const id = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
    const reported = subagentProjection(event.agent);
    if (!id || !reported) return;
    const named = (this.turn?.started ? this.turn.tools.get(id) : undefined) ?? this.agentCalls.get(id);
    const call = named?.toolName === event.toolName ? named : reported.agentId ? this.agentCallOf(id, reported.agentId) : undefined;
    if (!call) return;
    const agent = { ...reported, startedAt: reported.startedAt ?? call.startedAt };
    const known = call.saved.agent?.agentId !== undefined;
    call.saved = { ...call.saved, agent };
    if (agent.status === 'running') call.agentSaved = false;
    if (call.ended && (event.record === true || (!call.agentSaved && (agent.status !== 'running' || (!known && agent.agentId !== undefined))))) {
      this.store.appendTool(this.session.id, call.saved);
      call.agentSaved = agent.status !== 'running';
    }
    this.publish({ type: 'subagent_update', toolCallId: event.toolCallId, toolName: call.toolName, toolKey: call.toolKey, agent });
  }

  private agentCallOf(id: string, agentId: string): ToolCall | undefined {
    let call = [...this.agentCalls.values()].findLast(known => known.saved.agent?.agentId === agentId);
    if (!call) {
      const saved = this.store.agentTool(this.session.id, agentId);
      if (!saved) return;
      call = { toolKey: saved.toolKey, toolName: saved.toolName, ended: true, saved, agentSaved: saved.agent?.status !== 'running',
        startedAt: saved.agent?.startedAt ?? Date.now() };
    }
    this.agentCalls.set(id, call);
    if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    return call;
  }

  private backgroundEvent(event: Data): void {
    const call = typeof event.toolCallId === 'string' ? this.agentCalls.get(event.toolCallId) ?? this.turn?.tools.get(event.toolCallId) : undefined;
    const task = backgroundTask({ ...event, toolKey: event.toolKey ?? call?.toolKey });
    if (!task) return;
    if (task.status === 'running') {
      this.background.set(task.taskId, { ...task, startedAt: task.startedAt ?? Date.now() });
      this.publishBackground(this.background.get(task.taskId)!);
      return;
    }
    const running = this.background.get(task.taskId);
    if (!running) return;
    this.background.delete(task.taskId);
    const toolKey = task.toolKey ?? running.toolKey;
    this.publishBackground({ ...task, ...(toolKey && { toolKey }), startedAt: task.startedAt ?? running.startedAt });
  }

  private publishBackground(task: BackgroundTask): void {
    this.publish({ type: 'background_task', ...task });
    this.onBackground?.(task);
  }

  private endBackground(): void {
    const ended = this.backgroundTasks();
    this.background.clear();
    this.agentCalls.clear();
    for (const task of ended) this.publishBackground({ ...task, status: 'stopped' });
  }

  async backgroundOutput(taskId: string): Promise<{ text: string; startByte: number; endByte: number; totalBytes: number }> {
    const runtime = this.slot?.retiring ? undefined : this.slot?.runtime;
    if (!runtime?.taskOutput) throw refused(409, '会话没有在运行，读不到任务输出。');
    let reply;
    try { reply = await runtime.taskOutput(taskId); }
    catch (error) { throw failure(502, `读取任务输出失败：${error instanceof Error ? error.message : String(error)}`); }
    const shown = Buffer.byteLength(reply.output);
    const total = Math.max(reply.totalBytes, shown);
    return { text: reply.output, startByte: total - shown, endByte: total, totalBytes: total };
  }

  async stopBackground(taskId: string): Promise<void> {
    const task = this.background.get(taskId);
    const runtime = this.slot?.retiring ? undefined : this.slot?.runtime;
    if ((task?.kind !== 'bash' && task?.kind !== 'monitor') || !runtime?.stopTask) throw refused(409, '任务已经结束，无需停止。');
    try { await runtime.stopTask(taskId); }
    catch (error) { throw failure(502, `停止任务未确认：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Claude takes a SendMessage to a sub-agent only from the background. */
  async detachAgent(agentId: string): Promise<void> {
    const runtime = this.slot?.retiring ? undefined : this.slot?.runtime;
    const found = [...this.turn?.tools ?? []].find(([, call]) => call.saved.agent?.agentId === agentId && call.saved.agent.status === 'running');
    if (!found || !runtime?.backgroundAgent) throw refused(409, '这个子 agent 不在前台运行。');
    if (found[1].saved.agent!.background) return;
    let moved;
    try { moved = await runtime.backgroundAgent(found[0]); }
    catch (error) { throw failure(502, `转到后台未确认：${error instanceof Error ? error.message : String(error)}`); }
    if (!moved) throw refused(409, 'Claude 没有把它转到后台，没有转话。');
  }

  private beginTurn(input: {
    token?: string;
    started: boolean;
    source: InputSource;
    sendId?: string;
    dispatch?: string;
    text?: string;
    native?: boolean;
    edited?: boolean;
  }): Turn {
    const since = Date.now();
    const turn: Turn = {
      token: input.token ?? randomUUID(),
      started: input.started,
      abortRequested: false,
      tools: new Map(),
      since,
      clock: new WorkClock(),
      source: input.source,
      ...(input.sendId ? { sendId: input.sendId } : {}),
      ...(input.dispatch ? { dispatch: input.dispatch } : {}),
    };
    this.turn = turn;
    this.turns?.start(turn.token, since, input.native
      ? { native: true }
      : { source: input.source, sendId: input.sendId, text: input.text, edited: input.edited });
    return turn;
  }

  private currentModel(turn: Turn): string | undefined {
    if (turn.model) return turn.model;
    const observed = this.slot?.runtime?.options?.().model;
    if (observed) return observed.provider ? `${observed.provider}/${observed.id}` : observed.id;
    if (this.session.usageStats?.model) return this.session.usageStats.model;
    const requested = this.session.requested?.model;
    if (requested) return requested.provider ? `${requested.provider}/${requested.id}` : requested.id;
    return undefined;
  }

  private endTurn(how: TurnEndHow, detail?: { error?: string; resetsAt?: number; usageReady?: Promise<void> }): Turn | undefined {
    const turn = this.turn;
    if (!turn) return undefined;
    this.lastTurnToken = turn.token;
    this.turn = undefined;
    const error = detail?.error ?? turn.error;
    const resetsAt = detail?.resetsAt ?? turn.resetsAt;
    const model = this.currentModel(turn);
    this.turns?.end(turn.token, {
      at: Date.now(),
      how,
      ...(how === 'failed' ? { error, resetsAt } : {}),
      ...(model ? { model } : {}),
      ...(detail?.usageReady ? { usageReady: detail.usageReady } : {}),
    });
    return turn;
  }

  private finish(inFlight = false, how: TurnEndHow = 'done', detail?: { error?: string; resetsAt?: number; usageReady?: Promise<void> }): void {
    const turn = this.endTurn(how, detail);
    for (const [id, call] of turn?.tools ?? []) {
      const agent = call.saved.agent;
      if (!agent?.agentId && !(agent?.background && agent.status === 'running')) continue;
      this.agentCalls.set(id, call);
      if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    }
    if (!this.delivering) this.sends = [];
    for (const [id, dialog] of this.dialogs) if (!dialog.event.agent) this.closeDialog(id);
    const { slot } = this;
    if (slot?.note) this.note(slot.note);
    if (slot) slot.note = undefined;
    this.store.update(this.session, { inFlight });
  }

  private interrupt(slot: RuntimeSlot, message: string, exited = false, how: TurnEndHow = 'failed'): void {
    if (this.slot !== slot) return;
    if (this.forkLock) this.forkLock.changed = true;
    const retiring = !exited && !slot.retiring && slot.runtime;
    const running = this.endTurn(how, how === 'failed' ? { error: message } : undefined) !== undefined;
    if (exited) {
      this.slot = undefined;
      slot.exited?.();
    } else {
      slot.retiring = true;
      this.runtimeAt = Date.now();
    }
    this.sends = [];
    for (const id of this.dialogs.keys()) this.closeDialog(id);
    this.endBackground();
    if (retiring) this.closeRuntime(retiring);
    if (running) {
      this.publish({ type: 'prompt_error', errorMessage: message });
      this.publish({ type: 'prompt_done', aborted: true, interrupted: true });
    }
  }

  private async closeRuntime(runtime: Runtime): Promise<void> {
    try { await runtime.close(); } catch {}
  }

  private publish(event: Data): void {
    const key = coalescedTypes.has(event.type as string) && typeof event.toolKey === 'string' ? `${event.type}:${event.toolKey}` : undefined;
    if (key && this.holding) {
      this.progress.delete(key);
      this.progress.set(key, event);
      return;
    }
    this.release();
    if (key) this.hold();
    this.send(event);
  }

  private hold(): void {
    this.holding = setTimeout(() => {
      this.holding = undefined;
      if (!this.progress.size) return;
      this.hold();
      this.release();
    }, coalesceMs);
    this.holding.unref?.();
  }

  private release(): void {
    if (!this.progress.size) return;
    const waiting = [...this.progress.values()];
    this.progress.clear();
    for (const event of waiting) this.send(event);
  }

  private send(event: Data): void {
    this.lastEvent = { type: typeof event.type === 'string' && plainEventType.test(event.type) ? event.type : 'other', at: Date.now() };
    const seq = ++this.seq;
    const size = JSON.stringify(event).length;
    this.journal.push({ seq, event, size });
    this.journalSize += size;
    while (this.journal.length > journalEvents || (this.journalSize > journalBytes && this.journal.length > 1)) {
      this.journalSize -= this.journal.shift()!.size;
    }
    this.onRow?.(event);
    for (const listener of this.listeners) listener(event, seq);
  }

  private openDialog(event: Data): void {
    const { id, method, title, expiresAt } = event;
    if (typeof id !== 'string' || !id || id.length > 512 || typeof title !== 'string') return;
    if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now())) return;
    if (method === 'confirm' ? typeof event.message !== 'string'
      : method === 'select' ? !Array.isArray(event.options) || !event.options.every(option => typeof option === 'string')
      : method !== 'input' && method !== 'editor' && method !== 'questions') return;
    for (const dialog of this.dialogs.values()) if (dialog.nativeId === id) return;
    // Public IDs belong to this request and must not address a later runtime generation.
    const publicId = randomUUID();
    const publicEvent = { ...event, id: publicId };
    const holds = !event.agent || [...this.turn?.tools.values() ?? []].some(call => !call.ended && call.saved.agent);
    this.dialogs.set(publicId, { nativeId: id, event: publicEvent, holds });
    if (holds) this.turn?.clock.pause();
    this.publish(publicEvent);
  }

  private closeDialog(id: string): void {
    this.dialogs.delete(id);
    if (![...this.dialogs.values()].some(({ holds }) => holds)) this.turn?.clock.resume();
    this.publish({ type: 'extension_ui_closed', id });
  }

  private validateAnswer(dialog: Dialog, input: Data): Data {
    if (input.cancelled === true) return { cancelled: true };
    const { method, options, questions, always } = dialog.event;
    if (method === 'confirm' && typeof input.confirmed === 'boolean') {
      return { confirmed: input.confirmed, ...(input.always === true && always !== undefined && { always: true }) };
    }
    if (typeof input.value === 'string' && input.value.length <= 100_000 &&
        (method === 'input' || method === 'editor' || (method === 'select' && Array.isArray(options) && options.includes(input.value)))) {
      return { value: input.value };
    }
    if (method === 'questions' && Array.isArray(input.answers) && input.answers.length === (questions as unknown[]).length &&
        input.answers.every(answer => typeof answer === 'string' && answer.trim() && answer.length <= 100_000)) {
      return { answers: input.answers };
    }
    throw failure(400, 'Input response does not match the pending request.');
  }
}
