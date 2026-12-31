import {
  clearsSteps, movesRun, project, returnedToDraft, runOpen, scriptEnd, type Run, type ToolDone, type LedgerEntry, type DecisionComment, type Expect, type Change,
  type FrozenSettings, type LaneSnapshot,
} from '../model/run.ts';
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
  stop(wi: string, session: string, cause?: string): Promise<void>;
  pendingwrites: { enqueue(comment: DecisionComment): Promise<void> };
  crashpoint?(point: Crashpoint, wi: string, kind: CrashpointKind): void;
  sessionMessages?(session: string): readonly unknown[];
  log?(line: string): void;
}

export interface Turnstile { queues(wi: string): boolean; leave(wi: string): Promise<void>; recover(): Promise<void> }
export interface Copy {
  publish(run: Run, session?: string, closing?: boolean): Promise<{ pushed: boolean; retryMs: number } | undefined>;
  clearLocks(): Promise<void>;
}
type Tell = (wi: string, kind: string, data: unknown) => void;
export interface GuardParts<T extends Turnstile, C extends Copy> {
  dir(wi: string): string;
  landing(tell: Tell): T;
  copy(wi: string, tell: Tell): C | undefined;
  apart(run: Run, other: Run): string | undefined;
  leaves?(run: Run, change: LedgerEntry['change']): boolean;
  unreachable(error: unknown): boolean;
  broken?(wi: string, error: unknown): void;
  history?(session: string): readonly unknown[];
  log?(line: string): void;
}

