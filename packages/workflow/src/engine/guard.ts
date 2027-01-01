import type { LaneActionMeta } from '@polyforge/contract';
import {
  budget, movesRun, project, returnedToDraft, runOpen, type Change, type DecisionComment, type Expect,
  type FrozenSettings, type LaneSnapshot, type LedgerEntry, type Run, type ToolDone,
} from '../model/run.ts';
import { ActionRegistry, type Action, type ActionMap } from './actions.ts';
import { type GuardBus, Slots } from './slots.ts';
import { Store } from './store.ts';
import {
  MemberStore, locateSession, memberIndex, memberSteps, previousSession as pickPreviousSession, recoverWoken,
  type FixedPlace, type InterruptedMember, type LocatedView, type MemberIndex, type Members, type SessionPlace, type Woken,
} from './members.ts';
export function notTurnMessage(step: string, current: string): string {
  return `还没轮到 ${step}，当前是 ${current}；先用 pf msg send 说`;
}

export type Crashpoint = 'beforeAppend' | 'afterAppend' | 'afterSnapshot' | 'afterEvent' | 'afterStop'
  | 'beforeMemberWrite' | 'afterMemberWrite';
export type CrashpointKind = LedgerEntry['change']['kind'] | 'members';
export type InterruptedRecovery = InterruptedMember & { wi: string; cause: 'station_restart' };
export interface GuardOptions {
  root: string;
  hub: string;
  bus: GuardBus;
  slots: Slots;
  stepTimeoutMs: number;
  deadlineCause?(session: string, budgetMs: number): string | undefined;
  heldMs?(session: string): number;
  stop(runId: string, session: string, cause?: string): Promise<void>;
  pendingwrites: { enqueue(comment: DecisionComment): Promise<void> };
  crashpoint?(point: Crashpoint, runId: string, kind: CrashpointKind): void;
  sessionMessages?(session: string): readonly unknown[];
  log?(line: string): void;
}

export interface Turnstile { queues(runId: string): boolean; leave(runId: string): Promise<void>; recover(): Promise<void> }
export interface Copy {
  publish(run: Run, session?: string, closing?: boolean): Promise<{ pushed: boolean; retryMs: number } | undefined>;
  clearLocks(): Promise<void>;
}
type Tell = (runId: string, kind: string, data: unknown) => void;
export interface GuardParts<T extends Turnstile, C extends Copy> {
  dir(runId: string): string;
  reopen?(lane: LaneSnapshot, dir: string): void;
  landing(tell: Tell): T;
  copy(runId: string, tell: Tell): C | undefined;
  apart(run: Run, other: Run): string | undefined;
  actions?: ActionMap;
  leaves?(run: Run, change: LedgerEntry['change']): boolean;
  unreachable(error: unknown): boolean;
  broken?(runId: string, error: unknown): void;
  history?(session: string): readonly unknown[];
  log?(line: string): void;
}

export class Guard<T extends Turnstile = Turnstile, C extends Copy = Copy> {
  readonly slots: Slots;
  readonly landing: T;
  readonly #options: GuardOptions;
  readonly #parts: GuardParts<T, C>;
  readonly #store: Store;
  readonly #members: MemberStore;
  readonly #recovered: InterruptedRecovery[] = [];
  readonly #runs = new Map<string, Run>();
  #index?: MemberIndex;
  readonly #pauses = new Map<string, Promise<Run>>();
  readonly #tails = new Map<string, Promise<unknown>>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #heldFrom = new Map<string, number>();
  readonly #sync = new Map<string, NodeJS.Timeout>();
  readonly #copies = new Map<string, C | undefined>();
  readonly #actions: ActionRegistry;

