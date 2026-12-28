// The in-memory task manager of one Cell; a finished task lives in the store only. max_concurrent_tasks bounds the tasks
// of every Cell through one shared Slots, outside the job slots.
//
// close() is one linearization point: from its call on, spawn rejects (ErrClosed); a spawn already past its admission
// finishes starting and is interrupted with the rest; close() resolves only after every run's terminal record, prune and
// `done` have finished, so no write lands after it.

import { instantNanos as parseRFC3339Nano } from '../record-time.ts';
import { cli, formatTime } from '../../../contract/index.ts';
import { PfError, errorText, abortableSleep } from '@polyforge/kernel';
import { conciseRule, parseCandidate, taskProhibitedActions } from '../harness/index.ts';
import type { Candidate } from '../harness/index.ts';
import { useRefusal, type HarnessFactsTable } from '../harness/registry.ts';
import { EnvScratchDir, EnvScratchRawDir, taskScratch } from '@polyforge/workspace';
import { supportsUsage } from '../parse/index.ts';
import { failover, transientBackoff, transientCause, type Defaults } from '../supervise/index.ts';
import { RunFailure, StuckError, taskProtocolRefusal, type Runner, type RunOutcome } from './dispatch.ts';
import { createdNs, type Store } from './store.ts';
import {
  DefaultLimit, DefaultMaxDurationMs, DefaultMaxTokens, ReportCapBytes, StateCapped, StateCompleted, StateFailed,
  StateInterrupted, StateRunning, cloneTask, newID, terminal, validateDuration, validateTokens, type Attempt, type Spec,
  type Task,
} from './task.ts';

/** Clients match the words `limit` and `nothing is queued`. Retryable: the analysis queue keeps the entry. */
export class ErrLimit extends PfError {
  constructor(running: number, max: number) {
    super('', `task spawn refused: ${running} tasks already running (the limit is ${max}, max_concurrent_tasks on this Host): nothing is queued`);
    this.name = 'ErrLimit';
  }
}

export class ErrNotFound extends PfError {
  constructor() {
    super('', 'no such task');
    this.name = 'ErrNotFound';
  }
}

export class ErrNotRunning extends PfError {
  constructor() {
    super('', 'task is not running');
    this.name = 'ErrNotRunning';
  }
}

/** Retryable like ErrLimit: the analysis entry stays queued and the restarted station replays it. */
export class ErrClosed extends PfError {
  constructor() {
    super('', 'task spawn refused: the station is shutting down');
    this.name = 'ErrClosed';
  }
}

/** The analysis re-queue tells a cancel from a shutdown by it. */
export const ErrorCancelled = 'cancelled by `pf task cancel`';

/**
 * The wall budget ended while every attempt had failed transiently and no model was answering: an upstream outage, not
 * the work. The analysis re-queue tells it from a plain cap.
 */
export const ErrorTransientCapped = 'the wall budget ran out while every attempt failed with a temporary upstream error (rate limit or unavailable upstream)';

/** The longest evidence a transient attempt keeps (the error text, cut on a code point). */
const attemptEvidenceRunes = 1000;

/** max_concurrent_tasks (DefaultLimit when unset or 0), adjustable live. */
type SharedSlots = { max(kind: 'task'): number; setMax(kind: 'task', n: number): void;
  tryAcquire(kind: 'task', key: string): boolean; release(kind: 'task', key: string): void };

export class Slots {
  #n = 0;
  #keys: string[] = [];
  #shared?: SharedSlots;

