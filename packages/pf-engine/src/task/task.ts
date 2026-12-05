// task.ts — Go: internal/polyforge/task/task.go (polyforge#286 dev.29 E8, TS-SPLIT F21).
//
// The one-shot task agent's pure core: the states, the record and spec shapes (the task-reports document, Go's
// encoding/json bytes through the descriptors below), the fixed budgets, id minting and the list's bounded prompt
// and report lines. A task is spawned only by the station's own analysis queue (polyforge#72): `pf task spawn` and
// POST /task/spawn are gone (cut-list D10), so is the read-only tool profile with its `read_only_tools` /
// `synchronous` record keys (TS-SPLIT §9.1 E-4 — omitempty, so a reader rolled back to dev.29 sees false; a record
// that still carries them reads fine and is written back without them).
//
// Not ported (no caller left): ParseDuration/ParseTokens (the spawn verb and route, D10), Task.Summary and
// SummaryTailChars (the decision feed, D1), Task.Age (the CLI's list renders its own, C5).

import { randomBytes } from 'node:crypto';
import { durationString } from '@polyforge/pf-core/aihub';
import { go, protocol, type GoType } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';

/** A task's lifecycle state: running, or one of the four terminal states (distinct on every surface). */
export type State = 'running' | 'completed' | 'capped' | 'failed' | 'interrupted';

export const StateRunning = 'running' satisfies State;
export const StateCompleted = 'completed' satisfies State;
export const StateCapped = 'capped' satisfies State;
export const StateFailed = 'failed' satisfies State;
export const StateInterrupted = 'interrupted' satisfies State;

/** Go State.Terminal: whether s is one of the four terminal states. */
export function terminal(s: string): boolean {
  return s === StateCompleted || s === StateCapped || s === StateFailed || s === StateInterrupted;
}

/**
 * DefaultLimit: the task lane's concurrency bound per Host when [daemon] max_concurrent_tasks is unset — one
 * shared bound outside the job slots; a spawn beyond it is refused, nothing is queued.
 */
export const DefaultLimit = 2;
/** The budgets a spawn without its own gets (polyforge#74: 40 minutes; the token default IS the ceiling). */
export const DefaultMaxDurationMs = 40 * 60_000;
export const DefaultMaxTokens = 1_000_000;
/** The code-constant ceilings; a spawn above either is refused naming it. */
export const MaxDurationMs = 60 * 60_000;
export const MaxTokens = 1_000_000;
/** The captured assistant text a report keeps at most (bytes); bytes the cap drops mark the report truncated. */
export const ReportCapBytes = 2 << 20;
/** The report store keeps the newest RetentionMaxEntries and the last RetentionAgeMs; the excess goes oldest-first. */
export const RetentionMaxEntries = 50;
export const RetentionAgeMs = 7 * 24 * 60 * 60_000;

/** Go ValidateDuration: refuses a non-positive wall budget or one above the ceiling (PfError, no code; Go's text). */
export function validateDuration(ms: number): void {
  if (ms <= 0) throw new PfError('', `--max-duration must be positive (got ${goDuration(ms)})`);
  if (ms > MaxDurationMs) throw new PfError('', `--max-duration ${goDuration(ms)} is above the 60m ceiling`);
}

/** time.Duration.String() of a millisecond count (fractional milliseconds carry the nanoseconds). */
function goDuration(ms: number): string {
  return durationString(BigInt(Math.round(ms * 1e6)));
}

/** Go ValidateTokens: refuses a non-positive token budget or one above the ceiling (PfError, no code; Go's text). */
export function validateTokens(n: number): void {
  if (n <= 0) throw new PfError('', `--max-tokens must be positive (got ${n})`);
  if (n > MaxTokens) throw new PfError('', `--max-tokens ${n} is above the ${MaxTokens} ceiling`);
}

/** The task-id family prefix: `task_` + 16 lowercase hex characters. */
export const IDPrefix = 'task_';

/** Go NewID: a fresh task id. */
export function newID(): string {
  return IDPrefix + randomBytes(8).toString('hex');
}

/** Go ValidID: whether id has the `task_` + 16 lowercase hex shape. */
export function validID(id: string): boolean {
  return /^task_[0-9a-f]{16}$/.test(id);
}

/**
 * Go Spec: the facts fixed at spawn — the task-reports document's `spec` object (JSON names, Go's encoding).
 * max_duration_ns is nanoseconds (the JSON name states the unit, as Go's time.Duration encodes).
 */
