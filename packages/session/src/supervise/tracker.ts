import { PiSubagentTool } from '../parse/index.ts';
import { byteText } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import type { StepStarted, Thresholds } from './contract.ts';
import type { ExitInfo, OutputKind, Sink } from '../parse/index.ts';

export { PiSubagentTool };

export interface ToolRun {
  id: string;
  name: string;
  args: string;
  summary: string;
  since: Date;
  lastActive?: Date;
}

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
  lastWork?: Date;
  lastNoise?: Date;

  waiting: boolean;
  waitingSince?: Date;
  lastOutput?: Date;
  modelCallLatenciesMs: number[];
  tools: ToolRun[];

  turnEnded: boolean;
  turnEndedAt?: Date;
  turnError: boolean;
  turnErrText: string;
  turnErrAt?: Date;

  lastError: string;
  exit: ExitInfo | null;
  externalActive?: boolean;

  contextWindows: Map<string, number> | null;
}

interface Run {
  id: string;
  name: string;
  args: string;
  summary: string;
  since: number;
  lastActive: number | undefined;
}

interface ClosedPhase {
  start: number;
  end: number;
  latIdx: number;
}

const maxClosedSinceTick = 256;

const maxArgsEvidenceBytes = 240;

function after(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined) return false;
  if (b === undefined) return true;
  return a > b;
}

function toDate(ms: number | undefined): Date | undefined {
  return ms === undefined ? undefined : new Date(ms);
}

const subagentTools = new Set([PiSubagentTool, 'Task']);

export class Tracker implements Sink {
  readonly #now: () => Date;
  readonly #spawn: number;
  readonly #born: number;
  #begun = false;
  #meta: StepStarted | null = null;
  #startedAt: number;
  #thresh: Thresholds = {};

  #work = 0;
  #noise = 0;
  #lastWork: number | undefined;
  #lastNoise: number | undefined;

  #waiting = false;
  #waitingSince: number | undefined;
  #lastOutput: number | undefined;
  #callLatencies: number[] = [];

  #tools = new Map<string, Run>();

  #contextWindows: Map<string, number> | null = null;

  #turnEnded = false;
  #turnEndedAt: number | undefined;
  #turnErr = false;
  #turnErrText = '';
  #turnErrAt: number | undefined;

  #closedSinceTick: ClosedPhase[] = [];

  #lastError = '';
  #exit: ExitInfo | null = null;
  #externalActive = false;
  #externalSince: number | undefined;

  constructor(spawn: number, now?: (() => Date) | null) {
    this.#now = now ?? (() => new Date());
    this.#spawn = spawn;
    this.#born = this.#now().getTime();
    this.#startedAt = this.#born;
  }