  constructor(options: GuardOptions, parts: GuardParts<T, C>) {
    this.#options = options;
    this.#parts = parts;
    this.slots = options.slots;
    this.#actions = new ActionRegistry(parts.actions);
    this.#store = new Store(options.root, parts.dir, parts.reopen);
    this.#members = new MemberStore(options.root, (point, runId) => {
      this.#index = undefined;
      options.crashpoint?.(point, runId, 'members');
    });
    this.landing = parts.landing((runId, kind, data) => this.#emit(runId, kind, data));
  }

  #closed = false;
  readonly #retries = new Set<NodeJS.Timeout>();
  #progress?: (run: Run) => Promise<void> | void;
  readonly #changes: ((run: Run | { wi: string; removed: true }) => void)[] = [];
  onProgress(write: (run: Run) => Promise<void> | void) { this.#progress = write; }
  onChange(listener: (run: Run | { wi: string; removed: true }) => void) { this.#changes.push(listener); }
  #changed(event: Run | { wi: string; removed: true }) {
    for (const change of this.#changes) {
      try { change(event); }
      catch (error) { (this.#options.log ?? this.#parts.log)?.(`guard change listener: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); }
    }
  }

  get(runId: string): Run {
    const run = this.#runs.get(runId);
    if (!run) throw new Error(`Run not open: ${runId}`);
    return structuredClone(run);
  }

  list(): Run[] { return structuredClone([...this.#runs.values()]); }

  placeOf(runId: string): { project: string; open: boolean; boundTo?: string } | undefined {
    const run = this.#runs.get(runId);
    if (!run) return undefined;
    const boundTo = typeof run.lane.boundTo === 'string' && run.lane.boundTo ? run.lane.boundTo : undefined;
    return { project: run.lane.project, open: runOpen(run), ...(boundTo && { boundTo }) };
  }

  ledger(runId: string): LedgerEntry[] { return this.#store.ledger(runId); }

  #places(): MemberIndex {
    return this.#index ??= memberIndex(this.#runs.values(), runId => this.#members.read(runId), runId => this.ledger(runId));
  }

  placeOfSession(session: string): Readonly<SessionPlace> | undefined { return this.#places().sessions.get(session); }

  placeOfFixed(id: string): Readonly<FixedPlace> | undefined { return this.#places().fixed.get(id); }

  #messages(session: string): readonly unknown[] {
    return this.#options.sessionMessages?.(session) ?? this.#parts.history?.(session) ?? [];
  }

  #landed(runId: string) {
    return this.#members.ensure(runId, this.get(runId).lane.header, this.actionMeta());
  }

  #writeMembers(runId: string, members: Members) {
    this.#members.write(runId, members);
    this.#emit(runId, 'member.changed', { wi: runId });
  }

  view(session: string): LocatedView | undefined {
    return locateSession(this.#runs.values(), id => this.#members.read(id), session);
  }

  members(runId: string): Members {
    return structuredClone(this.#members.read(runId));
  }

  previousSession(runId: string, step: string): string | undefined {
    return pickPreviousSession(this.ledger(runId), this.#members.read(runId), step, session => this.#messages(session));
  }

  interruptedMembers(): InterruptedRecovery[] {
    return structuredClone(this.#recovered);
  }

  takeInterrupted(runId: string): InterruptedRecovery[] {
    const taken = this.#recovered.filter(member => member.wi === runId);
    this.#recovered.splice(0, Infinity, ...this.#recovered.filter(member => member.wi !== runId));
    return taken;
  }

  heldMs(runId: string): number {
    const session = this.#runs.get(runId)?.session;
    return session ? (this.#options.heldMs?.(session) ?? 0) - this.#heldFrom.get(runId)! : 0;
  }

  held(runId: string): { heldMs?: number } {
    const heldMs = this.heldMs(runId);
    return heldMs > 0 ? { heldMs } : {};
  }

  budgetOf(runId: string, step: string): number {
    return budget({ ...this.get(runId), step }, this.#options.stepTimeoutMs);
  }

  setWoken(runId: string, step: string, entry: {
    session: string; model?: string; live?: boolean; seq?: number; at?: string;
  }): Promise<Woken> {
    return this.#turn(runId, () => {
      const run = this.get(runId);
      if (!memberSteps(run.lane.header, this.actionMeta()).includes(step)) throw new Error(`Unknown member step: ${step}`);
      const live = entry.live ?? true;
      if (live && (run.status !== 'active' || this.alone(run))) throw new Error('Cannot wake a member while the run is not running');
      const members = this.#landed(runId);
      const woken: Woken = {
        session: entry.session, seq: entry.seq ?? run.seq, at: entry.at ?? new Date().toISOString(),
        ...(entry.model !== undefined && { model: entry.model }), live,
      };
      members.woken[step] = woken;
      this.#writeMembers(runId, members);
      return structuredClone(woken);
    });
  }

  #clearWoken(runId: string, steps?: readonly string[]) {
    const members = this.#landed(runId);
    let changed = false;
    for (const step of steps ?? Object.keys(members.woken)) {
      if (!(step in members.woken)) continue;
      delete members.woken[step];
      changed = true;
    }
    if (changed) this.#writeMembers(runId, members);
  }

  stopAll(runId: string, cause?: string): Promise<string[]> {
    return this.#turn(runId, () => this.#stopMembers(runId, cause));
  }

  async #stopMembers(runId: string, cause?: string): Promise<string[]> {
    const members = this.#members.read(runId);
    const live = Object.entries(members.woken).filter(([, woken]) => woken.live);
    if (!live.length) return [];
    for (const [, woken] of live) woken.live = false;
    this.#writeMembers(runId, members);
    const results = await Promise.allSettled(live.map(([, woken]) => this.#options.stop(runId, woken.session, cause)));
    const stopped: string[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') stopped.push(live[index][0]);
      else (this.#options.log ?? this.#parts.log)?.(`guard stop member ${runId}/${live[index][0]} failed: ${result.reason}`);
    }
    return stopped;
  }

  protected copy(runId: string): C | undefined {
    if (!this.#copies.has(runId)) this.#copies.set(runId, this.#parts.copy(runId, (runId, kind, data) => this.#emit(runId, kind, data)));
    return this.#copies.get(runId);
  }

  open(runId: string, lane: LaneSnapshot, settings: FrozenSettings): Promise<Run> {
    const change = structuredClone({ kind: 'run.opened' as const, lane, settings });
    return this.#turn(runId, async () => {
      if (this.#runs.has(runId)) return this.get(runId);
      if (this.ledger(runId).length) {
        await this.#replay(runId, change.settings);
        return this.get(runId);
      }
      return this.#commit(runId, change);
    });
  }

  readonly #dispatches = new Map<string, { session: string; firstRound: number; ended: boolean }>();
  #expire?: (session: string) => Promise<unknown> | void;
  onExpire(expire: (session: string) => Promise<unknown> | void) { this.#expire = expire; }

  registerAction(name: string, action: Action) { this.#actions.set(name, action); }
  action(name: string): Action | undefined { return this.#actions.get(name); }
  actions(): ActionMap { return this.#actions.all(); }
  actionMeta(): Readonly<Record<string, LaneActionMeta>> { return this.#actions.meta(); }
  alone(run: Run): boolean { return this.#actions.alone(run); }
  holdsHost(run: Run): boolean { return this.#actions.holdsHost(run); }
  canStop(tool: string): boolean { return this.#actions.canStop(tool); }
  wakesOnTool(tool: string): boolean { return this.#actions.wakes(tool); }
  stopTools(runId: string): Promise<void> { return this.#actions.stop(runId); }

  restartDispatch(runId: string, session: string, round: number) {
    const chain = this.#dispatches.get(runId);
    return chain?.session === session && round >= chain.firstRound ? { ended: chain.ended } : undefined;
  }

  #nextDispatch(run: Run, prev: Run | undefined, change: LedgerEntry['change']) {
    const chain = this.#dispatches.get(run.wi);
    if (!movesRun(change)) return chain;
    if (change.kind === 'step.started') {
      const continued = chain?.ended && chain.session === change.session && run.step === prev?.step;
      return { session: change.session, firstRound: continued ? chain.firstRound : run.round, ended: false };
    }
    if (chain && change.kind === 'step.ended' && change.cause === 'station_restart') return { ...chain, ended: true };
  }

  #retryClaim?: (run: Run) => Promise<FrozenSettings | undefined>;
  onReclaim(retry: (run: Run) => Promise<FrozenSettings | undefined>) { this.#retryClaim = retry; }

  reclaim(runId: string, claim: (run: Run) => Promise<FrozenSettings>) {
    return this.#turn(runId, async () => {
      const run = this.get(runId);
      if (!returnedToDraft(run)) throw new Error('Not awaiting a fresh claim');
      const settings = await claim(run);
      return this.#commit(runId, { kind: 'run.resumed', settings });
    });
  }

  async #recoverClaim(run: Run) {
    if (!returnedToDraft(run)) return;
    const settings = await this.#retryClaim?.(this.get(run.wi));
    if (settings) return this.#commit(run.wi, { kind: 'run.resumed', settings });
  }

  pendingSettings(run: Run) {
    if (run.awaiting !== 'owner') return;
    const pending = this.#store.pending(run.wi);
    if (pending?.seq === run.seq) return pending;
  }

  settings<T>(runId: string, update: (run: Run) => { settings: FrozenSettings; result: T; defer?: string }): Promise<T> {
    return this.#turn(runId, async () => {
      const run = this.get(runId);
      const pending = this.pendingSettings(run);
      if (pending) run.settings = pending.settings;
      const { settings, result, defer } = update(run);
      if (defer) {
        const steps = new Set(pending?.steps).add(defer);
        this.#store.defer({ ...run, settings }, [...steps]);
      } else await this.#commit(runId, { kind: 'run.settings', settings: structuredClone(settings) });
      return result;
    });
  }

  withStep<T>(runId: string, session: string, fn: (run: Run) => T | Promise<T>) {
    return this.#turn(runId, () => {
      const located = session ? locateSession(this.#runs.values(), id => this.#members.read(id), session) : undefined;
      if (!located || located.wi !== runId) throw new Error('Not the current session');
      const run = this.get(runId);
      if (located.round === 0) return fn({ ...run, step: located.step, round: 0, session });
      return fn(run);
    });
  }

  whileActive(runId: string, fn: () => Promise<void>): Promise<void> {
    return this.#turn(runId, () => this.#runs.get(runId)?.status === 'active' ? fn() : undefined);
  }

  handoff<T>(runId: string, session: string, write: (run: Run) => Promise<T>) {
    return this.withStep(runId, session, async run => {
      if (run.round === 0) {
        const current = this.get(runId);
        throw new Error(notTurnMessage(run.step, current.step));
      }
      const result = await write(run);
      await this.#commit(runId, { kind: 'step.handed_off', session, ...this.held(runId) });
      return result;
    });
  }

  apply(runId: string, change: Change | { kind: 'run.taken'; opener: string }, expect?: Expect, precondition?: (run: Run) => void): Promise<Run> {
    const input = structuredClone(change);
    const cas = expect && { step: expect.step, round: expect.round };
    return this.#turn(runId, async () => {
      const run = this.get(runId);
      if (cas && (cas.step !== run.step || cas.round !== run.round)) throw new Error('Stale step@round');
      if (input.kind === 'decision' && !cas) throw new Error('Decision requires expect');
      const entry = input.kind === 'run.taken' ? { kind: 'run.settings' as const, settings: run.settings, opener: input.opener } : input;
      return this.#commit(runId, entry, () => precondition?.(run));
    });
  }

  endTool(runId: string, { step, round, tool }: Run, settle: (run: Run) => ToolDone | Promise<ToolDone | undefined>): Promise<unknown> {
    return this.#turn(runId, async () => {
      const run = this.get(runId);
      const done = run.tool === tool && run.step === step && run.round === round && await settle(run);
      if (done) await this.#commit(runId, done);
    });
  }

  pendingPause(runId: string) { return this.#pauses.get(runId); }

  pause(runId: string, act: () => Promise<Run>): Promise<Run> {
    const pending = this.#pauses.get(runId);
    if (pending) return pending;
    const pause = act().finally(() => this.#pauses.delete(runId));
    this.#pauses.set(runId, pause);
    return pause;
  }

  async #turn<T>(runId: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.#closed) throw new Error('Guard closed');
    const tail = this.#tails.get(runId) ?? Promise.resolve();
    const next = tail.then(fn, fn);
    this.#tails.set(runId, next);
    try { return await next; }
    finally { if (this.#tails.get(runId) === next) this.#tails.delete(runId); }
  }

  #emit(runId: string, kind: string, data: unknown) {
    this.#options.bus.publish(`run/${this.#options.hub}/${runId}`, kind, data);
  }

  async #commit(runId: string, change: LedgerEntry['change'], precondition?: () => void): Promise<Run> {
    const prev = this.#runs.get(runId);
    const entry = { seq: (prev?.seq ?? 0) + 1, at: new Date().toISOString(), change };
    const run = project(runId, prev, entry, this.actionMeta());
    const timeout = run.session ? budget(run, this.#options.stepTimeoutMs) : 0;
    if (run.status === 'active' && prev?.status !== 'active') {
      for (const other of this.#runs.values()) {
        const refusal = other.status === 'active' && this.#parts.apart(run, other);
        if (refusal) throw new Error(refusal);
      }
    }
    const point = (p: Crashpoint) => this.#options.crashpoint?.(p, runId, change.kind);
    const leaving = prev?.status === 'active' && run.status !== 'active';
    const interrupted = this.#dispatches.get(runId);
    const next = this.#nextDispatch(run, prev, change);
    if (interrupted?.ended && interrupted.firstRound !== next?.firstRound) await this.#expire?.(interrupted.session);
    precondition?.();
    point('beforeAppend');
    this.#store.append(runId, entry);
    if (next) this.#dispatches.set(runId, next);
    else this.#dispatches.delete(runId);
    point('afterAppend');
    if (change.kind === 'run.opened') this.#members.ensure(runId, run.lane.header, this.actionMeta());
    this.#runs.set(runId, run);
    this.#index = undefined;
    this.#changed(structuredClone(run));
    if (leaving || (change.kind === 'tool.started' && this.alone(run))) await this.#stopMembers(runId);
    this.#store.snapshot(run);
    point('afterSnapshot');
    if (movesRun(change)) {
      clearTimeout(this.#timers.get(runId));
      this.#timers.delete(runId);
      if (run.session && !this.#closed) this.#watch(run, timeout);
    }
    const kind = change.kind === 'decision' ? 'run.decided' : change.kind;
    const doneAction = change.kind === 'tool.done' ? this.#actions.get(change.tool) : undefined;
    this.#emit(runId, kind, { wi: runId, seq: run.seq, status: run.status, step: run.step, round: run.round,
      ...('cause' in change && { cause: change.cause }),
      ...(doneAction?.background && change.kind === 'tool.done' && { tool: change.tool, ...doneAction.eventData?.(change) }) });
    point('afterEvent');
    if (change.kind === 'step.started') this.#clearWoken(runId, [change.step]);
    else if (change.kind === 'run.resumed' && change.settings !== undefined) this.#clearWoken(runId);
    if (prev) this.#comment(prev, entry);
    if (run.status !== 'active' || this.#parts.leaves?.(run, change)) await this.landing.leave(runId);
    await this.#publish(run, run.session ?? prev?.session);
    return this.get(runId);
  }

  async #publish(run: Run, session?: string, tick = false) {
    const { wi: runId, status } = run;
    clearTimeout(this.#sync.get(runId));
    this.#sync.delete(runId);
    const active = status === 'active';
    // AIHub refuses Git while paused: attach the session before the first push.
    if (active && !tick) await this.#progress?.(this.get(runId));
    const result = await this.copy(runId)?.publish(run, session);
    const again = (ms: number) => {
      if (this.#closed) return;
      const timer = setTimeout(() => {
        void this.#turn(runId, async () => {
          if (this.#sync.get(runId) === timer) await this.#publish(run, session, true);
        }).catch(err => this.#parts.log?.(String(err)));
      }, ms).unref();
      this.#sync.set(runId, timer);
    };
    if (result && (active || !result.pushed)) again(result.retryMs);
    if (active || result?.pushed === false) return;
    try { await this.#progress?.(this.get(runId)); }
    catch (error) {
      if (!this.#parts.unreachable(error)) throw error;
      (this.#options.log ?? this.#parts.log)?.(`guard stop of ${runId} not at AIHub yet: ${error}`);
      again(5000);
    }
  }

  #watch(run: Run, ms: number) {
    const { wi: runId, session } = run;
    let outcome: LedgerEntry['change'] | undefined;
    this.#heldFrom.set(runId, this.#options.heldMs?.(session!) ?? 0);
    let counted = 0;
    const arm = (delay: number) => {
      const timer = setTimeout(() => {
        void this.#turn(runId, async () => {
          if (this.#timers.get(runId) !== timer) return;
          const waited = this.heldMs(runId) - counted;
          if (!outcome && waited > 0) {
            counted += waited;
            return arm(waited);
          }
          if (!outcome) {
            const cause = this.#options.deadlineCause?.(session!, ms);
            outcome = { ...(cause ? { kind: 'step.ended', cause } : { kind: 'step.overtime' }), session: session!, ...this.held(runId) };
          }
          await this.#options.stop(runId, session!);
          this.#options.crashpoint?.('afterStop', runId, outcome.kind);
          await this.#commit(runId, outcome);
        }).catch(() => {
          if (!this.#closed && this.#timers.get(runId) === timer) arm(1000);
        });
      }, delay).unref();
      this.#timers.set(runId, timer);
    };
    arm(ms);
  }

  #comment(prev: Run, { seq, change }: LedgerEntry) {
    if (change.kind !== 'decision') return;
    const { wi: runId, step, round } = prev;
    const comment = { wi: runId, step, round, ledgerSeq: seq, decision: structuredClone(change) };
    const submit = (retry = false) => {
      if (retry && !this.#runs.has(runId)) return;
      void this.#options.pendingwrites.enqueue(comment).catch(() => {
        if (this.#closed) return;
        const timer = setTimeout(() => { this.#retries.delete(timer); submit(true); }, 5000).unref();
        this.#retries.add(timer);
      });
    };
    submit();
  }

  discard(runId: string, quarantine: () => void): Promise<void> {
    return this.#turn(runId, async () => {
      clearTimeout(this.#timers.get(runId));
      this.#timers.delete(runId);
      clearTimeout(this.#sync.get(runId));
      this.#sync.delete(runId);
      const session = this.#runs.get(runId)?.session;
      if (session) await this.#options.stop(runId, session);
      else if (this.#expire) {
        const last = this.ledger(runId).findLast(e => e.change.kind === 'step.started')?.change;
        if (last?.kind === 'step.started') await this.#expire(last.session);
      }
      await this.#actions.leave(runId);
      await this.#stopMembers(runId);
      await this.landing.leave(runId);
      quarantine();
      this.#dispatches.delete(runId);
      this.#copies.delete(runId);
      this.#runs.delete(runId);
      this.#index = undefined;
      this.#changed({ wi: runId, removed: true });
      this.slots.release('job', `${this.#options.hub}/${runId}`);
    });
  }

  async close() {
    this.#closed = true;
    await Promise.allSettled(this.#tails.values());
    for (const timer of this.#timers.values()) clearTimeout(timer);
    for (const timer of this.#retries) clearTimeout(timer);
    for (const timer of this.#sync.values()) clearTimeout(timer);
    this.#sync.clear();
    this.#timers.clear();
    this.#retries.clear();
    await Promise.all(this.list().map(async ({ wi: runId, session }) => {
      this.slots.release('job', `${this.#options.hub}/${runId}`);
      if (session) {
        await this.#options.stop(runId, session, 'host_closing');
        await this.copy(runId)?.publish(this.get(runId), session, true);
      }
      await this.#actions.leave(runId);
      for (const woken of Object.values(this.#members.read(runId).woken)) {
        if (woken.live) await this.#options.stop(runId, woken.session);
      }
      await this.landing.leave(runId);
    }));
  }

  async recover(): Promise<void> {
    this.#recovered.length = 0;
    await this.landing.recover();
    for (const runId of this.#store.runs()) {
      try { await this.#turn(runId, () => this.#replay(runId)); }
      catch (error) {
        if (!this.#parts.broken) throw error;
        this.#runs.delete(runId);
        this.#index = undefined;
        this.#parts.broken(runId, error);
      }
    }
  }

  async #replay(runId: string, takeover?: FrozenSettings) {
    let run: Run | undefined;
    for (const entry of this.ledger(runId)) {
      const prev = run;
      run = project(runId, prev, entry, this.actionMeta());
      const next = this.#nextDispatch(run, prev, entry.change);
      if (next) this.#dispatches.set(runId, next);
      else this.#dispatches.delete(runId);
      if (prev) this.#comment(prev, entry);
    }
    if (!run) return;
    if (!takeover) await this.copy(runId)?.clearLocks();
    this.#store.snapshot(run);
    this.#runs.set(runId, run);
    this.#index = undefined;
    await this.#recoverMembers(runId, run, this.ledger(runId));
    this.#changed(structuredClone(run));
    const pending = this.#store.pending(runId);
    if (pending && pending.seq !== run.seq) this.#store.clearPending(runId);
    const claimed = takeover && returnedToDraft(run)
      ? await this.#commit(runId, { kind: 'run.resumed', settings: takeover })
      : await this.#recoverClaim(run);
    if (claimed) run = claimed;
    else if (run.session) {
      if (!takeover) await this.#options.stop(runId, run.session, 'station_restart');
      this.#options.crashpoint?.('afterStop', runId, 'step.ended');
      run = await this.#commit(runId, { kind: 'step.ended', session: run.session, cause: 'station_restart' });
    } else if (run.tool) {
      const settled = await this.#actions.get(run.tool)?.settle?.(run);
      run = await this.#commit(runId, settled ?? { kind: 'tool.done', tool: run.tool, cause: 'station_restart' });
    } else if (takeover && run.status === 'needs_owner') {
      const settings = pending?.seq === run.seq ? pending.settings : undefined;
      run = await this.#commit(runId, { kind: 'run.resumed', ...(settings && { settings }) });
      if (settings) this.#store.clearPending(runId);
    } else await this.#publish(run);
    if (run.status === 'active') this.#emit(runId, 'run.recovered', { wi: runId, seq: run.seq });
  }

  async #recoverMembers(runId: string, run: Run, ledger: LedgerEntry[]) {
    const members = this.#members.ensure(runId, run.lane.header, this.actionMeta());
    const { changed, interrupted } = recoverWoken(ledger, members, session => this.#messages(session), run.status === 'active');
    if (changed) this.#writeMembers(runId, members);
    for (const member of interrupted) {
      const record: InterruptedRecovery = { wi: runId, ...member, cause: 'station_restart' };
      this.#recovered.push(record);
      this.#emit(runId, 'member.failed', structuredClone(record));
    }
  }
}