  constructor(shared?: SharedSlots) { this.#shared = shared; }
  /** 0 = DefaultLimit */
  #max = 0;

  /** n <= 0 restores the default; running work is never stopped. */
  setMax(n: number): void {
    this.#max = n < 0 ? 0 : n;
    this.#shared?.setMax('task', this.#max || DefaultLimit);
  }

  max(): number {
    return this.#shared?.max('task') ?? (this.#max || DefaultLimit);
  }

  running(): number {
    return this.#n;
  }

  acquire(): boolean {
    if (this.#n >= this.max()) return false;
    if (this.#shared) {
      const key = crypto.randomUUID();
      if (!this.#shared.tryAcquire('task', key)) return false;
      this.#keys.push(key);
    }
    this.#n++;
    return true;
  }

  release(): void {
    this.#shared?.release('task', this.#keys.pop()!);
    this.#n--;
  }
}

/** Every hook runs with no manager state held. */
export interface Config {
  store: Store;
  runner: Runner;
  /** Test-injected harness facts; production uses the closed set from @polyforge/contract. */
  facts?: HarnessFactsTable;
  /** the project's task candidates, read live; rejects for an unmapped project or none declared */
  resolve: (project: string) => Promise<string[]>;
  /** the harness's cwd; rejects (DAEMON-412) for an unmapped project */
  workDir: (project: string) => Promise<string>;
  now?: (() => Date) | null;
  /** the Host's shared bound; null = this manager's own check against DefaultLimit */
  slots?: Slots | null;
  /** the spawn-time refusal outside the bound (execution disabled, rotation pending); throws or rejects to refuse */
  admit?: (() => void | Promise<void>) | null;
  /** returns an admit reservation: a refused spawn after admit, or a finished task */
  done?: (() => void) | null;
  /** the stuck-detection bounds of every dispatch, live; null = the documented defaults */
  limits?: (() => Defaults) | null;
  /** waits the transient backoff (ms), ending early when signal aborts; null = the clock (tests inject one) */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | null;
}

function taskCandidate(raw: string, facts?: HarnessFactsTable): Candidate {
  const colon = raw.indexOf(':');
  const prefix = colon < 0 ? '' : raw.slice(0, colon).trim();
  if (prefix !== '' && facts && Object.hasOwn(facts, prefix) && prefix !== 'pi' && prefix !== 'claude') {
    const model = raw.slice(colon + 1).trim();
    if (model === '') throw new PfError('', `task spawn refused: candidate ${raw}: needs a model`);
    return { harness: prefix as Candidate['harness'], model, effort: '' };
  }
  return parseCandidate(raw);
}

function cutRunes(s: string, n: number): string {
  const r = Array.from(s);
  return r.length <= n ? s : r.slice(0, n).join('');
}

/** 0 or absent budgets take the defaults; candidates are resolved live. */
export type SpawnSpec = Omit<Spec, 'candidates' | 'max_duration_ns' | 'max_tokens'> & {
  max_duration_ns?: number;
  max_tokens?: number;
};

/** The additive `tasks` block of GET /status. */
export type Summary = cli.TaskSummary;
export const Summary = cli.TaskSummary;

/** Why a task's signal ended: its wall budget, `pf task cancel`, or the manager's close. */
type EndCause = 'deadline' | 'cancel' | 'stop';

interface Entry {
  t: Task;
  ctl: AbortController;
  /** set when cancel (not the wall budget) ended the run */
  userCancel: boolean;
  scratchTask: string;
  scratchRaw: string;
}

/** For a task the station's shutdown interrupted. */
const ErrorStopped = 'the daemon stopped while the task ran';

function dispatchedPrompt(prompt: string, dir: string): string {
  return taskProhibitedActions(dir) + '\n' + conciseRule() + '\n# Task\n\n' + prompt;
}

function scratchNote(taskDir: string, rawDir: string): string {
  return '\n# Scratch\n\n' +
    "This task's disposable output goes into its own scratch directories, both already created:\n\n" +
    '- other output: ' + taskDir + ' (the environment variable ' + EnvScratchDir + ' carries it);\n' +
    '- raw data — batch JSON, logs, downloaded archives, history exports: ' + rawDir + ' (' + EnvScratchRawDir + ').\n\n' +
    'Write nothing else into the workspace.\n';
}

function blank(s: string | undefined): boolean {
  return (s ?? '').replace(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, '') === '';
}

/** A character the cut splits becomes one U+FFFD per byte kept, never a lone surrogate. */
function capReport(report: string): { text: string; cut: boolean } {
  const bytes = Buffer.from(report, 'utf8');
  if (bytes.length <= ReportCapBytes) return { text: report, cut: false };
  let end = ReportCapBytes;
  let start = end;
  while (start > 0 && (bytes[start - 1]! & 0xc0) === 0x80 && end - start < 3) start--;
  let partial = 0;
  if (start > 0) {
    const lead = bytes[start - 1]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > 1 && end - (start - 1) < need) {
      partial = end - (start - 1);
      end = start - 1;
    }
  }
  return { text: bytes.subarray(0, end).toString('utf8') + '\ufffd'.repeat(partial), cut: true };
}

export class Manager {
  readonly cfg: Config;
  readonly #now: () => Date;
  readonly #tasks = new Map<string, Entry>();
  #running = 0;
  /** set by close(): every later spawn is refused */
  #closed = false;
  #closing: Promise<void> | null = null;
  /** its abort ends every running task (close) */
  readonly #base = new AbortController();
  /** the spawn calls past the closed check, each until it answered */
  readonly #spawns = new Set<Promise<unknown>>();
  /** every run (and recover) until its terminal write is done */
  readonly #runs = new Set<Promise<void>>();

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.#now = cfg.now ?? (() => new Date());
  }

  #track<T>(set: Set<Promise<unknown>>, p: Promise<T>): Promise<T> {
    const settled = p.then(() => {}, () => {});
    set.add(settled);
    void settled.then(() => set.delete(settled));
    return p;
  }

