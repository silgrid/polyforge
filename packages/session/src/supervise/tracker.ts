// tracker.ts — Go: internal/polyforge/supervise/tracker.go (polyforge#286 dev.29 D3c).
//
// The per-dispatch harness state. The translator folds the native record
// stream into it (merge, never queue: only the latest state is kept), and the
// supervisor reads a snapshot each tick to apply the rules of rules.ts. One
// Tracker exists per dispatch; it is created by whichever of step_started /
// first harness record arrives first and dropped on step_ended
// (Link.release), which is what roots out the #124 "turn state survives into
// the next step" kill.
//
// Production code obtains a tracker through Link.tracker(n); the constructor
// is Go's unexported newTracker. Instants are kept as epoch milliseconds
// (undefined = Go's zero time) and handed out as fresh Date objects, so a caller
// can never mutate the tracker's state through a snapshot. JS runs one
// handler at a time, so Go's mutex has no counterpart.

import { PiSubagentTool } from '../parse/index.ts';
import { byteText } from '@polyforge/kernel';
import { goTrimSpace } from '../parse/gojson.ts';
import { WakeUp, type StepStarted, type Thresholds } from './contract.ts';
import type { TranslatorExit as ExitInfo, OutputKind, Sink } from '../index.ts';
import {
  detectWaitBuiltinCall,
  detectWaitCall,
  durationSeconds,
  maxPendingWaitCalls,
  maxWaitSeconds,
  WaitCallFloor,
  type WaitCall,
} from './wait.ts';

// pi's subagent extension tool name (Go: pi.go piSubagentTool): spelled in harness, whose pi translator emits it.
export { PiSubagentTool };

/** One tool execution in flight. */
export interface ToolRun {
  id: string;
  name: string;
  /** The tool's arguments, cut for evidence text (240 UTF-8 bytes + "..."). */
  args: string;
  /** The human-readable command: the bash command line, or the tool name plus its key argument. */
  summary: string;
  since: Date;
  /** The newest inner record of the sub-agent running in this call (Sink.toolActive); absent for none. */
  lastActive?: Date;
}

/**
 * A point-in-time reading of one dispatch. Go's Snapshot gives nil for an
 * empty tools / recentFiles / modelCallLatenciesMs; here they are [] (a
 * serializer that must match Go writes an empty one as Go's nil).
 */
export interface Snapshot {
  spawnN: number;
  step: string;
  model: string;
  harness: string;
  pid: number;

  startedAt: Date;
  thresholds: Thresholds;
  begun: boolean;

  workSignals: number;
  noiseCount: number;
  /** Absent = no work-class signal yet. */
  lastWork?: Date;
  lastNoise?: Date;

  waiting: boolean;
  waitingSince?: Date;
  lastOutput?: Date;
  /** The COMPLETED model calls' durations in close order (polyforge#51), ms. */
  modelCallLatenciesMs: number[];
  /** Running tools, oldest first. */
  tools: ToolRun[];

  turnEnded: boolean;
  turnEndedAt?: Date;
  turnError: boolean;
  turnErrText: string;
  turnErrAt?: Date;

  /** The tools this dispatch started. */
  toolCalls: number;
  /** The last few paths edit/write tools touched (oldest first). */
  recentFiles: string[];

  /** The dispatch's wait calls (wait.ts) and their summed seconds; surfaced only, never judged. */
  waitCalls: number;
  waitSeconds: number;

  lastError: string;
  exit: ExitInfo | null;

  /** The context windows the harness reported per model (the latest each); null = none (Go nil map). */
  contextWindows: Map<string, number> | null;
}

/** The tracker's own record of a running tool: epoch ms, plus the wait-form candidate. */
interface Run {
  id: string;
  name: string;
  args: string;
  summary: string;
  since: number;
  lastActive: number | undefined;
  /** The wait-form candidate (wait.ts) this call is, until its measured time is folded. */
  waitCall: WaitCall | null;
}

/**
 * One model call closed since the last supervisor tick, kept only until that
 * tick so a declared observation gap can remove the span the supervisor never
 * watched from the call's recorded latency.
 */
