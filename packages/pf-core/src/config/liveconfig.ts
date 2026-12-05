// liveconfig.ts — the reloadable settings of one Cell (Go:
// internal/polyforge/liveconfig/liveconfig.go). The engine reads them, a
// reload swaps them whole: the plan and the maps are never mutated in place,
// so a reader holding an old value keeps a consistent view. Go guarded the
// state with a RWMutex; the station runs it on one event loop, so plain
// fields suffice (a worker thread gets copies, never this object).
//
// Zero values mean "unset": the reader resolves the documented default.
// Durations are nanoseconds as bigint (time.Duration).

import { Plan } from './mapping.ts';
import { re2CompileError, re2ToRegExp } from './go/re2.ts';
import { goQuote } from '../gostd/text.ts';
import { DefaultLanguage } from './daemon.ts';
import { summarizeLane, type PolicyEntry, type SummarizeSettings } from './memorypolicy.ts';

const cloneList = (l: readonly string[] | null): string[] | null => (l === null ? null : [...l]);

/** compilePatterns: one pattern list (null = none); a pattern the parse let through but RE2 refuses is an error naming the key. */
function compilePatterns(key: string, pats: readonly string[] | null): RegExp[] | null {
  if (pats === null) return null;
  return pats.map((p) => {
    const err = re2CompileError(p);
    if (err !== null) throw new Error(`${key}: pattern ${goQuote(p)}: ${err}`);
    return re2ToRegExp(p);
  });
}

/** One Cell's reloadable configuration snapshot. */
export class LiveState {
  private mapping: Plan;
  private claudeBin: string;
  private stepTimeout: bigint;
  private stallWindow: bigint;
  private summarize: SummarizeSettings | null = null;
  private memoryPolicy: Map<string, Map<string, PolicyEntry>> | null = null;
  private agentLanguage = '';
  private agentLanguageFallback: (() => string) | null = null;
  private stepTiers: Map<string, string[]> | null = null;
  private transientRules: RegExp[] | null = null;
  private modelRules: RegExp[] | null = null;
  private slowMedian = 0n;
  private slowP90 = 0n;
  private askAutoReplyEnabled: boolean | null = null;
  private askAutoReplyTimeout = 0n;

  /** New: the startup values (a null mapping is an empty plan). */
  constructor(m: Plan | null, claudeBin: string, stepTimeout: bigint, stallWindow: bigint) {
    this.mapping = m ?? Plan.empty();
    this.claudeBin = claudeBin;
    this.stepTimeout = stepTimeout;
    this.stallWindow = stallWindow;
  }

  getMapping(): Plan { return this.mapping; }
  /** A reload's next-claim half (null = empty plan). */
  setMapping(m: Plan | null): void { this.mapping = m ?? Plan.empty(); }

  getClaudeBin(): string { return this.claudeBin; }
  setClaudeBin(v: string): void { this.claudeBin = v; }

  /** T (0 = the documented default). */
  getStepTimeout(): bigint { return this.stepTimeout; }
  setStepTimeout(v: bigint): void { this.stepTimeout = v; }

  /** N (0 = the documented default; negative disables the check). */
  getStallWindow(): bigint { return this.stallWindow; }
  setStallWindow(v: bigint): void { this.stallWindow = v; }

  /** The summarize lane's configuration (null models = the table is absent). */
  getSummarize(): { models: string[] | null; language: string; intervalSec: number } {
    return summarizeLane(this.summarize);
  }

  setSummarize(v: SummarizeSettings | null): void {
    this.summarize = v === null ? null : { ...v, models: [...v.models] };
  }

  /** One workspace path's declared memory_policy entries (a copy; null = none declared). */
  memoryPolicyOf(workspacePath: string): Map<string, PolicyEntry> | null {
    const src = this.memoryPolicy?.get(workspacePath);
    if (src === undefined) return null;
    const out = new Map<string, PolicyEntry>();
    for (const [k, e] of src) out.set(k, { record: cloneList(e.record), skip: cloneList(e.skip) });
    return out;
  }

  /** Swaps the whole memory_policy family (the caller hands over a freshly parsed map). */
  setMemoryPolicy(v: Map<string, Map<string, PolicyEntry>> | null): void { this.memoryPolicy = v; }

  /** The [step_tiers] catalog as a deep copy (null = no catalog). */
  getStepTiers(): Map<string, string[]> | null {
    if (this.stepTiers === null || this.stepTiers.size === 0) return null;
    const out = new Map<string, string[]>();
    for (const [tier, list] of this.stepTiers) out.set(tier, [...list]);
    return out;
  }

  setStepTiers(v: ReadonlyMap<string, readonly string[]> | null): void {
    if (v === null) {
      this.stepTiers = null;
      return;
    }
    const cp = new Map<string, string[]>();
    for (const [tier, list] of v) cp.set(tier, [...list]);
    this.stepTiers = cp;
  }

  /** The live agent language: this Cell's value, else the fallback's (default Cell), else "en". */
  getAgentLanguage(): string {
    if (this.agentLanguage !== '') return this.agentLanguage;
    if (this.agentLanguageFallback !== null) {
      const l = this.agentLanguageFallback();
      if (l !== '') return l;
    }
    return DefaultLanguage;
  }

  setAgentLanguage(v: string): void { this.agentLanguage = v; }
  /** An unset named Cell follows the default Cell's live language. */
  setAgentLanguageFallback(f: (() => string) | null): void { this.agentLanguageFallback = f; }

  /** Compiles and swaps the transient pattern list; an error changes nothing. */
  setTransientErrorPatterns(pats: readonly string[] | null): void {
    this.transientRules = compilePatterns('transient_error_patterns', pats);
  }

  setModelErrorPatterns(pats: readonly string[] | null): void {
    this.modelRules = compilePatterns('model_error_patterns', pats);
  }

  getTransientErrorRules(): RegExp[] | null { return this.transientRules === null ? null : [...this.transientRules]; }
  getModelErrorRules(): RegExp[] | null { return this.modelRules === null ? null : [...this.modelRules]; }

  getSlowModelMedianLatency(): bigint { return this.slowMedian; }
  setSlowModelMedianLatency(v: bigint): void { this.slowMedian = v; }
  getSlowModelP90Latency(): bigint { return this.slowP90; }
  setSlowModelP90Latency(v: bigint): void { this.slowP90 = v; }

  /** The automatic-reply switch (null = unset: on). */
  getAskAutoReplyEnabled(): boolean | null { return this.askAutoReplyEnabled; }
  setAskAutoReplyEnabled(v: boolean | null): void { this.askAutoReplyEnabled = v; }
  /** The automatic-reply timeout (0 = unset: the documented default). */
  getAskAutoReplyTimeout(): bigint { return this.askAutoReplyTimeout; }
  setAskAutoReplyTimeout(v: bigint): void { this.askAutoReplyTimeout = v; }
}