  /** Answers the task (state running) at once. A refusal leaves no slot, no admission and no record. */
  spawn(spec: SpawnSpec): Promise<Task> {
    if (this.#closed) return Promise.reject(new ErrClosed());
    return this.#track(this.#spawns, this.#spawn(spec));
  }

  async #spawn(input: SpawnSpec): Promise<Task> {
    if (blank(input.project)) throw new PfError('', 'task spawn: --project is required');
    if (blank(input.prompt)) throw new PfError('', 'task spawn: a prompt is required');
    const spec: Spec = {
      ...input,
      max_duration_ns: input.max_duration_ns || DefaultMaxDurationMs * 1e6,
      max_tokens: input.max_tokens || DefaultMaxTokens,
    };
    validateDuration(spec.max_duration_ns / 1e6);
    validateTokens(spec.max_tokens);
    const cands = await this.cfg.resolve(spec.project);
    const facts = this.cfg.facts;
    const usable: string[] = [];
    let refusal: string | undefined;
    for (const c of cands) {
      const prefix = c.includes(':') ? c.slice(0, c.indexOf(':')).trim() : '';
      const sessionRefusal = taskProtocolRefusal(prefix);
      if (sessionRefusal) { refusal ??= `task spawn refused: candidate ${c}: ${sessionRefusal}`; continue; }
      const pc = taskCandidate(c, facts);
      const taskRefusal = useRefusal(pc.harness, 'task', facts);
      if (taskRefusal) { refusal ??= `task spawn refused: candidate ${c}: ${taskRefusal}`; continue; }
      if (!supportsUsage(pc.harness, facts)) { refusal ??= `task spawn refused: candidate ${c} cannot report token usage`; continue; }
      usable.push(c);
    }
    if (!usable.length) throw new PfError('', refusal ?? `task spawn refused: no task candidates in ${cands.join(', ')}`);
    spec.candidates = usable;
    const dir = await this.cfg.workDir(spec.project);
    const id = newID();
    await this.cfg.admit?.();
    // the commit point (no await from here to the entry): a spawn that reaches it after close() began is refused;
    // one that passed it is a task close() interrupts and waits for
    if (this.#closed) {
      this.#done();
      throw new ErrClosed();
    }
    const slots = this.cfg.slots ?? null;
    if (this.#running >= this.#limit() || (slots !== null && !slots.acquire())) {
      const own = this.#running;
      this.#done();
      throw this.#refuseLimit(own);
    }
    this.#running++;
    const release = () => {
      this.#running--;
      slots?.release();
      this.#done();
    };
    // the scratch directories come after the admission and the bound: a broken
    // scratch fails the spawn with no slot held and no directories behind an admission that never ran
    let scratch: { taskDir: string; rawDir: string };
    const now = this.#now();
    try {
      scratch = await taskScratch(dir, id, BigInt(now.getTime()) * 1_000_000n);
    } catch (err) {
      release();
      throw err;
    }
    const at = formatTime(now);
    const t: Task = {
      id, spec, state: StateRunning, created_at: at, started_at: at, wall_consumed_ns: 0, tokens_consumed: 0,
    };
    try {
      await this.cfg.store.save(t);
    } catch (err) {
      release();
      throw err;
    }
    const ctl = new AbortController();
    const e: Entry = { t, ctl, userCancel: false, scratchTask: scratch.taskDir, scratchRaw: scratch.rawDir };
    this.#tasks.set(id, e);
    const timer = setTimeout(() => ctl.abort('deadline' satisfies EndCause), spec.max_duration_ns / 1e6);
    const stop = () => ctl.abort('stop' satisfies EndCause);
    this.#base.signal.addEventListener('abort', stop, { once: true });
    if (this.#base.signal.aborted) stop();
    this.#track(this.#runs, this.#run(e, dir).finally(() => {
      clearTimeout(timer);
      this.#base.signal.removeEventListener('abort', stop);
    }));
    return cloneTask(t);
  }

  #limit(): number {
    return this.cfg.slots ? this.cfg.slots.max() : DefaultLimit;
  }

  /** The running count and the bound come from the source the check read. */
  #refuseLimit(own: number): ErrLimit {
    const slots = this.cfg.slots;
    return new ErrLimit(slots ? slots.running() : own, this.#limit());
  }

  #done(): void {
    this.cfg.done?.();
  }

  /**
   * Walks the candidates in order inside the one shared budget, by the step's rule (supervise/failover.ts). A candidate the
   * stuck detection ends is recorded as an Attempt and its tokens stay spent; a transient failure is recorded too. Any
   * other failure moves on at once: a task has no session to resume.
   */
  async #run(e: Entry, dir: string): Promise<void> {
    const t = e.t;
    const signal = e.ctl.signal;
    let report = '';
    let tokens = 0;
    let lastErr: string | null = null;
    let capped = false;
    let completed = false;
    const attempts: Attempt[] = [];
    // whether every outcome so far was a transient failure, and the tokens of the last run (a model answering)
    let transientOnly = true;
    let lastRunTokens = 0;
    const limits = (): Defaults => this.cfg.limits?.() ?? {};
    const sleep = this.cfg.sleep ?? ((ms: number, s: AbortSignal) => abortableSleep(ms, s).catch(() => {}));
    const prompt = dispatchedPrompt(t.spec.prompt ?? '', dir) + (e.scratchTask !== '' ? scratchNote(e.scratchTask, e.scratchRaw) : '');
    const cands = t.spec.candidates ?? [];
    let i = 0;
    let streak = 0; // the transient failures in a row on cands[i]
    let n = 0; // the runs so far: each run's ordinal is its token's spawnN
    while (i < cands.length) {
      if (signal.aborted) break;
      const cand = cands[i]!;
      const c = taskCandidate(cand, this.cfg.facts);
      // a run starts with no context of its own
      e.t.candidate = cand;
      delete e.t.context;
      n++;
      let out: RunOutcome;
      try {
        out = await this.cfg.runner.run(signal, {
          candidate: c, prompt, maxTokens: t.spec.max_tokens - tokens, workDir: dir, taskID: t.id,
          workItem: t.spec.analysis_of ?? '', attempt: n, scratchTaskDir: e.scratchTask, scratchRawDir: e.scratchRaw,
          limits: limits(),
          onContext: (u) => {
            if (u) e.t.context = u;
            else delete e.t.context;
          },
        }, (k) => {
          e.t.tokens_consumed = tokens + k;
        });
      } catch (err) {
        out = { result: { report: '', tokens: 0, tokenCapped: false }, err: err instanceof Error ? err : new Error(String(err)) };
      }
      const { result: res, err } = out;
      tokens += res.tokens;
      lastRunTokens = res.tokens;
      if (err instanceof StuckError && !signal.aborted) {
        transientOnly = false;
        attempts.push({ candidate: cand, cause: err.stuckCause, evidence: err.evidence });
        e.t.attempts = attempts.map((a) => ({ ...a }));
        lastErr ??= `${cand} judged stuck (${err.stuckCause}): ${err.evidence}`;
        i++; // a stuck verdict is model-class: the next candidate, inside the same budget
        streak = 0;
        continue;
      }
      report = res.report;
      if (res.tokenCapped || tokens >= t.spec.max_tokens) {
        capped = true;
        break;
      }
      if (err !== null && !signal.aborted) {
        lastErr = `${cand}: ${errorText(err)}`;
        const cause = err instanceof RunFailure ? err.failureCause : '';
        if (transientCause(cause)) {
          attempts.push({ candidate: cand, cause, evidence: cutRunes(errorText(err), attemptEvidenceRunes) });
          e.t.attempts = attempts.map((a) => ({ ...a }));
          if (failover('transient', streak, i < cands.length - 1).kind === 'next') {
            i++;
            streak = 0;
            continue;
          }
          const wait = transientBackoff(streak);
          streak++;
          await sleep(wait, signal);
          continue;
        }
        transientOnly = false;
        i++;
        streak = 0;
        continue;
      }
      // completed, or the signal ended it mid-run (an outage only while no model answered: lastRunTokens)
      completed = err === null && !signal.aborted;
      break;
    }
    const outage = transientOnly && attempts.length > 0 && lastRunTokens === 0;
    await this.#finish(e, report, tokens, capped, completed, lastErr, attempts, outage);
  }

  async #finish(
    e: Entry, rawReport: string, tokens: number, capped: boolean, completed: boolean, lastErr: string | null, attempts: Attempt[],
    outage: boolean,
  ): Promise<void> {
    const t = cloneTask(e.t);
    const cause = e.ctl.signal.aborted ? (e.ctl.signal.reason as EndCause) : null;
    if (attempts.length > 0) t.attempts = attempts.map((a) => ({ ...a }));
    if (completed) {
      t.state = StateCompleted;
    } else if (e.userCancel) {
      t.state = StateInterrupted;
      t.error = ErrorCancelled;
    } else if (capped || cause === 'deadline') {
      t.state = StateCapped;
      t.truncated = true;
      // the wall budget ended an upstream outage, not the work: the analysis re-queue tells it apart
      if (!capped && outage) t.error = ErrorTransientCapped;
    } else if (cause !== null) {
      t.state = StateInterrupted;
      t.error = ErrorStopped;
    } else {
      t.state = StateFailed;
      t.error = lastErr ?? 'no model candidate could complete the task';
    }
    const { text: report, cut } = capReport(rawReport);
    if (cut) t.truncated = true;
    const now = this.#now();
    if (report !== '') t.report = report;
    else delete t.report;
    t.tokens_consumed = tokens;
    // a finished task carries no context usage
    delete t.context;
    t.ended_at = formatTime(now);
    const started = t.started_at ? parseRFC3339Nano(t.started_at) : null;
    t.wall_consumed_ns = started === null ? 0 : Number(BigInt(now.getTime()) * 1_000_000n - started);
    try {
      await this.cfg.store.save(t);
    } catch (err) {
      if (!t.error) t.error = 'report store: ' + errorText(err);
    }
    await this.cfg.store.prune(now).catch(() => 0);
    this.cfg.slots?.release();
    this.#done();
    e.t = t;
    this.#running--;
    // the store is the ONLY home of a finished task: the entry goes here
    this.#tasks.delete(t.id);
  }

  /** Once at station start: a stored non-terminal task becomes interrupted, never resumed. */
  recover(): Promise<void> {
    return this.#track(this.#runs, this.#recover());
  }

  async #recover(): Promise<void> {
    const all = await this.cfg.store.list();
    const now = formatTime(this.#now());
    for (const t of all) {
      if (terminal(t.state)) continue;
      t.state = StateInterrupted;
      t.error = 'the daemon restarted while the task ran';
      delete t.context;
      t.ended_at = now;
      await this.cfg.store.save(t);
    }
  }

  /**
   * A running task's copy shows the wall time since its start. The entry and the stored record are left alone: #finish
   * writes the final value.
   */
  #liveCopy(e: Entry): Task {
    const t = cloneTask(e.t);
    if (t.state !== StateRunning) return t;
    const started = t.started_at ? parseRFC3339Nano(t.started_at) : null;
    if (started === null) return t;
    const ns = BigInt(this.#now().getTime()) * 1_000_000n - started;
    t.wall_consumed_ns = ns > 0n ? Number(ns) : 0;
    return t;
  }

  /** Newest first: the stored records overlaid with this manager's running ones. */
  async list(): Promise<Task[]> {
    const stored = await this.cfg.store.list();
    const live = new Map<string, Task>();
    for (const [id, e] of this.#tasks) live.set(id, this.#liveCopy(e));
    const out: Task[] = [];
    for (const t of stored) {
      const l = live.get(t.id);
      if (l) live.delete(t.id);
      out.push(l ?? t);
    }
    out.push(...live.values());
    return out.sort((a, b) => {
      const ca = createdNs(a);
      const cb = createdNs(b);
      return ca === cb ? 0 : ca > cb ? -1 : 1;
    });
  }

  /** The live record while the task runs, else the store's. */
  async show(id: string): Promise<Task> {
    const e = this.#tasks.get(id);
    if (e) return this.#liveCopy(e);
    const t = await this.cfg.store.load(id);
    if (t === null) throw new ErrNotFound();
    return t;
  }

  async cancel(id: string): Promise<void> {
    const e = this.#tasks.get(id);
    if (!e || e.t.state !== StateRunning) {
      if (!e) await this.show(id);
      throw new ErrNotRunning();
    }
    e.userCancel = true;
    e.ctl.abort('cancel' satisfies EndCause);
  }

  /** A store failure counts nothing. */
  async summarize(): Promise<Summary> {
    const s: Summary = { running: 0, limit: this.#limit(), completed: 0, capped: 0, failed: 0, interrupted: 0 };
    const all = await this.list().catch(() => [] as Task[]);
    for (const t of all) {
      switch (t.state) {
        case StateRunning: s.running++; break;
        case StateCompleted: s.completed++; break;
        case StateCapped: s.capped++; break;
        case StateFailed: s.failed++; break;
        case StateInterrupted: s.interrupted++; break;
      }
    }
    return s;
  }

  /** Idempotent; what it waits for is in the file header. */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#closed = true;
    // a spawn past its commit point finishes starting (its run is tracked before it answers); one before it is refused
    while (this.#spawns.size > 0) await Promise.all([...this.#spawns]);
    this.#base.abort();
    while (this.#runs.size > 0) await Promise.all([...this.#runs]);
  }
}
