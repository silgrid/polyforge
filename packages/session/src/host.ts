import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { contextUsage, isEventSendId, namedBy, pictureName, readHandover, sessionBusyText } from '@polyforge/contract';
import type { BackgroundTask, DebugSessionRow, HarnessPicks, SessionBusy, SessionCommands, SessionHold, TurnWord } from '@polyforge/contract';
import { allowAll, compileClaudeSession, sameAccess } from './access/index.ts';
import type { Access } from './access/index.ts';
import { accountNotice, DeliveryRefused, reloadNote, turnMark, usageReadyMark } from './adapters/types.ts';
import type { AccessCapability, Adapter, ImageAttachment, InputSource, NextDispatchInput, Runtime } from './adapters/types.ts';
import { authorizedCwd } from '@polyforge/settings/host';
import { object as record } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';
import { refused } from './errors.ts';
import type { Data } from './errors.ts';
import { HostDialogs } from './host-dialogs.ts';
import { HostOptions } from './host-options.ts';
import { HostTools, type ToolCall } from './host-tools.ts';
import { LiveReply, Writing } from './live-reply.ts';
import { permissionChoice, permissionPresets, permissionRefusal } from './permissions.ts';
import { permissionsLocked } from './refusals.ts';
import { carriedText } from './carry.ts';
import type { Session, SessionStore } from './store.ts';
import { TurnRecorder, type TurnEndHow, type TurnRecordOptions } from './turn-record.ts';
import { WorkClock } from './work-clock.ts';

type RuntimeSlot = {
  starting?: Promise<Runtime>; runtime?: Runtime; retiring?: boolean;
  listing?: boolean;
  resumeAt?: string; cut?: string; echo?: Data; exited?: () => void; note?: string;
};
const ownEvents = new Set(['connected', 'agent_start', 'queue_update', 'prompt_error', 'background_task']);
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
export type SessionHostOptions = {
  onKilled?: () => void;
  onBackground?: (task: BackgroundTask) => void;
  env?: Readonly<Record<string, string>>;
  onRow?: (event: Data) => void;
  onIdle?: () => void;
  boundaryPort?: DispatchBoundary;
  onDeliverable?: () => void;
  wordOf?: (letter: string) => TurnWord | 'none' | undefined;
  turnRecord?: TurnRecordOptions;
};
type Listener = (event: Data, seq?: number) => void;
export const journalEvents = 2000;
export const journalBytes = 2 * 1024 * 1024;
const coalescedTypes = new Set(['tool_execution_update', 'subagent_update']);
export const coalesceMs = 150;