export interface Spec {
  project: string;
  prompt?: string;
  /** the project's candidate list, resolved live at spawn; rotated in order inside the one shared budget */
  candidates?: string[] | null;
  max_duration_ns: number;
  max_tokens: number;
  /** the spawning caller's self-asserted user id (none: the station's own analysis queue spawns) */
  caller_id?: string;
  /** the spawn-time display-name snapshot of caller_id ("" reads as ReporterMachine) */
  reporter?: string;
  /** the work item a station-scheduled analysis task analyzes (polyforge#72); "" = an ordinary task */
  analysis_of?: string;
  /** how often a restarted station has re-queued this analysis (ruling 13's cap of 2) */
  analysis_retries?: number;
}
export const Spec: GoType<Spec> = go.struct('task.Spec', () => [
  go.field('project', go.string),
  go.field('prompt', go.string, 'omitempty'),
  go.field('candidates', go.slice(go.string), 'omitempty'),
  go.field('max_duration_ns', go.duration),
  go.field('max_tokens', go.int),
  go.field('caller_id', go.string, 'omitempty'),
  go.field('reporter', go.string, 'omitempty'),
  go.field('analysis_of', go.string, 'omitempty'),
  go.field('analysis_retries', go.int, 'omitempty'),
]);

/** The task list's reporter of every task whose caller did not resolve to a human member of its project. */
export const ReporterMachine = 'machine';

/** Go Attempt: one candidate the stuck detection ended (polyforge#72 AC9): the candidate, the rule's cause, the evidence. */
export interface Attempt {
  candidate?: string;
  cause?: string;
  evidence?: string;
}
export const Attempt: GoType<Attempt> = go.struct('task.Attempt', () => [
  go.field('candidate', go.string, 'omitempty'),
  go.field('cause', go.string, 'omitempty'),
  go.field('evidence', go.string, 'omitempty'),
]);

/**
 * Go Task: one task record — the task-reports/<id>.json document and the /task/list and /task/show body. Times are
 * Go time.Time text (RFC 3339, nanoseconds; Go never omits a zero time — `0001-01-01T00:00:00Z`); the durations are
 * nanoseconds. context is the running task's context-window usage: set while it runs, cleared at the terminal
 * transition, never persisted.
 */
export interface Task {
  id: string;
  spec: Spec;
  state: State;
  created_at: string;
  started_at?: string;
  ended_at?: string;
  candidate?: string;
  wall_consumed_ns: number;
  tokens_consumed: number;
  report?: string;
  truncated?: boolean;
  error?: string;
  attempts?: Attempt[] | null;
  context?: protocol.ContextUsage | null;
}
export const Task: GoType<Task> = go.struct('task.Task', () => [
  go.field('id', go.string),
  go.field('spec', Spec),
  go.field('state', go.string),
  go.field('created_at', go.time),
  go.field('started_at', go.time, 'omitempty'),
  go.field('ended_at', go.time, 'omitempty'),
  go.field('candidate', go.string, 'omitempty'),
  go.field('wall_consumed_ns', go.duration),
  go.field('tokens_consumed', go.int),
  go.field('report', go.string, 'omitempty'),
  go.field('truncated', go.bool, 'omitempty'),
  go.field('error', go.string, 'omitempty'),
  go.field('attempts', go.slice(Attempt), 'omitempty'),
  go.field('context', go.ptr(protocol.ContextUsage), 'omitempty'),
]);

/** Go Task.Clone: a deep copy, safe to hand out of the manager. */
export function cloneTask(t: Task): Task {
  // a record is plain JSON-shaped data: a structured clone shares nothing (Go Clone copied the candidates only; the
  // manager there never mutated the rest in place)
  return structuredClone(t);
}

/** Go unicode.IsSpace (strings.TrimSpace's set): Latin-1's six plus NEL and NBSP, and the other White_Space runes. */
const goSpace = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const goTrim = new RegExp(`^[${goSpace}]+|[${goSpace}]+$`, 'g');

/** Go strings.TrimSpace (no U+FEFF, unlike String#trim; NEL included). */
function goTrimSpace(s: string): string {
  return s.replace(goTrim, '');
}

/** Bounds promptSummary. */
export const PromptSummaryRunes = 120;

/** Go PromptSummary: the list's prompt label — the first non-empty trimmed line, ≤120 code points; "" for none. */
export function promptSummary(prompt: string): string {
  for (let line of prompt.split('\n')) {
    line = goTrimSpace(line);
    if (line === '') continue;
    const runes = [...line];
    if (runes.length > PromptSummaryRunes) line = goTrimSpace(runes.slice(0, PromptSummaryRunes).join(''));
    return line;
  }
  return '';
}

/** Bounds reportTail. */
export const ReportTailRunes = 200;

/** Go ReportTail: the list's one report line — the last non-empty trimmed line, "…" + its last 199 code points when longer than 200. */
export function reportTail(report: string): string {
  for (let rest = report; rest !== ''; ) {
    const i = rest.lastIndexOf('\n');
    const line = goTrimSpace(rest.slice(i + 1));
    if (line !== '') {
      const runes = [...line];
      if (runes.length <= ReportTailRunes) return line;
      return '…' + runes.slice(runes.length - (ReportTailRunes - 1)).join('');
    }
    if (i < 0) break;
    rest = rest.slice(0, i);
  }
  return '';
}