function budget(run: Run, fallback: number) {
  const text = run.lane.header.steps.find(s => s.id === run.step)?.budget;
  if (text === undefined) return fallback;
  const units: Record<string, number> = { h: 3600000, m: 60000, s: 1000, ms: 1 };
  let ms = 0;
  const rest = text.replace(/(\d+(?:\.\d+)?)(ms|h|m|s)/g, (_, n, unit) => {
    ms += Number(n) * units[unit];
    return '';
  });
  if (rest || !ms) throw new Error('Invalid step budget');
  return ms;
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

  constructor(options: GuardOptions, parts: GuardParts<T, C>) {
    this.#options = options;
    this.#parts = parts;
    this.slots = options.slots;
    this.#store = new Store(options.root, parts.dir);
    this.#members = new MemberStore(options.root, (point, wi) => {
      this.#index = undefined;
      options.crashpoint?.(point, wi, 'members');
    });
    this.landing = parts.landing((wi, kind, data) => this.#emit(wi, kind, data));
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

  get(wi: string): Run {
    const run = this.#runs.get(wi);
    if (!run) throw new Error(`Run not open: ${wi}`);
    return structuredClone(run);
  }

  list(): Run[] { return structuredClone([...this.#runs.values()]); }

  placeOf(wi: string): { project: string; open: boolean; boundTo?: string } | undefined {
    const run = this.#runs.get(wi);
    if (!run) return undefined;
    const boundTo = typeof run.lane.boundTo === 'string' && run.lane.boundTo ? run.lane.boundTo : undefined;
    return { project: run.lane.project, open: runOpen(run), ...(boundTo && { boundTo }) };
  }

  ledger(wi: string): LedgerEntry[] { return this.#store.ledger(wi); }

  #places(): MemberIndex {
    return this.#index ??= memberIndex(this.#runs.values(), wi => this.#members.read(wi), wi => this.ledger(wi));
  }

  placeOfSession(session: string): Readonly<SessionPlace> | undefined { return this.#places().sessions.get(session); }

  placeOfFixed(id: string): Readonly<FixedPlace> | undefined { return this.#places().fixed.get(id); }

  #messages(session: string): readonly unknown[] {
    return this.#options.sessionMessages?.(session) ?? this.#parts.history?.(session) ?? [];
  }

  #landed(wi: string) {
    return this.#members.ensure(wi, this.get(wi).lane.header);
  }

  #writeMembers(wi: string, members: Members) {
    this.#members.write(wi, members);
    this.#emit(wi, 'member.changed', { wi });
  }

  view(session: string): LocatedView | undefined {
    return locateSession(this.#runs.values(), id => this.#members.read(id), session);
  }

  members(wi: string): Members {
    return structuredClone(this.#members.read(wi));
  }

  previousSession(wi: string, step: string): string | undefined {
    return pickPreviousSession(this.ledger(wi), this.#members.read(wi), step, session => this.#messages(session));
  }

  interruptedMembers(): InterruptedRecovery[] {
    return structuredClone(this.#recovered);
  }

  takeInterrupted(wi: string): InterruptedRecovery[] {
    const taken = this.#recovered.filter(member => member.wi === wi);
    this.#recovered.splice(0, Infinity, ...this.#recovered.filter(member => member.wi !== wi));
    return taken;
  }

  heldMs(wi: string): number {
    const session = this.#runs.get(wi)?.session;
    return session ? (this.#options.heldMs?.(session) ?? 0) - this.#heldFrom.get(wi)! : 0;
  }

  held(wi: string): { heldMs?: number } {
    const heldMs = this.heldMs(wi);
    return heldMs > 0 ? { heldMs } : {};
  }

  budgetOf(wi: string, step: string): number {
    return budget({ ...this.get(wi), step }, this.#options.stepTimeoutMs);
  }

  setWoken(wi: string, step: string, entry: {
    session: string; model?: string; live?: boolean; seq?: number; at?: string;
  }): Promise<Woken> {
    return this.#turn(wi, () => {
      const run = this.get(wi);
      if (!memberSteps(run.lane.header).includes(step)) throw new Error(`Unknown member step: ${step}`);
      const live = entry.live ?? true;
      if (live && (run.status !== 'active' || clearsSteps(run))) throw new Error('Cannot wake a member while the run is not running');
      const members = this.#landed(wi);
      const woken: Woken = {
        session: entry.session, seq: entry.seq ?? run.seq, at: entry.at ?? new Date().toISOString(),
        ...(entry.model !== undefined && { model: entry.model }), live,
      };
      members.woken[step] = woken;
      this.#writeMembers(wi, members);
      return structuredClone(woken);
    });
  }

  #clearWoken(wi: string, steps?: readonly string[]) {
    const members = this.#landed(wi);
    let changed = false;
    for (const step of steps ?? Object.keys(members.woken)) {
      if (!(step in members.woken)) continue;
      delete members.woken[step];
      changed = true;
    }
    if (changed) this.#writeMembers(wi, members);
  }

  stopAll(wi: string, cause?: string): Promise<string[]> {
    return this.#turn(wi, () => this.#stopMembers(wi, cause));
  }

  async #stopMembers(wi: string, cause?: string): Promise<string[]> {
    const members = this.#members.read(wi);
    const live = Object.entries(members.woken).filter(([, woken]) => woken.live);
    if (!live.length) return [];
    for (const [, woken] of live) woken.live = false;
    this.#writeMembers(wi, members);
    const results = await Promise.allSettled(live.map(([, woken]) => this.#options.stop(wi, woken.session, cause)));
    const stopped: string[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') stopped.push(live[index][0]);
      else (this.#options.log ?? this.#parts.log)?.(`guard stop member ${wi}/${live[index][0]} failed: ${result.reason}`);
    }
    return stopped;
  }

  protected copy(wi: string): C | undefined {
    if (!this.#copies.has(wi)) this.#copies.set(wi, this.#parts.copy(wi, (wi, kind, data) => this.#emit(wi, kind, data)));
    return this.#copies.get(wi);
  }

  open(wi: string, lane: LaneSnapshot, settings: FrozenSettings): Promise<Run> {
    const change = structuredClone({ kind: 'run.opened' as const, lane, settings });
    return this.#turn(wi, async () => {
      if (this.#runs.has(wi)) return this.get(wi);
      if (this.ledger(wi).length) {
        await this.#replay(wi, change.settings);
        return this.get(wi);
      }
      return this.#commit(wi, change);
    });
  }

  readonly #dispatches = new Map<string, { session: string; firstRound: number; ended: boolean }>();
  #expire?: (session: string) => Promise<unknown> | void;
  onExpire(expire: (session: string) => Promise<unknown> | void) { this.#expire = expire; }

  #script?: { settle(run: Run): Promise<ToolDone | undefined>; leave(wi: string): Promise<void> };
  onScript(script: { settle(run: Run): Promise<ToolDone | undefined>; leave(wi: string): Promise<void> }) { this.#script = script; }

  restartDispatch(wi: string, session: string, round: number) {
    const chain = this.#dispatches.get(wi);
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

  reclaim(wi: string, claim: (run: Run) => Promise<FrozenSettings>) {
    return this.#turn(wi, async () => {
      const run = this.get(wi);
      if (!returnedToDraft(run)) throw new Error('Not awaiting a fresh claim');
      const settings = await claim(run);
      return this.#commit(wi, { kind: 'run.resumed', settings });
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

  settings<T>(wi: string, update: (run: Run) => { settings: FrozenSettings; result: T; defer?: string }): Promise<T> {
    return this.#turn(wi, async () => {
      const run = this.get(wi);
      const pending = this.pendingSettings(run);
      if (pending) run.settings = pending.settings;
      const { settings, result, defer } = update(run);
      if (defer) {
        const steps = new Set(pending?.steps).add(defer);
        this.#store.defer({ ...run, settings }, [...steps]);
      } else await this.#commit(wi, { kind: 'run.settings', settings: structuredClone(settings) });
      return result;
    });
  }

  withStep<T>(wi: string, session: string, fn: (run: Run) => T | Promise<T>) {
    return this.#turn(wi, () => {
      const located = session ? locateSession(this.#runs.values(), id => this.#members.read(id), session) : undefined;
      if (!located || located.wi !== wi) throw new Error('Not the current session');
      const run = this.get(wi);
      if (located.round === 0) return fn({ ...run, step: located.step, round: 0, session });
      return fn(run);
    });
  }

  whileActive(wi: string, fn: () => Promise<void>): Promise<void> {
    return this.#turn(wi, () => this.#runs.get(wi)?.status === 'active' ? fn() : undefined);
  }

  handoff<T>(wi: string, session: string, write: (run: Run) => Promise<T>) {
    return this.withStep(wi, session, async run => {
      if (run.round === 0) {
        const current = this.get(wi);
        throw new Error(notTurnMessage(run.step, current.step));
      }
      const result = await write(run);
      await this.#commit(wi, { kind: 'step.handed_off', session, ...this.held(wi) });
      return result;
    });
  }

  apply(wi: string, change: Change | { kind: 'run.taken'; opener: string }, expect?: Expect, precondition?: (run: Run) => void): Promise<Run> {
    const input = structuredClone(change);
    const cas = expect && { step: expect.step, round: expect.round };
    return this.#turn(wi, async () => {
      const run = this.get(wi);
      if (cas && (cas.step !== run.step || cas.round !== run.round)) throw new Error('Stale step@round');
      if (input.kind === 'decision' && !cas) throw new Error('Decision requires expect');
      const entry = input.kind === 'run.taken' ? { kind: 'run.settings' as const, settings: run.settings, opener: input.opener } : input;
      return this.#commit(wi, entry, () => precondition?.(run));
    });
  }

  endTool(wi: string, { step, round, tool }: Run, settle: (run: Run) => ToolDone | Promise<ToolDone | undefined>): Promise<unknown> {
    return this.#turn(wi, async () => {
      const run = this.get(wi);
      const done = run.tool === tool && run.step === step && run.round === round && await settle(run);
      if (done) await this.#commit(wi, done);
    });
  }

  pendingPause(wi: string) { return this.#pauses.get(wi); }

  pause(wi: string, act: () => Promise<Run>): Promise<Run> {
    const pending = this.#pauses.get(wi);
    if (pending) return pending;
    const pause = act().finally(() => this.#pauses.delete(wi));
    this.#pauses.set(wi, pause);
    return pause;
  }

  async #turn<T>(wi: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.#closed) throw new Error('Guard closed');
    const tail = this.#tails.get(wi) ?? Promise.resolve();
    const next = tail.then(fn, fn);
    this.#tails.set(wi, next);
    try { return await next; }
    finally { if (this.#tails.get(wi) === next) this.#tails.delete(wi); }
  }

  #emit(wi: string, kind: string, data: unknown) {
    this.#options.bus.publish(`run/${this.#options.hub}/${wi}`, kind, data);
  }

  async #commit(wi: string, change: LedgerEntry['change'], precondition?: () => void): Promise<Run> {
    const prev = this.#runs.get(wi);
    const entry = { seq: (prev?.seq ?? 0) + 1, at: new Date().toISOString(), change };
    const run = project(wi, prev, entry);
    const timeout = run.session ? budget(run, this.#options.stepTimeoutMs) : 0;
    if (run.status === 'active' && prev?.status !== 'active') {
      for (const other of this.#runs.values()) {
        const refusal = other.status === 'active' && this.#parts.apart(run, other);
        if (refusal) throw new Error(refusal);
      }
    }
    const point = (p: Crashpoint) => this.#options.crashpoint?.(p, wi, change.kind);
    const leaving = prev?.status === 'active' && run.status !== 'active';
    const interrupted = this.#dispatches.get(wi);
    const next = this.#nextDispatch(run, prev, change);
    if (interrupted?.ended && interrupted.firstRound !== next?.firstRound) await this.#expire?.(interrupted.session);
    precondition?.();
    point('beforeAppend');
    this.#store.append(wi, entry);
    if (next) this.#dispatches.set(wi, next);
    else this.#dispatches.delete(wi);
    point('afterAppend');
    if (change.kind === 'run.opened') this.#members.ensure(wi, run.lane.header);
    this.#runs.set(wi, run);
    this.#index = undefined;
    this.#changed(structuredClone(run));
    if (leaving || (change.kind === 'tool.started' && clearsSteps(run))) await this.#stopMembers(wi);
    this.#store.snapshot(run);
    point('afterSnapshot');
    if (movesRun(change)) {
      clearTimeout(this.#timers.get(wi));
      this.#timers.delete(wi);
      if (run.session && !this.#closed) this.#watch(run, timeout);
    }
    const kind = change.kind === 'decision' ? 'run.decided' : change.kind;
    const script = scriptEnd(change);
    this.#emit(wi, kind, { wi, seq: run.seq, status: run.status, step: run.step, round: run.round,
      ...('cause' in change && { cause: change.cause }),
      ...(script && { tool: 'script', result: script.status, ...(!('cause' in change) && { reason: script.text.split('\n', 1)[0]!.slice(0, 200) }) }) });
    point('afterEvent');
    if (change.kind === 'step.started') this.#clearWoken(wi, [change.step]);
    else if (change.kind === 'run.resumed' && change.settings !== undefined) this.#clearWoken(wi);
    if (prev) this.#comment(prev, entry);
    if (run.status !== 'active' || this.#parts.leaves?.(run, change)) await this.landing.leave(wi);
    await this.#publish(run, run.session ?? prev?.session);
    return this.get(wi);
  }

  async #publish(run: Run, session?: string, tick = false) {
    const { wi, status } = run;
    clearTimeout(this.#sync.get(wi));
    this.#sync.delete(wi);
    const active = status === 'active';
    // AIHub refuses Git while paused: attach the session before the first push.
    if (active && !tick) await this.#progress?.(this.get(wi));
    const result = await this.copy(wi)?.publish(run, session);
    const again = (ms: number) => {
      if (this.#closed) return;
      const timer = setTimeout(() => {
        void this.#turn(wi, async () => {
          if (this.#sync.get(wi) === timer) await this.#publish(run, session, true);
        }).catch(err => this.#parts.log?.(String(err)));
      }, ms).unref();
      this.#sync.set(wi, timer);
    };
    if (result && (active || !result.pushed)) again(result.retryMs);
    if (active || result?.pushed === false) return;
    try { await this.#progress?.(this.get(wi)); }
    catch (error) {
      if (!this.#parts.unreachable(error)) throw error;
      (this.#options.log ?? this.#parts.log)?.(`guard stop of ${wi} not at AIHub yet: ${error}`);
      again(5000);
    }
  }

  #watch(run: Run, ms: number) {
    const { wi, session } = run;
    let verdict: LedgerEntry['change'] | undefined;
    this.#heldFrom.set(wi, this.#options.heldMs?.(session!) ?? 0);
    let counted = 0;
    const arm = (delay: number) => {
      const timer = setTimeout(() => {
        void this.#turn(wi, async () => {
          if (this.#timers.get(wi) !== timer) return;
          const waited = this.heldMs(wi) - counted;
          if (!verdict && waited > 0) {
            counted += waited;
            return arm(waited);
          }
          if (!verdict) {
            const cause = this.#options.deadlineCause?.(session!, ms);
            verdict = { ...(cause ? { kind: 'step.ended', cause } : { kind: 'step.overtime' }), session: session!, ...this.held(wi) };
          }
          await this.#options.stop(wi, session!);
          this.#options.crashpoint?.('afterStop', wi, verdict.kind);
          await this.#commit(wi, verdict);
        }).catch(() => {
          if (!this.#closed && this.#timers.get(wi) === timer) arm(1000);
        });
      }, delay).unref();
      this.#timers.set(wi, timer);
    };
    arm(ms);
  }

  #comment(prev: Run, { seq, change }: LedgerEntry) {
    if (change.kind !== 'decision') return;
    const { wi, step, round } = prev;
    const comment = { wi, step, round, ledgerSeq: seq, decision: structuredClone(change) };
    const submit = (retry = false) => {
      if (retry && !this.#runs.has(wi)) return;
      void this.#options.pendingwrites.enqueue(comment).catch(() => {
        if (this.#closed) return;
        const timer = setTimeout(() => { this.#retries.delete(timer); submit(true); }, 5000).unref();
        this.#retries.add(timer);
      });
    };
    submit();
  }

  discard(wi: string, quarantine: () => void): Promise<void> {
    return this.#turn(wi, async () => {
      clearTimeout(this.#timers.get(wi));
      this.#timers.delete(wi);
      clearTimeout(this.#sync.get(wi));
      this.#sync.delete(wi);
      const session = this.#runs.get(wi)?.session;
      if (session) await this.#options.stop(wi, session);
      else if (this.#expire) {
        const last = this.ledger(wi).findLast(e => e.change.kind === 'step.started')?.change;
        if (last?.kind === 'step.started') await this.#expire(last.session);
      }
      await this.#script?.leave(wi);
      await this.#stopMembers(wi);
      await this.landing.leave(wi);
      quarantine();
      this.#dispatches.delete(wi);
      this.#copies.delete(wi);
      this.#runs.delete(wi);
      this.#index = undefined;
      this.#changed({ wi, removed: true });
      this.slots.release('job', `${this.#options.hub}/${wi}`);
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
    await Promise.all(this.list().map(async ({ wi, session }) => {
      this.slots.release('job', `${this.#options.hub}/${wi}`);
      if (session) {
        await this.#options.stop(wi, session, 'host_closing');
        await this.copy(wi)?.publish(this.get(wi), session, true);
      }
      await this.#script?.leave(wi);
      for (const woken of Object.values(this.#members.read(wi).woken)) {
        if (woken.live) await this.#options.stop(wi, woken.session);
      }
      await this.landing.leave(wi);
    }));
  }

  async recover(): Promise<void> {
    this.#recovered.length = 0;
    await this.landing.recover();
    for (const wi of this.#store.runs()) {
      try { await this.#turn(wi, () => this.#replay(wi)); }
      catch (error) {
        if (!this.#parts.broken) throw error;
        this.#runs.delete(wi);
        this.#index = undefined;
        this.#parts.broken(wi, error);
      }
    }
  }

  async #replay(wi: string, takeover?: FrozenSettings) {
    let run: Run | undefined;
    for (const entry of this.ledger(wi)) {
      const prev = run;
      run = project(wi, prev, entry);
      const next = this.#nextDispatch(run, prev, entry.change);
      if (next) this.#dispatches.set(wi, next);
      else this.#dispatches.delete(wi);
      if (prev) this.#comment(prev, entry);
    }
    if (!run) return;
    if (!takeover) await this.copy(wi)?.clearLocks();
    this.#store.snapshot(run);
    this.#runs.set(wi, run);
    this.#index = undefined;
    await this.#recoverMembers(wi, run, this.ledger(wi));
    this.#changed(structuredClone(run));
    const pending = this.#store.pending(wi);
    if (pending && pending.seq !== run.seq) this.#store.clearPending(wi);
    const claimed = takeover && returnedToDraft(run)
      ? await this.#commit(wi, { kind: 'run.resumed', settings: takeover })
      : await this.#recoverClaim(run);
    if (claimed) run = claimed;
    else if (run.session) {
      if (!takeover) await this.#options.stop(wi, run.session, 'station_restart');
      this.#options.crashpoint?.('afterStop', wi, 'step.ended');
      run = await this.#commit(wi, { kind: 'step.ended', session: run.session, cause: 'station_restart' });
    } else if (run.tool) {
      run = await this.#commit(wi, (run.tool === 'script' && await this.#script?.settle(run)) || { kind: 'tool.done', tool: run.tool, cause: 'station_restart' });
    } else if (takeover && run.status === 'needs_owner') {
      const settings = pending?.seq === run.seq ? pending.settings : undefined;
      run = await this.#commit(wi, { kind: 'run.resumed', ...(settings && { settings }) });
      if (settings) this.#store.clearPending(wi);
    } else await this.#publish(run);
    if (run.status === 'active') this.#emit(wi, 'run.recovered', { wi, seq: run.seq });
  }

  async #recoverMembers(wi: string, run: Run, ledger: LedgerEntry[]) {
    const members = this.#members.ensure(wi, run.lane.header);
    const { changed, interrupted } = recoverWoken(ledger, members, session => this.#messages(session), run.status === 'active');
    if (changed) this.#writeMembers(wi, members);
    for (const member of interrupted) {
      const record: InterruptedRecovery = { wi, ...member, cause: 'station_restart' };
      this.#recovered.push(record);
      this.#emit(wi, 'member.failed', structuredClone(record));
    }
  }
}