interface ClosedPhase {
  start: number;
  end: number;
  /** The call's index in callLatencies. */
  latIdx: number;
}

/** Bounds the pending list for a tracker whose monitor never ticks (unit tests). */
const maxClosedSinceTick = 256;

const maxRecentFiles = 5;

/** The evidence cut of a tool's arguments, in UTF-8 bytes. */
const maxArgsEvidenceBytes = 240;

/** Go: time.Time.After with undefined = the zero time (earlier than any instant). */
function after(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined) return false;
  if (b === undefined) return true;
  return a > b;
}

function toDate(ms: number | undefined): Date | undefined {
  return ms === undefined ? undefined : new Date(ms);
}

/**
 * Tool names that run a sub-agent: Claude Code's Agent tool (its wire name
 * Task in some versions) and pi's subagent tool. Only such a call's rule-3
 * clock follows its inner activity.
 */
const subagentTools = new Set(['Agent', 'Task', PiSubagentTool]);

/** Implements Sink for one dispatch. */
export class Tracker implements Sink {
  readonly #now: () => Date;
  readonly #spawn: number;
  readonly #born: number;
  #begun = false;
  #meta: StepStarted | null = null;
  #startedAt: number;
  #thresh: Thresholds = {};

  #work = 0; // work-class signals seen
  #noise = 0; // non-work records seen (UI chatter etc.)
  #lastWork: number | undefined;
  #lastNoise: number | undefined;

  // model phase: waiting is true from waitingModel, once no tool is running,
  // until a tool starts or the turn ends; lastOutput moves on every output
  #waiting = false;
  #waitingSince: number | undefined;
  #lastOutput: number | undefined;
  // the COMPLETED model calls' durations (ms), in close order (polyforge#51)
  #callLatencies: number[] = [];

  #tools = new Map<string, Run>();

  // live progress (the watch face): how many tools ran, the last few files
  #toolCalls = 0;
  #recentFiles: string[] = [];

  // wait calls (wait.ts): counted and surfaced, never judged
  #waitCalls = 0;
  #waitSecs = 0;
  #waitPending: WaitCall[] = [];
  readonly #waitNotify = new WakeUp();

  #contextWindows: Map<string, number> | null = null;

  #turnEnded = false;
  #turnEndedAt: number | undefined;
  #turnErr = false;
  #turnErrText = '';
  #turnErrAt: number | undefined;

  // the phases closed since the previous observeTick
  #closedSinceTick: ClosedPhase[] = [];

  #lastError = '';
  #exit: ExitInfo | null = null;

  /** Go: newTracker(spawn, now); now null/absent = the real clock. */
  constructor(spawn: number, now?: (() => Date) | null) {
    this.#now = now ?? (() => new Date());
    this.#spawn = spawn;
    this.#born = this.#now().getTime();
    this.#startedAt = this.#born;
  }

