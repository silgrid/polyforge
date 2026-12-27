import { randomUUID } from 'node:crypto';
import { catalogModel, contextUsage, readPicks, sameModel, subagentWorktree } from '@polyforge/contract';
import type { BackgroundTask, Catalog, DebugSessionRow, Harness, HarnessPicks, SessionCommand, SessionCommands, SessionHold } from '@polyforge/contract';
import { allowAll, compileClaudeSession, sameAccess } from './access/index.ts';
import type { Access } from './access/index.ts';
import { accountNotice, DeliveryRefused, turnMark, usageReadyMark } from './adapters/types.ts';
import type { AccessCapability, Adapter, ImageAttachment, InputSource, NextDispatchInput, Runtime } from './adapters/types.ts';
import { authorizedCwd } from '@polyforge/settings/service';
import { toolImages } from './history-images.ts';
import { object as record } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';
import { refused } from './errors.ts';
import type { Data } from './errors.ts';
import { LiveReply, Writing } from './live-reply.ts';
import { permissionChoice, permissionPresets, permissionRefusal } from './permissions.ts';
import { toolResultText } from './store.ts';
import type { Session, SessionStore, ToolProjection } from './store.ts';
import { backgroundTask, subagentProjection, toolArgs, toolDiff } from './tool-projection.ts';

// `resumeAt` and `cut` belong to a Claude 「从此处编辑」: the runtime starts with a truncating resume, and the history
// projection is cut before row `cut` once Claude's own output shows it took the new turn; until then the prompt it echoed
// is held (`echo`). `exited` is told when the runtime has exited.
type RuntimeSlot = {
  starting?: Promise<Runtime>; runtime?: Runtime; retiring?: boolean;
  /** The start in progress is the 「/」 palette's (commands): a prompt sent meanwhile waits for it instead of being refused. */
  listing?: boolean;
  resumeAt?: string; cut?: string; echo?: Data; exited?: () => void;
};
// Events a runtime emits by itself around a prompt, before the native harness has answered anything.
const ownEvents = new Set(['connected', 'agent_start', 'queue_update', 'prompt_error', 'background_task']);
// `saved` is the call's last stored row. A sub-agent that outlives its call appends one final row. `startedAt` is when
// the call's first frame arrived (epoch ms).
type ToolCall = { toolKey: string; toolName: string; ended: boolean; saved: ToolProjection; agentSaved?: boolean; startedAt: number };
// `reply`: the assistant reply streaming now, which a watch that joins gets whole (subscribe). `since`: when it was
// asked for, then when it started (the 调试 panel's, debug()).
export type DispatchBoundary = {
  /** Returns at most the next input for a continuable Step's normal response boundary; undefined settles. */
  beforeSettle(id: string, turn: { token: string; dispatch?: string }): Promise<NextDispatchInput | undefined>;
  /** Whether the Step's local watch has already ended (timeout/overtime), so no continuation may be sent. */
  stopped?(id: string): boolean;
  /** Restores the tracker's model wait for the continued request without resetting step start or budget. */
  requestStarted?(id: string): void;
};
type Turn = {
  token: string;
  started: boolean;
  boundary?: boolean;
  hasError?: boolean;
  /** The initial or continued prompt write is in flight: runtime events wait in `buffered` until it succeeds. */
  writePending?: boolean;
  buffered?: Data[];
  abortRequested: boolean;
  tools: Map<string, ToolCall>;
  queue?: Data;
  reply?: LiveReply;
  writing?: Writing;
  since: number;
  source: InputSource;
  sendId?: string;
  dispatch?: string;
};
/** A local opening reservation: the token names this run, never a persistent address. */
export type HostReservation =
  | { outcome: 'accepted'; token: string; start(onCommitted?: () => void): Promise<void> }
  | { outcome: 'deferred'; reason: string; detail: string }
  | { outcome: 'refused'; reason: string; detail: string };
type KeptRead<T> = { result: Promise<T | null>; account: string | undefined; expiresAt: number };
type Dialog = { nativeId: string; event: Data; expiresAt?: number };
/** `seq`: the event's place in the session's journal; a watch's replay of the session's state comes without one. */
type Listener = (event: Data, seq?: number) => void;
/**
 * The newest session events a page whose connection dropped can catch up from (event-stream.ts, a watch's `since`):
 * at most this many, and at most this many characters of their JSON; the oldest go first. A page that missed more reads
 * the history again.
 */
export const journalEvents = 2000;
export const journalBytes = 2 * 1024 * 1024;
/**
 * Progress a later frame of the same call replaces whole (pi-web lib/agent-event-stream.ts): a call's partial result and
 * a sub-agent's snapshot. The first one in a quiet stretch goes out at once; those that follow within coalesceMs wait,
 * the latest per call, until the stretch ends or any other event goes out, which they precede.
 */
const coalescedTypes = new Set(['tool_execution_update', 'subagent_update']);
export const coalesceMs = 150;

const claudeRules = '规则已下发，由 Claude 执行。';
const queuePreviewItems = 20;
const queuePreviewText = 200;
const agentCallMemory = 256;
// The adapters word an unexpected exit `<harness> exited (<signal or code>)`: SIGKILL, or 137 from a wrapper whose child
// was killed, is what the kernel's OOM killer leaves (host-memory.ts tells the pages when it was).
const killedExit = /\bexited \((?:SIGKILL|137)\)/;
/** An event type the 调试 panel shows as it is; any other reads `other`. */
const plainEventType = /^[a-z_]{1,40}$/;
const killedMessage = '会话运行时被系统强制结束（SIGKILL），本轮未完成。可能因为内存不足。';
const noHarnessCommands = '工作流编辑会话和管家会话不提供扩展命令与技能。';
const startFailure = () => failure(502, 'Could not start the session runtime.', { accepted: false });

