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
// is Go's unexported newTracker.

import type { StepStarted, Thresholds } from './contract.ts';
import type { ExitInfo, OutputKind, Sink } from './translator.ts';
import type { WaitCall } from './wait.ts';

/**
 * pi's subagent extension tool name (Go: pi.go piSubagentTool). It lives here
 * because the tracker's sub-agent set needs it and the harness package depends
 * on supervise, not the other way round; the pi translator imports it.
 */
export const PiSubagentTool = 'subagent';

/** One tool execution in flight. */
export interface ToolRun {
  id: string;
  name: string;
  /** The tool's arguments, cut for evidence text (240 UTF-8 bytes + "..."). */
  args: string;
  /** The human-readable command: the bash command line, or the tool name plus its key argument. */
  summary: string;
  since: Date;
  /** The newest inner record of the sub-agent running in this call (Sink.toolActive); null for none. */
  lastActive: Date | null;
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
  /** null = no work-class signal yet. */
  lastWork: Date | null;
  lastNoise: Date | null;

  waiting: boolean;
  waitingSince: Date | null;
  lastOutput: Date | null;
  /** The COMPLETED model calls' durations in close order (polyforge#51), ms. */
  modelCallLatenciesMs: number[];
  /** Running tools, oldest first. */
  tools: ToolRun[];

  turnEnded: boolean;
  turnEndedAt: Date | null;
  turnError: boolean;
  turnErrText: string;
  turnErrAt: Date | null;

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

/** Implements Sink for one dispatch. */
export class Tracker implements Sink {
  /** Go: newTracker(spawn, now); now null/absent = the real clock. */
  constructor(spawn: number, now?: (() => Date) | null) {
    void spawn;
    void now;
  }

  /** Go: Begin — attaches the dispatch metadata of step_started. */
  begin(f: StepStarted): void {
    void f;
    throw new Error('unimplemented: Tracker.begin');
  }

  // --- Sink ---

  alive(): void {
    throw new Error('unimplemented: Tracker.alive');
  }

  noise(): void {
    throw new Error('unimplemented: Tracker.noise');
  }

  waitingModel(): void {
    throw new Error('unimplemented: Tracker.waitingModel');
  }

  modelOutput(kind: OutputKind): void {
    void kind;
    throw new Error('unimplemented: Tracker.modelOutput');
  }

  toolStart(id: string, name: string, args: string): void {
    void id;
    void name;
    void args;
    throw new Error('unimplemented: Tracker.toolStart');
  }

  toolEnd(id: string, name: string): void {
    void id;
    void name;
    throw new Error('unimplemented: Tracker.toolEnd');
  }

  toolActive(id: string): void {
    void id;
    throw new Error('unimplemented: Tracker.toolActive');
  }

  turnEnded(ok: boolean, errText: string): void {
    void ok;
    void errText;
    throw new Error('unimplemented: Tracker.turnEnded');
  }

  errorSeen(text: string): void {
    void text;
    throw new Error('unimplemented: Tracker.errorSeen');
  }

  contextWindow(model: string, window: number): void {
    void model;
    void window;
    throw new Error('unimplemented: Tracker.contextWindow');
  }

  processExit(info: ExitInfo): void {
    void info;
    throw new Error('unimplemented: Tracker.processExit');
  }

  // --- wait calls ---

  /** Go: FinishOpenWaitCalls — folds, oldest first, every wait-form call still running. */
  finishOpenWaitCalls(): void {
    throw new Error('unimplemented: Tracker.finishOpenWaitCalls');
  }

  /** Go: `<-t.WaitCallNotify()` — true when a wait call was folded, false when signal aborted first. */
  waitCallNotified(signal?: AbortSignal): Promise<boolean> {
    void signal;
    throw new Error('unimplemented: Tracker.waitCallNotified');
  }

  /** Go: TakeWaitCalls — the wait calls folded since the previous take, oldest first, each once. */
  takeWaitCalls(): WaitCall[] {
    throw new Error('unimplemented: Tracker.takeWaitCalls');
  }

  // --- supervisor ---

  /**
   * Go: ObserveTick — records one supervisor observation. shiftMs > 0 declares
   * an observation gap: every instant at or before cutoff moves forward by
   * shiftMs and each model call straddling cutoff loses that span. cutoff null
   * = Go's zero time.
   */
  observeTick(cutoff: Date | null, shiftMs: number): void {
    void cutoff;
    void shiftMs;
    throw new Error('unimplemented: Tracker.observeTick');
  }

  /** Go: Snapshot — reads the tracker (now is unused, kept for the Go signature). */
  snapshot(now: Date): Snapshot {
    void now;
    throw new Error('unimplemented: Tracker.snapshot');
  }
}

/** Go: ToolRun.ClockStart — where rule 3's clock of this call starts. */
export function clockStart(r: ToolRun): Date {
  void r;
  throw new Error('unimplemented: clockStart');
}

/** Go: Snapshot.StalestTool — the running tool whose rule-3 clock started first; null when none runs. */
export function stalestTool(s: Snapshot): ToolRun | null {
  void s;
  throw new Error('unimplemented: stalestTool');
}

/** Go: summarizeTool — the live-progress rendering of a tool call and the file path it names. */
export function summarizeTool(name: string, args: string): { summary: string; path: string } {
  void name;
  void args;
  throw new Error('unimplemented: summarizeTool');
}

/** Go: isFileWriteTool — whether a tool changes the file it names. */
export function isFileWriteTool(name: string): boolean {
  void name;
  throw new Error('unimplemented: isFileWriteTool');
}