  #clock(): number {
    return this.#now().getTime();
  }

  begin(f: StepStarted): void {
    this.#begun = true;
    this.#meta = { ...f, thresholds: { ...f.thresholds } };
    this.#thresh = { ...f.thresholds };
    this.#startedAt = f.startedAt === undefined ? this.#born : f.startedAt.getTime();
  }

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
      this.#recordCallLocked(this.#waitingSince!, now);
      this.#waiting = false;
    }
  }

  #recordCallLocked(start: number, end: number): void {
    let d = end - start;
    if (d < 0) d = 0;
    this.#callLatencies.push(d);
    if (this.#closedSinceTick.length < maxClosedSinceTick) {
      this.#closedSinceTick.push({ start, end, latIdx: this.#callLatencies.length - 1 });
    }
  }

  waitingModel(): void {
    const now = this.#clock();
    this.#workLocked();
    if (!this.#waiting && this.#tools.size === 0) {
      this.#waiting = true;
      this.#waitingSince = now;
    }
    this.#turnEnded = false;
    this.#turnErr = false;
    this.#turnErrText = '';
    this.#lastError = ''; // Stale evidence of an earlier turn must not outlive it.
  }

  modelOutput(kind: OutputKind): void {
    void kind;
    const now = this.#clock();
    this.#workLocked();
    this.#lastOutput = now;
    this.#turnErr = false;
    this.#lastError = '';
    if (!this.#waiting) {
      this.#waiting = true;
      this.#waitingSince = now;
    }
  }

  toolStart(id: string, name: string, args: string): void {
    const now = this.#clock();
    this.#workLocked();
    this.#closeModelLocked(now);
    if (id === '') id = name;
    const summary = summarizeTool(name, args);
    let evidence = args;
    const raw = Buffer.from(args);
    if (raw.length > maxArgsEvidenceBytes) {
      evidence = byteText(raw.subarray(0, maxArgsEvidenceBytes)) + '...';
    }
    const run: Run = { id, name, args: evidence, summary, since: now, lastActive: undefined };
    this.#tools.delete(id);
    this.#tools.set(id, run);
    this.#turnEnded = false;
    this.#turnErr = false;
  }

  toolEnd(id: string, name: string): void {
    const now = this.#clock();
    this.#workLocked();
    if (id === '') id = name;
    this.#tools.delete(id);
  }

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

  contextWindow(model: string, window: number): void {
    if (model === '' || window <= 0) return;
    if (this.#contextWindows === null) this.#contextWindows = new Map();
    this.#contextWindows.set(model, window);
  }

  processExit(info: ExitInfo): void {
    this.#exit = { ...info };
  }

  externalActivity(active: boolean): void {
    const now = this.#clock();
    if (active) {
      if (!this.#externalActive) {
        this.#externalActive = true;
        this.#externalSince = now;
        this.#workLocked();
        this.#closeModelLocked(now);
      } else {
        this.#workLocked();
      }
      return;
    }
    if (!this.#externalActive) return;
    const extStart = this.#externalSince ?? now;
    this.#externalActive = false;
    this.#externalSince = undefined;
    this.#workLocked();
    const shift = (ts: number) => ts + Math.max(0, now - Math.max(ts, extStart));
    for (const run of this.#tools.values()) {
      run.since = shift(run.since);
      if (run.lastActive !== undefined) run.lastActive = shift(run.lastActive);
    }
    if (this.#tools.size > 0) {
      this.#closeModelLocked(now);
    } else if (!this.#turnEnded) {
      this.#waiting = true;
      this.#waitingSince = now;
      this.#lastOutput = now;
    }
  }

  observeTick(cutoff: Date | undefined, shiftMs: number): void {
    if (shiftMs > 0) {
      const c = cutoff?.getTime();
      const at = (ts: number | undefined): number | undefined => (ts !== undefined && !after(ts, c) ? ts + shiftMs : ts);
      if (this.#begun) this.#startedAt = at(this.#startedAt)!;
      this.#waitingSince = at(this.#waitingSince);
      this.#lastOutput = at(this.#lastOutput);
      this.#turnEndedAt = at(this.#turnEndedAt);
      this.#turnErrAt = at(this.#turnErrAt);
      this.#externalSince = at(this.#externalSince);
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

  snapshot(): Snapshot {
    const m = this.#meta;
    const tools: ToolRun[] = [...this.#tools.values()]
      .sort((a, b) => a.since - b.since)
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

      lastError: this.#lastError,
      exit: this.#exit === null ? null : { ...this.#exit },
      externalActive: this.#externalActive,

      contextWindows: this.#contextWindows === null || this.#contextWindows.size === 0 ? null : new Map(this.#contextWindows),
    };
  }
}

export function clockStart(r: ToolRun): Date {
  if (r.lastActive !== undefined && r.lastActive.getTime() > r.since.getTime()) return r.lastActive;
  return r.since;
}

export function stalestTool(s: Snapshot): ToolRun | null {
  if (s.tools.length === 0) return null;
  let best = s.tools[0]!;
  for (const r of s.tools.slice(1)) {
    if (clockStart(r).getTime() < clockStart(best).getTime()) best = r;
  }
  return best;
}

function parseObject(args: string): Record<string, unknown> | null {
  if (args === '') return null;
  try {
    const v: unknown = JSON.parse(args);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function summarizeTool(name: string, args: string): string {
  const m = parseObject(args);
  const get = (k: string): unknown => (m !== null && Object.hasOwn(m, k) ? m[k] : undefined);
  const str = (...keys: string[]): string => {
    for (const k of keys) {
      const v = get(k);
      if (typeof v === 'string' && trimSpace(v) !== '') return trimSpace(v);
    }
    return '';
  };
  const path = str('path', 'file_path', 'filePath', 'file');
  const cmd = str('command', 'cmd');
  if (cmd !== '') return cmd;
  const argv = get('argv');
  if (Array.isArray(argv) && argv.length > 0) {
    const parts = argv.filter((a): a is string => typeof a === 'string');
    if (parts.length > 0) return parts.join(' ');
  }
  let key = path;
  if (key === '') key = str('pattern', 'query', 'url', 'glob');
  if (key === '') return name;
  return name + ' ' + key;
}