  #clock(): number {
    return this.#now().getTime();
  }

  /** Go: Begin — attaches the dispatch metadata of step_started. */
  begin(f: StepStarted): void {
    this.#begun = true;
    this.#meta = { ...f, thresholds: { ...f.thresholds } };
    this.#thresh = { ...f.thresholds };
    this.#startedAt = f.startedAt === undefined ? this.#born : f.startedAt.getTime();
  }

  // --- Sink ---

  #workLocked(): void {
    this.#work++;
    this.#lastWork = this.#clock();
  }

  alive(): void {
    this.#workLocked();
  }

  noise(): void {
    this.#noise++;
    this.#lastNoise = this.#clock();
  }

  #closeModelLocked(now: number): void {
    if (this.#waiting) {
      this.#recordCallLocked(this.#waitingSince!, now); // waiting always carries its start
      this.#waiting = false;
    }
  }

  /**
   * Records one completed model call's latency and keeps it pending for this
   * tick's observation-gap correction.
   */
  #recordCallLocked(start: number, end: number): void {
    let d = end - start;
    if (d < 0) d = 0;
    this.#callLatencies.push(d);
    if (this.#closedSinceTick.length < maxClosedSinceTick) {
      this.#closedSinceTick.push({ start, end, latIdx: this.#callLatencies.length - 1 });
    }
  }

  /**
   * The model wait starts only once no tool is running: a tool result that
   * returns while another call of the same turn (a sub-agent) still runs is no
   * model wait — rule 3 judges that call — and the wait starts when the last
   * tool returns.
   */
  waitingModel(): void {
    const now = this.#clock();
    this.#workLocked();
    if (!this.#waiting && this.#tools.size === 0) {
      this.#waiting = true;
      this.#waitingSince = now;
    }
    // a new model call supersedes an earlier error: the harness went on
    this.#turnEnded = false;
    this.#turnErr = false;
    this.#turnErrText = '';
    this.#lastError = ''; // stale evidence of an earlier turn must not outlive it
  }

  modelOutput(kind: OutputKind): void {
    void kind;
    const now = this.#clock();
    this.#workLocked();
    this.#lastOutput = now;
    this.#turnErr = false; // the harness produced more output: it went on
    this.#lastError = '';
    if (!this.#waiting) {
      // output without a seen turn_start: still a model phase
      this.#waiting = true;
      this.#waitingSince = now;
    }
  }

  toolStart(id: string, name: string, args: string): void {
    const now = this.#clock();
    this.#workLocked();
    this.#closeModelLocked(now); // the reply is complete once a tool starts
    if (id === '') id = name;
    const { summary, path } = summarizeTool(name, args);
    let evidence = args;
    const raw = Buffer.from(args);
    if (raw.length > maxArgsEvidenceBytes) {
      evidence = byteText(raw.subarray(0, maxArgsEvidenceBytes)) + '...';
    }
    const run: Run = { id, name, args: evidence, summary, since: now, lastActive: undefined, waitCall: null };
    this.#tools.delete(id); // a restarted id is the newest start
    this.#tools.set(id, run);
    this.#toolCalls++;
    if (path !== '' && isFileWriteTool(name)) this.#noteFileLocked(path);
    const at = new Date(now);
    const sleep = detectWaitCall(id, name, summary, at);
    if (sleep !== null) {
      this.#noteWaitCallLocked(sleep);
    } else {
      const w = detectWaitBuiltinCall(id, name, summary, at);
      if (w !== null) run.waitCall = w; // its seconds are the call's measured time
    }
    this.#turnEnded = false;
    this.#turnErr = false;
  }

  /** Records a changed file path (most recent last, unique). */
  #noteFileLocked(path: string): void {
    const i = this.#recentFiles.indexOf(path);
    if (i >= 0) this.#recentFiles.splice(i, 1);
    this.#recentFiles.push(path);
    if (this.#recentFiles.length > maxRecentFiles) {
      this.#recentFiles = this.#recentFiles.slice(this.#recentFiles.length - maxRecentFiles);
    }
  }

  /** Counts one wait call and queues it for the taker. */
  #noteWaitCallLocked(w: WaitCall): void {
    this.#waitCalls++;
    this.#waitSecs += w.seconds;
    const call: WaitCall = { ...w, waitCalls: this.#waitCalls, waitSeconds: this.#waitSecs };
    if (this.#waitPending.length < maxPendingWaitCalls) this.#waitPending.push(call);
    this.#waitNotify.notify();
  }

  /**
   * Folds a run's wait-form candidate with the time the call has run until
   * now: a wait call when that exceeds WaitCallFloor. The candidate is
   * cleared, so a call is folded at most once.
   */
  #foldWaitFormLocked(run: Run, now: number): void {
    const w = run.waitCall;
    if (w === null) return;
    run.waitCall = null;
    const d = now - run.since;
    if (d <= WaitCallFloor) return;
    const secs = Math.min(durationSeconds(BigInt(Math.round(d * 1e6))), maxWaitSeconds);
    this.#noteWaitCallLocked({ ...w, seconds: Math.round(secs) });
  }

  /**
   * Go: FinishOpenWaitCalls — folds, oldest first, every wait-form call still
   * running (a dispatch that ends, or is killed, while blocked in `wait` never
   * reports its toolEnd) with the time it has run so far. A call folded here is
   * not folded again. Equal start instants fold in start order (Go: map
   * order, unspecified).
   */
  finishOpenWaitCalls(): void {
    const now = this.#clock();
    const open = [...this.#tools.values()].filter((r) => r.waitCall !== null);
    open.sort((a, b) => a.since - b.since);
    for (const run of open) this.#foldWaitFormLocked(run, now);
  }

  /** Go: `<-t.WaitCallNotify()` — true when a wait call was folded, false when signal aborted first. */
  waitCallNotified(signal?: AbortSignal): Promise<boolean> {
    return this.#waitNotify.wait(signal);
  }

  /** Go: TakeWaitCalls — the wait calls folded since the previous take, oldest first, each once. */
  takeWaitCalls(): WaitCall[] {
    const out = this.#waitPending;
    this.#waitPending = [];
    return out;
  }

  toolEnd(id: string, name: string): void {
    const now = this.#clock();
    this.#workLocked();
    if (id === '') id = name;
    const run = this.#tools.get(id);
    if (run !== undefined) {
      this.#foldWaitFormLocked(run, now);
      this.#tools.delete(id);
    }
  }

  /**
   * Life, and — when the running call id is a sub-agent call — the restart of
   * its rule-3 clock. Any other call, or an id no running call carries, is
   * life only: a plain tool is judged on its whole run.
   */
  toolActive(id: string): void {
    const now = this.#clock();
    this.#workLocked();
    const run = this.#tools.get(id);
    if (run !== undefined && subagentTools.has(run.name)) run.lastActive = now;
  }

  turnEnded(ok: boolean, errText: string): void {
    const now = this.#clock();
    this.#workLocked();
    this.#closeModelLocked(now);
    this.#turnEnded = true;
    this.#turnEndedAt = now;
    if (!ok) {
      this.#turnErr = true;
      this.#turnErrText = errText;
      this.#turnErrAt = now;
      if (errText !== '') this.#lastError = errText;
    }
  }

  errorSeen(text: string): void {
    this.#lastError = text;
  }

  /** The latest report per model is kept; an empty model or a non-positive window is ignored. */
  contextWindow(model: string, window: number): void {
    if (model === '' || window <= 0) return;
    if (this.#contextWindows === null) this.#contextWindows = new Map();
    this.#contextWindows.set(model, window);
  }

  processExit(info: ExitInfo): void {
    this.#exit = { ...info };
  }

  // --- supervisor ---

  /**
   * Go: ObserveTick — records one supervisor observation. shiftMs > 0 declares
   * an observation gap: every instant stamped at or before cutoff moves forward
   * by shiftMs (the span the supervisor did not watch), and the recorded
   * latency of each model call that straddles cutoff loses the same span. A
   * zero shift just closes the window. cutoff undefined = Go's zero time.
   */
  observeTick(cutoff: Date | undefined, shiftMs: number): void {
    if (shiftMs > 0) {
      const c = cutoff?.getTime();
      const at = (ts: number | undefined): number | undefined => (ts !== undefined && !after(ts, c) ? ts + shiftMs : ts);
      // Go shifts meta.StartedAt, which is zero (never shifted) until begin
      if (this.#begun) this.#startedAt = at(this.#startedAt)!;
      this.#waitingSince = at(this.#waitingSince);
      this.#lastOutput = at(this.#lastOutput);
      this.#turnEndedAt = at(this.#turnEndedAt);
      this.#turnErrAt = at(this.#turnErrAt);
      for (const run of this.#tools.values()) {
        run.since = at(run.since)!;
        run.lastActive = at(run.lastActive);
      }
      for (const p of this.#closedSinceTick) {
        if (after(p.start, c) || !after(p.end, c)) continue;
        if (p.latIdx < this.#callLatencies.length) {
          this.#callLatencies[p.latIdx] = Math.max(this.#callLatencies[p.latIdx]! - shiftMs, 0);
        }
      }
    }
    this.#closedSinceTick = [];
  }

  /** Go: Snapshot — reads the tracker (now is unused, kept for the Go signature). */
  snapshot(now: Date): Snapshot {
    void now;
    const m = this.#meta;
    const tools: ToolRun[] = [...this.#tools.values()]
      .sort((a, b) => a.since - b.since) // oldest first (stable: equal instants keep start order)
      .map((r) => ({ id: r.id, name: r.name, args: r.args, summary: r.summary, since: new Date(r.since), lastActive: toDate(r.lastActive) }));
    return {
      spawnN: this.#spawn,
      step: m?.step ?? '',
      model: m?.model ?? '',
      harness: m?.harness ?? '',
      pid: m?.pid ?? 0,

      startedAt: new Date(this.#begun ? this.#startedAt : this.#born),
      thresholds: { ...this.#thresh },
      begun: this.#begun,

      workSignals: this.#work,
      noiseCount: this.#noise,
      lastWork: toDate(this.#lastWork),
      lastNoise: toDate(this.#lastNoise),

      waiting: this.#waiting,
      waitingSince: toDate(this.#waitingSince),
      lastOutput: toDate(this.#lastOutput),
      modelCallLatenciesMs: [...this.#callLatencies],
      tools,

      turnEnded: this.#turnEnded,
      turnEndedAt: toDate(this.#turnEndedAt),
      turnError: this.#turnErr,
      turnErrText: this.#turnErrText,
      turnErrAt: toDate(this.#turnErrAt),

      toolCalls: this.#toolCalls,
      recentFiles: [...this.#recentFiles],

      waitCalls: this.#waitCalls,
      waitSeconds: this.#waitSecs,

      lastError: this.#lastError,
      exit: this.#exit === null ? null : { ...this.#exit },

      contextWindows: this.#contextWindows === null || this.#contextWindows.size === 0 ? null : new Map(this.#contextWindows),
    };
  }
}

/** Go: ToolRun.ClockStart — where rule 3's clock of this call starts: its start, or its sub-agent's newest inner record when later. */
export function clockStart(r: ToolRun): Date {
  if (r.lastActive !== undefined && r.lastActive.getTime() > r.since.getTime()) return r.lastActive;
  return r.since;
}

/** Go: Snapshot.StalestTool — the running tool whose rule-3 clock started first; null when none runs. */
export function stalestTool(s: Snapshot): ToolRun | null {
  if (s.tools.length === 0) return null;
  let best = s.tools[0]!;
  for (const r of s.tools.slice(1)) {
    if (clockStart(r).getTime() < clockStart(best).getTime()) best = r;
  }
  return best;
}

/** Go's json.Unmarshal into map[string]any: a JSON object, or null for anything else. */
function parseObject(args: string): Record<string, unknown> | null {
  if (args === '') return null;
  try {
    const v: unknown = JSON.parse(args);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Go: summarizeTool — the live-progress rendering of a tool call and the file path it names. */
export function summarizeTool(name: string, args: string): { summary: string; path: string } {
  const m = parseObject(args);
  const get = (k: string): unknown => (m !== null && Object.hasOwn(m, k) ? m[k] : undefined);
  const str = (...keys: string[]): string => {
    for (const k of keys) {
      const v = get(k);
      if (typeof v === 'string' && goTrimSpace(v) !== '') return goTrimSpace(v);
    }
    return '';
  };
  const path = str('path', 'file_path', 'filePath', 'file');
  const cmd = str('command', 'cmd');
  if (cmd !== '') return { summary: cmd, path };
  const argv = get('argv');
  if (Array.isArray(argv) && argv.length > 0) {
    const parts = argv.filter((a): a is string => typeof a === 'string');
    if (parts.length > 0) return { summary: parts.join(' '), path };
  }
  let key = path;
  if (key === '') key = str('pattern', 'query', 'url', 'glob');
  if (key === '') return { summary: name, path };
  return { summary: name + ' ' + key, path };
}

const fileWriteTools = new Set([
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'str_replace',
  'str_replace_editor',
  'apply_patch',
]);

/** Go: isFileWriteTool — whether a tool changes the file it names. */
export function isFileWriteTool(name: string): boolean {
  // Simple case folding maps dotted capital I to one character.
  return fileWriteTools.has(name.replaceAll('İ', 'i').toLowerCase());
}