/** A session's model or Effort change: exactly one of the two, valid for the harness (readPicks). */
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
  /**
   * The page's request IDs (its Idempotency-Key) of the prompt and the messages delivered into this turn that no user
   * message has taken yet: the page matches its own copy of a message to the runtime's by it.
   */
  private sends: { id: string; text?: string; prompt?: true }[] = [];
  /** Events arriving while a delivery is in flight are held until it confirms or fails. */
  private echoBuffered: Data[] = [];
  /** The token of the just-finished turn: its trailing duplicate settlement may publish without settling again. */
  private lastTurnToken?: string;
  private settledBoundaryToken?: string;
  private catalogRead?: KeptRead<Catalog>;
  private commandRead?: KeptRead<SessionCommand[]>;
  private forkLock?: { changed: boolean };
  private closed = false;
  private exiting = false;
  private readonly listeners = new Set<Listener>();
  /** Names this host's journal: a seq of another epoch (a restarted service, a host made again) means nothing here. */
  readonly epoch = randomUUID();
  private seq = 0;
  // The progress frames waiting for their stretch to end, by type and call (publish), and the stretch's timer.
  private readonly progress = new Map<string, Data>();
  private holding?: ReturnType<typeof setTimeout>;
  private readonly journal: { seq: number; event: Data; size: number }[] = [];
  private journalSize = 0;
  private readonly dialogs = new Map<string, Dialog>();
  // The runtime's background work still running, by task id. It lives at most as long as the runtime that runs it.
  private readonly background = new Map<string, BackgroundTask>();
  // The calls of this runtime's sub-agents that can report after their turn, by tool call id: a background one still
  // running (Claude's run after its launch receipt ended the turn) and one the runtime named (`agent.agentId`), which
  // the main agent can wake after it ended (Claude's SendMessage); each end is saved with the call's card. The latest
  // agentCallMemory.
  private readonly agentCalls = new Map<string, ToolCall>();
  // The 调试 panel's (debug()), each only assigned on a path that already runs: when the runtime last became starting,
  // ready or retiring; how many starts; the last event and the last exit.
  private runtimeAt?: number;
  private starts = 0;
  private lastEvent?: { type: string; at: number };
  private lastExit?: { at: number; killed: boolean };

  /**
   * `onKilled`: the runtime was killed (SIGKILL), so the host's memory events are read at once rather than at the next poll.
   * `onBackground`: each background work report this host publishes, also to pages that do not watch the session.
   * `env`: variables each runtime of this session starts with (RuntimeInput.env).
   */
  constructor(store: SessionStore, session: Session, adapter: Adapter, workspace: string | (() => string), onKilled?: () => void,
    onBackground?: (task: BackgroundTask) => void, env?: Readonly<Record<string, string>>, onRow?: (event: Data) => void,
    onIdle?: () => void, boundaryPort?: DispatchBoundary, onDeliverable?: () => void) {
    this.onRow = onRow;
    this.onIdle = onIdle;
    this.boundaryPort = boundaryPort;
    this.onDeliverable = onDeliverable;
    this.store = store;
    this.session = session;
    this.adapter = adapter;
    this.workspace = workspace;
    this.onKilled = onKilled;
    this.onBackground = onBackground;
    this.env = env;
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
  private readonly env?: Readonly<Record<string, string>>;
  private readonly exitWatchers = new Set<() => void>();

  /**
   * Calls `listener` each time a runtime of this session exits on its own (a crash, a kill), idle or not; a close the
   * host asked for is no such exit. The butler supervisor restarts its sessions by it.
   */
  watchExit(listener: () => void): () => void {
    this.exitWatchers.add(listener);
    return () => this.exitWatchers.delete(listener);
  }

  status() {
    const running = this.turn !== undefined;
    const awaitingInput = [...this.dialogs.values()].some(dialog => this.dialogActive(dialog));
    // The lease carries the last usage, since an idle client does not open the event stream; and how much background work
    // runs, so a page opening the idle session watches it for that work (its watch replays it, subscribe).
    const { contextUsage, usageStats } = this.session;
    return { running, awaitingInput, interrupted: !running && this.session.inFlight, ...(contextUsage ? { contextUsage } : {}),
      ...(usageStats ? { usageStats } : {}), ...(this.working ? { background: this.working } : {}) };
  }

  /** A turn, an input request, a starting or retiring runtime, a fork or an options change holds the session. */
  get held(): boolean { return this.holds().length > 0; }

  /** Whether a synchronous opening reservation could succeed right now (no workspace authorization check). */
  openingAvailable(): boolean {
    const slot = this.slot;
    return !this.exiting && !this.forkLock && !this.turn && !this.dispatching && !this.delivering && !this.controlling &&
      !slot?.retiring && !(slot?.starting && !slot.listing);
  }

  /**
   * What holds the session now, read synchronously from this host's fields and the runtime's options() (an in-memory
   * report, no I/O). Neither its directory nor the login is checked: a session whose directory went away runs nothing,
   * and only what runs may hold off maintenance.
   */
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

  /** Background work `taskId` while the live runtime still runs it; undefined once it ended or the runtime is gone. */
  runningBackground(taskId: string): BackgroundTask | undefined { return this.background.get(taskId); }

  /** The background work running now, as its last report published it. */
  backgroundTasks(): BackgroundTask[] { return [...this.background.values()]; }

  /** Whether the next prompt leaves the runtime's account for the one in use now (onAccountInUse). */
  get leavesAccount(): boolean {
    const runtime = this.slot?.runtime;
    return Boolean(runtime && runtime.account !== this.adapter.account?.().key && !runtime.permissionsBusy?.());
  }

  /** Whether the live runtime still runs background work (it ends with the runtime). */
  get backgroundRunning(): boolean { return this.working > 0; }

  /** How much background work runs now: a timer waiting for its time (`kind: 'cron'`) runs nothing. */
  private get working(): number { return [...this.background.values()].filter(task => task.kind !== 'cron').length; }

  /**
   * The 调试 panel's row (debug-snapshot.ts): states, counts and times from this host's own fields and the runtime's
   * options() (in memory), changing nothing — not expireDialogs (it publishes); the queue's
   * two counts, never its previews. `watchers` counts the listeners: event-stream.ts's watches are the only subscribers,
   * so another subscriber needs a count of its own here.
   */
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
      awaitingInput: [...this.dialogs.values()].filter(dialog => this.dialogActive(dialog)).length,
      background: this.background.size, watchers: this.listeners.size,
      busy: { dispatching: this.dispatching, delivering: this.delivering, controlling: this.controlling, forking: this.forkLock !== undefined },
      runtimeBusy: holds.includes('runtimeBusy'), locked: holds.length > 0,
      journal: { head: this.seq, kept: this.journal.length, bytes: this.journalSize },
      lastEvent: this.lastEvent ? { ...this.lastEvent } : null,
      lastExit: this.lastExit ? { ...this.lastExit } : null,
    };
  }

  /**
   * Stops the session before it is deleted (as pi-web's delete does) or archived: its runtime — the turn, an input
   * request, background work, timers — is closed and awaited (at most 10 s). A fork or another command in progress
   * refuses it; nothing is stopped then. Refusals carry the write contract's `outcome: 'refused'`.
   */
  async stopFor(action: '删除' | '归档'): Promise<void> {
    if (this.forkLock) throw refused(409, `会话正在创建分支，请稍后再${action}。`);
    if (this.controlling || this.delivering) throw refused(409, `会话正在处理另一条命令，请稍后再${action}。`);
    const slot = this.slot;
    if (!slot) return;
    await this.stop(slot, `会话已${action}，本轮已停止。`, refused(504, `会话没能在 10 秒内停止，未${action}。`));
  }

  private catalog(): Promise<Catalog | null> {
    this.catalogRead = this.keptRead(this.catalogRead, async () => await this.adapter.catalog?.(this.session.cwd) ?? null);
    return this.catalogRead.result;
  }

  /** A read is kept 30 s while the account stays the same, a failure is not. */
  private keptRead<T>(kept: KeptRead<T> | undefined, read: () => Promise<T | null>): KeptRead<T> {
    const account = this.adapter.account?.().key;
    if (kept && kept.account === account && kept.expiresAt > Date.now()) return kept;
    const result = read().catch(() => null);
    const next = { result, account, expiresAt: Infinity };
    void result.then(value => { next.expiresAt = value ? Date.now() + 30_000 : 0; });
    return next;
  }

  /** Settings that shape the catalog (connections, models, defaults, Harness installs, logins) changed: read it again. */
  forgetCatalog(): void {
    this.catalogRead = this.commandRead = undefined;
  }

  /**
   * What the composer's 「/」 palette lists besides the page's own commands (POST /api/agent/<id> {type: 'get_commands'}).
   * An adapter that reads them without a session (Claude) describes them (keptRead),
   * and a live runtime's own list then says which of them the session has; neither read is 502. Otherwise the session's
   * runtime is asked (Pi's get_commands), started as 恢复 starts it, and a message or model change sent during that
   * start waits for it (prompt, configureHarness). Butler sessions run none of the Harness's
   * commands: nothing is started or read, and `unavailable` says why.
   */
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

  private optionsSnapshot() {
    const { busy: _busy, ...runtime } = this.slot?.runtime?.options?.() ?? {};
    return { requested: this.session.requested ?? {}, runtime, locked: this.held };
  }

  async permissions(verify: () => void) {
    this.authorizeCommand();
    const capability = await this.permissionCapability();
    verify();
    return this.permissionsSnapshot(capability);
  }

  /** What the adapter can start for this session with `requested`; undefined when it reports nothing (only 全部放行). */
  private async permissionCapability(requested = this.session.requested): Promise<AccessCapability | undefined> {
    try {
      return await this.adapter.accessCapability?.(this.session.cwd, requested, this.store.runtimeDir(this.session.id));
    } catch {
      return undefined;
    }
  }

  /**
   * GET/POST /api/sessions/<id>/permissions: the requested point and the one the runtime confirmed, worded for this
   * harness, the presets and whether each can start here, and what to say about the pair.
   */
  private permissionsSnapshot(capability: AccessCapability | undefined) {
    const harness = this.session.harness;
    const requested = this.session.access ?? allowAll;
    const runtime = this.slot?.runtime;
    const active = this.slot?.retiring ? undefined : runtime?.access?.();
    const refusal = permissionRefusal(requested, capability);
    const pending = active ? !sameAccess(requested, active) : !sameAccess(requested, allowAll);
    const state = refusal ? `已请求的权限不可用：${refusal}`
      : pending ? runtime && !this.slot?.retiring ? '运行时未确认已请求的权限。' : '下次启动会话时生效。' : '';
    // Claude echoes its mode and the tools a deny removed, never its ask/deny rules themselves.
    const rules = harness === 'claude' && active && compileClaudeSession(active).permissions
      ? claudeRules : '';
    const reason = state + rules;
    return {
      requested: permissionChoice(harness, requested), active: active ? permissionChoice(harness, active) : null,
      presets: permissionPresets(harness, capability), ...(reason ? { reason } : {}),
    };
  }

  async configurePermissions(access: Access, verify: () => void) {
    verify();
    this.authorizeCommand();
    if (this.session.kind === 'workflow') {
      throw failure(409, '工作流会话的权限已锁定，不能更改。', { accepted: false, reason: 'workflow-permissions-locked' });
    }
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
      // A runtime takes its point at launch: one running with another stops, and the next prompt starts it anew.
      if (runtime && slot && !(active && sameAccess(active, access))) this.interrupt(slot, 'The permission profile will apply on the next launch.');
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
    // The 「/」 palette's start (commands) is no change of the user's: /model chosen from it waits for that start.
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
        // Admission was authorized before writing to the runtime. Save the result
        // even if the browser disconnects while the runtime acknowledges it.
      }
      this.store.update(this.session, { requested });
    } finally {
      this.controlling = false;
      this.onIdle?.();
    }
    return this.optionsSnapshot();
  }

  /** The seq of the newest event published; 0 before the first. */
  get head(): number { return this.seq; }

  /** The events after `since` of journal `epoch`, when every one of them is still kept; undefined when not. */
  missed(epoch: string, since: number): { seq: number; event: Data }[] | undefined {
    if (epoch !== this.epoch || since > this.seq) return;
    const oldest = this.journal[0]?.seq ?? this.seq + 1;
    if (since < oldest - 1) return;
    return this.journal.slice(since - oldest + 1).map(({ seq, event }) => ({ seq, event }));
  }

  /**
   * `snapshot`: the listener first gets the session's state (usage, queue, open input requests, this turn's unfinished
   * calls and still-running sub-agents, background work, and last the reply streaming now, as its `message_start` with
   * the text so far and its thinking and calls still being written); a watch that caught up from the journal has it.
   */
  subscribe(listener: Listener, snapshot = true): () => void {
    this.listeners.add(listener);
    if (!snapshot) return () => this.listeners.delete(listener);
    const { contextUsage: usage, usageStats: stats } = this.session;
    if (usage || stats) listener({ type: 'context_usage', ...usage, ...(stats ? { stats } : {}) });
    const queue = this.turn?.queue;
    if (queue) listener(queue);
    for (const dialog of this.dialogs.values()) if (this.dialogActive(dialog)) listener(dialog.event);
    // A watch that joins later still lists this turn's unfinished calls, each with its original start time, and the
    // latest snapshot of a sub-agent still running (of an unfinished or an ended call); then the background work.
    for (const [toolCallId, call] of this.turn?.tools ?? []) {
      const { agent, args } = call.saved;
      const runningAgent = agent?.status === 'running';
      if (call.ended && !runningAgent) continue;
      const identity = { toolCallId, toolName: call.toolName, toolKey: call.toolKey };
      listener({ type: 'tool_execution_start', ...identity, ...(args ? { args } : {}), startedAt: call.startedAt });
      if (runningAgent) listener({ type: 'subagent_update', ...identity, agent });
    }
    for (const task of this.background.values()) listener({ type: 'background_task', ...task });
    // The reply's next deltas go on from its text so far; one that ended is in the history, not here.
    const reply = this.turn?.reply;
    if (reply) listener(reply.start());
    // Then what it writes that shows no text, a reply streaming or not: the page names it in the at-work line (client
    // TurnActivity.tsx).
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

  /**
   * Reserves this session's local opening slot synchronously, before any external I/O. A reservation that is
   * accepted must be started by the caller; a deferred/refused one changed nothing.
   */
  reserve(input: {
    text: string; images?: readonly ImageAttachment[]; rewound?: { resumeAt: string; cut: string }; sendId?: string;
    source?: InputSource; dispatch?: string;
    /** Built once the input holds the session, ahead of its text. */
    preface?: () => Promise<string>;
  }): HostReservation {
    this.authorizeCommand();
    const slot = this.slot ?? {};
    const { rewound } = input;
    // A runtime the 「/」 palette's command list is starting is the one this prompt waits for (dispatch).
    if (this.forkLock || this.turn || this.dispatching || this.delivering || this.controlling || slot.retiring ||
        (slot.starting && (rewound || !slot.listing))) {
      return { outcome: 'deferred', reason: 'session-busy', detail: '会话正在处理另一条命令，请稍后再试。' };
    }
    if (rewound) Object.assign(slot, rewound);
    this.sends = input.sendId ? [{ id: input.sendId, text: input.text, prompt: true }] : [];
    this.echoBuffered = [];
    const stateDir = this.store.runtimeDir(this.session.id);
    const wasInterrupted = this.session.inFlight;
    this.store.update(this.session, { inFlight: true });
    const turn: Turn = { token: randomUUID(), started: false, abortRequested: false, tools: new Map(), since: Date.now(),
      source: input.source ?? 'user', ...(input.sendId ? { sendId: input.sendId } : {}), ...(input.dispatch ? { dispatch: input.dispatch } : {}) };
    this.turn = turn;
    this.dispatching = true;
    return { outcome: 'accepted', token: turn.token,
      start: onCommitted => this.dispatch(slot, turn, input.text, input.images ?? [], stateDir, wasInterrupted, onCommitted, input.preface) };
  }

  prompt(text: string, images: readonly ImageAttachment[] = [], rewound?: { resumeAt: string; cut: string }, sendId?: string): Promise<void> {
    const reservation = this.reserve({ text, images, ...(rewound ? { rewound } : {}), ...(sendId ? { sendId } : {}) });
    if (reservation.outcome !== 'accepted') throw this.reservationFailure(reservation);
    return reservation.start().catch(() => undefined);
  }

  /** The refusal of a reservation that could not open, in the page's command shape. */
  reservationFailure(reservation: Exclude<HostReservation, { outcome: 'accepted' }>): PfError {
    return failure(409, reservation.detail, { accepted: false, reason: reservation.reason });
  }

  /**
   * 「从此处编辑」: the prompt continues the session from before the user message of history row `rowId`. The runtime is
   * stopped first, so the native transcript holds still while `rewind` moves its branch; a Claude rewind returns the
   * entry its truncating resume keeps up to. Refused, changing nothing and saying why, while the session is held or
   * background work runs (editRefusal).
   */
  async edit(text: string, images: readonly ImageAttachment[], rowId: string, rewind: () => Promise<{ resumeAt?: string }>,
    verify: () => void, sendId?: string): Promise<void> {
    this.authorizeCommand();
    this.rejectDuringFork();
    const refusal = this.editRefusal();
    if (refusal) throw failure(409, refusal.text, { accepted: false, reason: refusal.reason });
    this.controlling = true;
    let resumeAt: string | undefined;
    try {
      // A runtime still starting (the 「/」 palette's, 恢复) or still going (a stop, a permission change) is waited for,
      // not refused: stopping it, the rewind and the new prompt are one step of the idle session.
      await this.slot?.starting?.catch(() => undefined);
      const slot = this.slot;
      if (slot?.retiring) await this.exitOf(slot);
      else if (slot?.runtime) await this.stop(slot);
      verify();
      this.authorizeCommand();
      ({ resumeAt } = await rewind());
    } catch (error) {
      this.controlling = false;
      this.onIdle?.();
      throw error;
    }
    // The edited prompt goes first: whoever waits for the session is told once that one ended.
    this.controlling = false;
    void this.prompt(text, images, resumeAt === undefined ? undefined : { resumeAt, cut: rowId }, sendId).catch(() => undefined);
  }

  /**
   * Closes the runtime and waits until it has exited (it flushes its native transcript first), at most 10 s. A turn,
   * its input requests and its background work end with it, told `message`.
   */
  private async stop(slot: RuntimeSlot, message = 'The session is continuing from an earlier message.',
    stopFailure = failure(502, 'The runtime did not stop.', { accepted: false })): Promise<void> {
    const exited = this.exitOf(slot, stopFailure);
    this.interrupt(slot, message);
    await exited;
  }

  /** Resolves once the runtime of `slot`, the session's and not exited yet, has exited; rejects `failure` after 10 s. */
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
    // Each `reason` holds only until the turn ends: the page sends the message then as the next prompt (pi-web.ts).
    const notNow = !turn ? 'turn-ended' : !turn.started ? 'turn-starting'
      : turn.abortRequested || slot?.retiring ? 'turn-stopping'
      : this.delivering || this.controlling || this.status().awaitingInput ? 'turn-busy' : undefined;
    if (!turn || !slot || !runtime?.deliver || notNow) {
      const reason = notNow ?? 'steer-unsupported';
      throw failure(409, 'The session cannot accept a message during this turn.', { accepted: false, reason });
    }
    this.delivering = true;
    this.echoBuffered = [];
    // Registered before it goes: a runtime may echo it before it confirms the delivery.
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
      // Refused before anything was written: nothing to check, the page keeps the draft and says why.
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

  /**
   * Why 「从此处编辑」 cannot run now, if it cannot. A runtime starting or going is no reason (edit waits for it); background
   * work is: the stop would end it.
   */
  private editRefusal(): { reason: string; text: string } | undefined {
    const slot = this.slot;
    if (this.turn || this.dispatching) return { reason: 'turn-running', text: '这一轮还在运行：等它结束或先停止，再从此处编辑。' };
    if (this.status().awaitingInput) return { reason: 'awaiting-input', text: '会话在等你答复：答复后再从此处编辑。' };
    if (this.delivering || this.controlling) return { reason: 'session-busy', text: '会话正在处理另一条命令，请稍后再从此处编辑。' };
    if (!slot?.retiring && slot?.runtime?.permissionsBusy?.()) {
      return { reason: 'background-work', text: '后台任务还在运行，从此处编辑会结束它们：等它们结束或先停止，再编辑。' };
    }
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
            this.interrupt(slot, killed ? killedMessage : 'Runtime exited before the prompt completed.', true);
            if (own) for (const listener of this.exitWatchers) listener();
          } finally {
            if (own) this.exiting = false; if (current) this.onIdle?.();
          }
        },
      });
    } catch (error) {
      // A refusal of the service's own (an Effort the model does not take, say)
      // keeps its status and words; anything else is the runtime's business and reads as a failed start.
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
    return runtime;
  }

  private async dispatch(slot: RuntimeSlot, turn: Turn, text: string, images: readonly ImageAttachment[], stateDir: string,
    wasInterrupted: boolean, onCommitted?: () => void, preface?: () => Promise<string>): Promise<void> {
    turn.writePending = true;
    turn.buffered = [];
    try {
      // Nothing to wait for on the same account: a live runtime takes the prompt before start() returns.
      if (slot.runtime && slot.runtime.account !== this.adapter.account?.().key) slot = await this.onAccountInUse(slot, slot.runtime, turn);
      const runtime = slot.runtime ?? await (slot.starting ?? this.start(slot, stateDir));
      const ahead = preface && await preface();
      if (this.slot !== slot || this.turn !== turn) throw failure(409, 'Session is not running.', { accepted: false, reason: 'not-running' });
      if (ahead) {
        text = `${ahead}\n\n${text}`;
        if (this.sends[0]) this.sends[0].text = text;
      }
      if (turn.abortRequested) {
        turn.writePending = false;
        turn.buffered = [];
        this.finish(wasInterrupted);
        this.publish({ type: 'prompt_done', aborted: true });
        return Promise.reject(failure(409, 'Prompt was cancelled before it was written.', { accepted: false, reason: 'cancelled-before-write' }));
      }
      turn.started = true;
      turn.since = Date.now();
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
        : error instanceof PfError ? failure(error.httpStatus, detail, error.httpStatus < 500 ? { accepted: false } : undefined)
          : failure(502, detail);
      if (this.turn === turn) {
        if (turn.started) this.interrupt(slot, detail);
        else {
          // Recording the end can fail too (a full disk, a removed session directory): the turn still ends, unrecorded,
          // rather than leave a rejection nobody handles.
          try { this.finish(wasInterrupted); } catch { this.turn = undefined; }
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

  /**
   * The slot a prompt goes to when `slot`'s `runtime` is not on the account in use: that one still while its background
   * work runs, which a stop would end, else a new one, once it has exited. The prompt holds the session (`turn`) meanwhile.
   */
  private async onAccountInUse(slot: RuntimeSlot, runtime: Runtime, turn: Turn): Promise<RuntimeSlot> {
    const note = (text: string) =>
      this.publish(this.recordMessage(this.stamp({ type: 'message_end', message: accountNotice(text) }, randomUUID())));
    if (runtime.permissionsBusy?.()) {
      note('后台任务还在跑，这条先用原来的账号');
      return slot;
    }
    this.slot = undefined;
    this.endBackground();
    await this.closeRuntime(runtime);
    if (this.closed || this.turn !== turn) throw failure(409, 'Session is not running.', { accepted: false, reason: 'not-running' });
    note(`已改用「${this.adapter.account!().name}」`);
    return this.slot ?? {};
  }

  /** Replays the events held while the prompt write was in flight, in arrival order. */
  private flushBuffered(slot: RuntimeSlot, turn: Turn): void {
    const pending = turn.buffered ?? [];
    turn.buffered = [];
    for (const event of pending) this.onEvent(slot, event);
  }

  async abort(): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.abortRequested) return;
    if (this.controlling) throw failure(409, 'Another session command is in progress.');
    turn.abortRequested = true;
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
    this.expireDialogs();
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
          // Recorded once Claude moved its branch, under the row ID the page already holds.
          slot.echo = this.stamp(event, randomUUID());
          this.publish(slot.echo);
          return;
        }
        if (!ownEvents.has(event.type)) {
          // Claude answered the truncating resume: the native branch moved, and the projection follows it.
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
          // A runtime can report a live native turn before we send a prompt.
          if (!this.turn?.started) {
            const queued = this.turn;
            if (!this.session.inFlight) this.store.update(this.session, { inFlight: true });
            this.turn = { token: randomUUID(), started: true, abortRequested: false, tools: new Map(), since: Date.now(), source: 'user' };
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
          if (this.turn) this.turn.hasError = true;
          break;
        case 'context_usage': {
          const marker = (event as Record<symbol, unknown>)[turnMark];
          if (typeof marker === 'string' && this.turn && this.turn.token !== marker) return;
          // Each report replaces the last one whole: usage and statistics are one snapshot, which meta.json keeps under
          // two keys (store.ts Session.usageStats).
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
        case 'message_end':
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

  /**
   * A settlement belongs to the round whose marker it carries. A stale round never closes the one now running; the
   * trailing duplicate a runtime may send after settling publishes without settling again.
   */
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
    if (turn.abortRequested && !aborted) { this.settleAborted(slot, turn); return false; }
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
    if (turn.started) this.finish();
    return true;
  }

  private turnCurrent(slot: RuntimeSlot, turn: Turn): boolean {
    return this.slot === slot && this.turn === turn && !this.closed && !slot.retiring;
  }

  /** Handles one normal response boundary of a continuable Step: either sends the next input or settles once. */
  private async continueBoundary(slot: RuntimeSlot, turn: Turn, event: Data): Promise<void> {
    const finish = () => {
      turn.boundary = false;
      if (!this.turnCurrent(slot, turn)) return;
      if (turn.started) this.finish();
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

  /** Settles the current turn once as aborted without publishing a normal terminal event. */
  private settleAborted(slot: RuntimeSlot, turn: Turn): boolean {
    if (!this.turnCurrent(slot, turn) || this.turn !== turn) return false;
    turn.boundary = false;
    const token = turn.token;
    if (turn.started) this.finish();
    this.settledBoundaryToken = token;
    this.publish({ type: 'prompt_done', aborted: true });
    return true;
  }

  /**
   * A message event with the history row ID it is recorded under and, for a user message, the page's request ID of the
   * send it echoes: the page drops its live copy once a history read holds that row, and its own copy once the echo
   * names its send.
   */
  private stamp(event: Data, entryId: string): Data {
    const message = record(event.message);
    if (!message) return event;
    const sendId = message.role === 'user' ? this.claimSend(message) : undefined;
    return { ...event, message: { ...message, entryId, ...(sendId ? { requestId: sendId } : {}) } };
  }

  /** A send is claimed by its own text in registration order; an expanded skill prompt matches the prompt's own first. */
  private claimSend(message: Record<string, unknown>): string | undefined {
    const text = (typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content
      .flatMap(block => record(block)?.type === 'text' && typeof record(block)?.text === 'string' ? [record(block)!.text as string] : []) : []).join('\n');
    let at = this.sends.findIndex(send => send.text !== undefined && send.text === text);
    if (at < 0) at = this.sends.findIndex(send => send.prompt === true);
    return at < 0 ? undefined : this.sends.splice(at, 1)[0].id;
  }

  /** Records a stamped message event (stamp); one the history keeps nothing of loses its row ID. */
  private recordMessage(event: Data): Data {
    const message = record(event.message);
    const { entryId, requestId, ...input } = message ?? {};
    const recorded = this.store.append(this.session.id, input, entryId as string, requestId as string | undefined);
    if (!recorded && message) event = { ...event, message: { ...input, ...(requestId ? { requestId } : {}) } };
    if (!this.session.firstMessage && message?.role === 'user') {
      const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }];
      const text = blocks.map(block => record(block)).find(block => block?.type === 'text' && typeof block.text === 'string')?.text;
      if (typeof text === 'string' && text.trim()) this.store.update(this.session, { firstMessage: text.trim().slice(0, 160) });
    }
    return event;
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
    // Arguments come from the first frame of a call, normally its start.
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
      // A patch describes an applied change, so only a successful call keeps one.
      const diff = isError === false ? toolDiff(event.diff) : undefined;
      // An isolated Pi sub-agent's worktree, for the card's 「移除 worktree」 (pi-worktree.ts).
      const worktree = subagentWorktree(event.worktree);
      // The result's pictures the runtime kept through saveImage (history-images.ts): their references, or why one was left out.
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
    // A call of another tool (the SendMessage that woke an agent its runtime never saw start) reports the agent by its
    // id: its saved card, never a card of that call.
    const call = named?.toolName === event.toolName ? named : reported.agentId ? this.agentCallOf(id, reported.agentId) : undefined;
    if (!call) return;
    // A sub-agent started with its call unless the runtime knows better.
    const agent = { ...reported, startedAt: reported.startedAt ?? call.startedAt };
    const known = call.saved.agent?.agentId !== undefined;
    call.saved = { ...call.saved, agent };
    // A sub-agent woken after it ended saves its next end too.
    if (agent.status === 'running') call.agentSaved = false;
    // A running call saves its sub-agent with its end row. A finished call records the final state, and a sub-agent it
    // first learns the id of (a background one, reported after its call's receipt): a later report through that id,
    // after the turn, finds the card by it (agentCallOf).
    if (call.ended && !call.agentSaved && (agent.status !== 'running' || (!known && agent.agentId !== undefined))) {
      this.store.appendTool(this.session.id, call.saved);
      call.agentSaved = agent.status !== 'running';
    }
    this.publish({ type: 'subagent_update', toolCallId: event.toolCallId, toolName: call.toolName, toolKey: call.toolKey, agent });
  }

  /**
   * The card of the Claude sub-agent `agentId`, now reported through call `id`: one this runtime followed, else the
   * latest saved in the history (an earlier runtime's); kept under `id` for its next reports. None for an agent never saved.
   */
  private agentCallOf(id: string, agentId: string): ToolCall | undefined {
    let call = [...this.agentCalls.values()].findLast(known => known.saved.agent?.agentId === agentId);
    if (!call) {
      const saved = this.store.agentTool(this.session.id, agentId);
      if (!saved) return;
      // A card saved as running still saves how its sub-agent ends.
      call = { toolKey: saved.toolKey, toolName: saved.toolName, ended: true, saved, agentSaved: saved.agent?.status !== 'running',
        startedAt: saved.agent?.startedAt ?? Date.now() };
    }
    this.agentCalls.set(id, call);
    if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    return call;
  }

  /**
   * Background work outside a call's own frames. The runtime names the call that started it by `toolCallId`, which
   * becomes that call's `toolKey`; a task that ends leaves the table.
   */
  private backgroundEvent(event: Data): void {
    // A sub-agent's call as its reports found it (subagentEvent), else the turn's.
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
    // Its end keeps the card and start time it ran with: after its turn, the call that started it is gone.
    const toolKey = task.toolKey ?? running.toolKey;
    this.publishBackground({ ...task, ...(toolKey && { toolKey }), startedAt: task.startedAt ?? running.startedAt });
  }

  private publishBackground(task: BackgroundTask): void {
    this.publish({ type: 'background_task', ...task });
    this.onBackground?.(task);
  }

  /** The runtime is gone, and its background work with it. */
  private endBackground(): void {
    for (const task of this.background.values()) this.publishBackground({ ...task, status: 'stopped' });
    this.background.clear();
    this.agentCalls.clear();
  }

  /**
   * The tail of a Claude background command's output (at most its last 8 KiB), read from the live runtime with no turn:
   * pi-web's `BgTaskOutput` shape, the bytes before the tail not served. Refused without a runtime that reads it.
   */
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

  /** Stops a Claude background command or Monitor still running; its end comes as its own `background_task`. */
  async stopBackground(taskId: string): Promise<void> {
    const task = this.background.get(taskId);
    const runtime = this.slot?.retiring ? undefined : this.slot?.runtime;
    if ((task?.kind !== 'bash' && task?.kind !== 'monitor') || !runtime?.stopTask) throw refused(409, '任务已经结束，无需停止。');
    try { await runtime.stopTask(taskId); }
    // Sent: whether Claude stopped it is unknown until its end is reported, so no `refused` outcome.
    catch (error) { throw failure(502, `停止任务未确认：${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Moves a Claude sub-agent running in the foreground to the background, so the main agent can SendMessage it: Claude
   * takes a message to a sub-agent only from the background. One already there needs no move.
   */
  async detachAgent(agentId: string): Promise<void> {
    const runtime = this.slot?.retiring ? undefined : this.slot?.runtime;
    const found = [...this.turn?.tools ?? []].find(([, call]) => call.saved.agent?.agentId === agentId && call.saved.agent.status === 'running');
    if (!found || !runtime?.backgroundAgent) throw refused(409, '这个子 Agent 不在前台运行。');
    if (found[1].saved.agent!.background) return;
    let moved;
    try { moved = await runtime.backgroundAgent(found[0]); }
    catch (error) { throw failure(502, `转到后台未确认：${error instanceof Error ? error.message : String(error)}`); }
    if (!moved) throw refused(409, 'Claude 没有把它转到后台，没有转话。');
  }

  private finish(inFlight = false): void {
    this.store.update(this.session, { inFlight });
    if (this.turn) this.lastTurnToken = this.turn.token;
    // The turn's sub-agents that can report on after it (subagentEvent).
    for (const [id, call] of this.turn?.tools ?? []) {
      const agent = call.saved.agent;
      if (!agent?.agentId && !(agent?.background && agent.status === 'running')) continue;
      this.agentCalls.set(id, call);
      if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    }
    this.turn = undefined;
    if (!this.delivering) this.sends = [];
    for (const id of this.dialogs.keys()) this.closeDialog(id);
  }

  private interrupt(slot: RuntimeSlot, message: string, exited = false): void {
    if (this.slot !== slot) return;
    if (this.forkLock) this.forkLock.changed = true;
    const retiring = !exited && !slot.retiring && slot.runtime;
    if (exited) {
      this.slot = undefined;
      slot.exited?.();
    } else {
      slot.retiring = true;
      this.runtimeAt = Date.now();
    }
    const running = this.turn !== undefined;
    if (this.turn) this.lastTurnToken = this.turn.token;
    this.turn = undefined;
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
    try { await runtime.close(); } catch { /* Runtime errors are not exposed to clients. */ }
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

  /** A stretch of progress starts: frames of it wait coalesceMs, then go out and the next stretch starts (or none). */
  private hold(): void {
    this.holding = setTimeout(() => {
      this.holding = undefined;
      if (!this.progress.size) return;
      this.hold();
      this.release();
    }, coalesceMs);
    this.holding.unref?.();
  }

  /** The waiting progress frames, before whatever goes out next. */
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
      : method !== 'input' && method !== 'editor') return;
    this.expireDialogs();
    for (const dialog of this.dialogs.values()) if (dialog.nativeId === id) return;
    // Public IDs belong to this request and cannot address a later runtime generation.
    const publicId = randomUUID();
    const publicEvent = { ...event, id: publicId };
    this.dialogs.set(publicId, { nativeId: id, event: publicEvent, expiresAt: expiresAt as number | undefined });
    this.publish(publicEvent);
  }

  private closeDialog(id: string): void {
    this.dialogs.delete(id);
    this.publish({ type: 'extension_ui_closed', id });
  }

  private dialogActive(dialog: Dialog): boolean {
    return dialog.expiresAt === undefined || dialog.expiresAt > Date.now();
  }

  private expireDialogs(): void {
    for (const [id, dialog] of this.dialogs) if (!this.dialogActive(dialog)) this.closeDialog(id);
  }

  private validateAnswer(dialog: Dialog, input: Data): Data {
    if (input.cancelled === true) return { cancelled: true };
    const { method, options } = dialog.event;
    if (method === 'confirm' && typeof input.confirmed === 'boolean') return { confirmed: input.confirmed };
    if (typeof input.value === 'string' && input.value.length <= 100_000 &&
        (method === 'input' || method === 'editor' || (method === 'select' && Array.isArray(options) && options.includes(input.value)))) {
      return { value: input.value };
    }
    throw failure(400, 'Input response does not match the pending request.');
  }
}