const claudeRules = '规则已下发，由 Claude 执行。';
const queuePreviewItems = 20;
const queuePreviewText = 200;
// 137 comes from a wrapper whose child was killed; both are what the kernel's OOM killer leaves.
const killedExit = /\bexited \((?:SIGKILL|137)\)/;
const plainEventType = /^[a-z_]{1,40}$/;
const killedMessage = '会话运行时被系统强制结束（SIGKILL），本轮未完成。可能因为内存不足。';
export const notStarted = 'Could not start the session runtime.', exitedEarly = 'Runtime exited before the prompt completed.';
const startFailure = () => failure(502, notStarted, { accepted: false });
const markOf = (event: Data) => {
  const mark = (event as Record<symbol, unknown>)[turnMark];
  return typeof mark === 'string' ? mark : undefined;
};
const usageReadyOf = (event: Data) => {
  const ready = (event as Record<symbol, unknown>)[usageReadyMark];
  return ready instanceof Promise ? ready as Promise<void> : undefined;
};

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
  private readonly dialogs: HostDialogs;
  private readonly tools: HostTools;
  private readonly options: HostOptions;
  private runtimeAt?: number;
  private starts = 0;
  private lastEvent?: { type: string; at: number };
  private lastExit?: { at: number; killed: boolean };

  constructor(
    store: SessionStore,
    session: Session,
    adapter: Adapter,
    workspace: string | (() => string),
    options: SessionHostOptions = {},
  ) {
    this.onRow = options.onRow;
    this.onIdle = options.onIdle;
    this.boundaryPort = options.boundaryPort;
    this.onDeliverable = options.onDeliverable;
    this.wordOf = options.wordOf;
    this.store = store;
    this.session = session;
    this.adapter = adapter;
    this.workspace = workspace;
    this.onKilled = options.onKilled;
    this.env = options.env;
    this.turns = options.turnRecord ? new TurnRecorder(options.turnRecord, session) : undefined;
    const activeRuntime = () => (this.slot?.retiring ? undefined : this.slot?.runtime);
    this.dialogs = new HostDialogs({
      activeRuntime,
      isControlling: () => this.controlling,
      setControlling: value => { this.controlling = value; },
      authorizeCommand: () => this.authorizeCommand(),
      interrupt: message => { if (this.slot) this.interrupt(this.slot, message); },
      onIdle: () => this.onIdle?.(),
      publish: event => this.publish(event),
      turn: () => this.turn,
    });
    this.tools = new HostTools({
      store,
      session,
      activeRuntime,
      turn: () => this.turn,
      publish: event => this.publish(event),
      onBackground: options.onBackground,
    });
    this.options = new HostOptions({
      store,
      session,
      adapter,
      slot: () => this.slot,
      start: (slot, stateDir) => this.start(slot, stateDir),
      isHeld: () => this.held,
      isBusyToList: () => Boolean(this.forkLock || this.controlling),
      hasTurn: () => this.turn !== undefined,
      awaitingInput: () => this.status().awaitingInput,
      setControlling: value => { this.controlling = value; },
      authorizeCommand: () => this.authorizeCommand(),
      busy: () => this.busy(),
      permissionCapability: requested => this.permissionCapability(requested),
      onIdle: () => this.onIdle?.(),
    });
  }

  private readonly store: SessionStore;
  private readonly session: Session;
  private readonly adapter: Adapter;
  private readonly workspace: string | (() => string);
  private readonly onKilled?: () => void;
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
      ...(usageStats ? { usageStats } : {}), ...(this.tools.working ? { background: this.tools.working } : {}) };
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

  runningBackground(taskId: string): BackgroundTask | undefined { return this.tools.runningBackground(taskId); }

  backgroundTasks(): BackgroundTask[] { return this.tools.backgroundTasks(); }

  get leavesAccount(): boolean {
    const runtime = this.slot?.runtime;
    return Boolean(runtime && runtime.account !== this.adapter.account?.().key && !runtime.permissionsBusy?.());
  }

  get backgroundRunning(): boolean { return this.tools.working > 0; }

  get cutShort(): boolean { return !this.stopped && !this.dialogs.size && (this.turn !== undefined || this.tools.working > 0); }

  /** When its turn began, else its oldest background work. */
  get workingSince(): number | undefined { return this.turn?.since ?? this.tools.workingSince; }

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
      background: this.tools.backgroundCount, watchers: this.listeners.size,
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

  forgetCatalog(): void {
    this.options.forgetCatalog();
  }

  commands(verify: () => void): Promise<SessionCommands> {
    return this.options.commands(verify);
  }

  get runningPicks(): HarnessPicks | undefined {
    return this.turn && this.slot?.runtime?.options?.();
  }

  private optionsSnapshot() {
    return this.options.snapshot();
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

  harnessOptions(includeCatalog: boolean, verify: () => void) {
    return this.options.harnessOptions(includeCatalog, verify);
  }

  configureHarness(input: unknown, verify: () => void) {
    return this.options.configureHarness(input, verify);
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
    this.dialogs.replay(listener);
    this.tools.replay(listener);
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
          try { this.finish(wasInterrupted, 'failed', { error: detail }); }
          catch { this.endTurn('failed', { error: detail }); }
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
    this.tools.endBackground();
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

  answer(id: string, input: Data): Promise<void> {
    return this.dialogs.answer(id, input);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.turn) this.recordEnd(this.turn, 'closed');
    clearTimeout(this.holding);
    this.holding = undefined;
    this.progress.clear();
    const slot = this.slot;
    this.slot = undefined;
    this.sends = [];
    this.echoBuffered = [];
    this.dialogs.clear();
    this.tools.clear();
    this.listeners.clear();
    if (slot?.runtime) await this.closeRuntime(slot.runtime);
    else await slot?.starting?.catch(() => undefined);
  }

  private onEvent(slot: RuntimeSlot, event: Data): void {
    if (this.slot !== slot || slot.retiring || typeof event.type !== 'string') return;
    if (event.type === 'context_usage') {
      const token = markOf(event);
      const parsed = contextUsage(event);
      if (parsed?.stats) this.turns?.usage(token ?? this.turn?.token, parsed.stats);
      if (token !== undefined && this.turn && this.turn.token !== token) return;
      if (this.turn?.writePending) {
        (this.turn.buffered ??= []).push(event);
        return;
      }
      if (this.delivering) {
        this.echoBuffered.push(event);
        return;
      }
      const { stats, ...counts } = parsed ?? {};
      const usage = Object.keys(counts).length ? counts : undefined;
      if (!usage && !stats) return;
      if (JSON.stringify([usage, stats]) !== JSON.stringify([this.session.contextUsage, this.session.usageStats])) {
        this.store.update(this.session, { contextUsage: usage, usageStats: stats });
      }
      this.publish({ type: 'context_usage', ...usage, ...(stats ? { stats } : {}) });
      return;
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
            this.beginTurn({
              token: markOf(event),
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
          this.dialogs.open(event);
          return;
        case 'extension_ui_closed':
          this.dialogs.closeNative(event.id);
          return;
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
        case 'tool_execution_start':
        case 'tool_execution_update':
        case 'tool_execution_end':
          this.tools.toolEvent(event);
          return;
        case 'subagent_update':
          this.tools.subagentEvent(event);
          return;
        case 'background_task':
          this.tools.backgroundEvent(event);
          return;
        case 'message_end':
          if (this.turn?.openingRecorded && record(event.message)?.role === 'user') {
            this.turn.openingRecorded = false;
            return;
          }
          event = this.recordMessage(this.stamp(event, randomUUID()));
          break;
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
    const token = markOf(event);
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

  private turnEndHow(turn: Turn, event: Data, settled = false): TurnEndHow {
    return settled ? 'stopped' : turn.hasError || event.truncated === true ? 'failed' : 'done';
  }

  private settleEvent(slot: RuntimeSlot, turn: Turn, event: Data): boolean {
    const aborted = event.aborted === true || event.interrupted === true;
    const usageReady = usageReadyOf(event);
    if (turn.abortRequested && !aborted) {
      this.settleAborted(slot, turn, usageReady);
      return false;
    }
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
    if (turn.started) this.finish(false, this.turnEndHow(turn, event, settled), { usageReady });
    return true;
  }

  private turnCurrent(slot: RuntimeSlot, turn: Turn): boolean {
    return this.slot === slot && this.turn === turn && !this.closed && !slot.retiring;
  }

  private async continueBoundary(slot: RuntimeSlot, turn: Turn, event: Data): Promise<void> {
    const finish = () => {
      turn.boundary = false;
      if (!this.turnCurrent(slot, turn)) return;
      if (turn.started) this.finish(false, this.turnEndHow(turn, event), { usageReady: usageReadyOf(event) });
      this.publish(event);
    };
    let next: NextDispatchInput | undefined;
    try {
      next = await this.boundaryPort!.beforeSettle(this.session.id,
        { token: turn.token, ...(turn.dispatch ? { dispatch: turn.dispatch } : {}) });
    } catch { next = undefined; }
    if (!this.turnCurrent(slot, turn)) return;
    if (turn.abortRequested) {
      this.settleAborted(slot, turn);
      return;
    }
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

  backgroundOutput(taskId: string): Promise<{ text: string; startByte: number; endByte: number; totalBytes: number }> {
    return this.tools.backgroundOutput(taskId);
  }

  stopBackground(taskId: string): Promise<void> {
    return this.tools.stopBackground(taskId);
  }

  detachAgent(agentId: string): Promise<void> {
    return this.tools.detachAgent(agentId);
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

  private recordEnd(turn: Turn, how: TurnEndHow, detail?: { error?: string; resetsAt?: number; usageReady?: Promise<void> }): void {
    const error = turn.error ?? detail?.error;
    const resetsAt = turn.resetsAt ?? detail?.resetsAt;
    const observed = this.slot?.runtime?.options?.().model;
    const model = observed ? (observed.provider ? `${observed.provider}/${observed.id}` : observed.id) : undefined;
    this.turns?.end(turn.token, {
      at: Date.now(),
      how,
      ...(how === 'failed' ? { error, resetsAt } : {}),
      ...(model ? { model } : {}),
      ...(detail?.usageReady ? { usageReady: detail.usageReady } : {}),
    });
  }

  private endTurn(how: TurnEndHow, detail?: { error?: string; resetsAt?: number; usageReady?: Promise<void> }): Turn | undefined {
    const turn = this.turn;
    if (!turn) return undefined;
    this.lastTurnToken = turn.token;
    this.turn = undefined;
    this.recordEnd(turn, how, detail);
    return turn;
  }

  private finish(inFlight = false, how: TurnEndHow = 'done', detail?: { error?: string; resetsAt?: number; usageReady?: Promise<void> }): void {
    this.store.update(this.session, { inFlight, ...(!inFlight && isEventSendId(this.turn?.sendId) && { turnWord: 'event' }) });
    const turn = this.endTurn(how, detail);
    this.tools.rememberAgents(turn?.tools);
    if (!this.delivering) this.sends = [];
    this.dialogs.closeTurn();
    const { slot } = this;
    if (slot?.note) this.note(slot.note);
    if (slot) slot.note = undefined;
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
    this.dialogs.closeAll();
    this.tools.endBackground();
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
}
