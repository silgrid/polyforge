import { randomBytes } from 'node:crypto';
import { elapsed } from '../record-time.ts';
import { trimSpace } from '@polyforge/contract/host';
import { go, protocol, type GoType } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';

export type State = 'running' | 'completed' | 'capped' | 'failed' | 'interrupted';

export const StateRunning = 'running' satisfies State;
export const StateCompleted = 'completed' satisfies State;
export const StateCapped = 'capped' satisfies State;
export const StateFailed = 'failed' satisfies State;
export const StateInterrupted = 'interrupted' satisfies State;

export function terminal(s: string): boolean {
  return s === StateCompleted || s === StateCapped || s === StateFailed || s === StateInterrupted;
}

export const DefaultLimit = 2;
export const DefaultMaxDurationMs = 40 * 60_000;
export const DefaultMaxTokens = 1_000_000;
export const MaxDurationMs = 60 * 60_000;
export const MaxTokens = 1_000_000;
export const ReportCapBytes = 2 << 20;
export const RetentionMaxEntries = 50;
export const RetentionAgeMs = 7 * 24 * 60 * 60_000;

export function validateDuration(ms: number): void {
  if (ms <= 0) throw new PfError('', `--max-duration must be positive (got ${elapsed(BigInt(Math.round(ms * 1e6)))})`);
  if (ms > MaxDurationMs) throw new PfError('', `--max-duration ${elapsed(BigInt(Math.round(ms * 1e6)))} is above the 60m ceiling`);
}

export function validateTokens(n: number): void {
  if (n <= 0) throw new PfError('', `--max-tokens must be positive (got ${n})`);
  if (n > MaxTokens) throw new PfError('', `--max-tokens ${n} is above the ${MaxTokens} ceiling`);
}

export const IDPrefix = 'task_';

export function newID(): string {
  return IDPrefix + randomBytes(8).toString('hex');
}

export function validID(id: string): boolean {
  return /^task_[0-9a-f]{16}$/.test(id);
}

export interface Spec {
  project: string;
  prompt?: string;
  candidates?: string[] | null;
  max_duration_ns: number;
  max_tokens: number;
  caller_id?: string;
  reporter?: string;
  title?: string;
}
export const Spec: GoType<Spec> = go.struct('task.Spec', () => [
  go.field('project', go.string),
  go.field('prompt', go.string, 'omitempty'),
  go.field('candidates', go.slice(go.string), 'omitempty'),
  go.field('max_duration_ns', go.duration),
  go.field('max_tokens', go.int),
  go.field('caller_id', go.string, 'omitempty'),
  go.field('reporter', go.string, 'omitempty'),
  go.field('title', go.string, 'omitempty'),
]);

export const ReporterMachine = 'machine';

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

/** Times are RFC 3339 with nanoseconds, a zero one `0001-01-01T00:00:00Z`; durations are nanoseconds. */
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

export function cloneTask(t: Task): Task {
  return structuredClone(t);
}

export const PromptSummaryRunes = 120;

export function promptSummary(prompt: string): string {
  for (let line of prompt.split('\n')) {
    line = trimSpace(line);
    if (line === '') continue;
    const runes = [...line];
    if (runes.length > PromptSummaryRunes) line = trimSpace(runes.slice(0, PromptSummaryRunes).join(''));
    return line;
  }
  return '';
}

export const ReportTailRunes = 200;

export function reportTail(report: string): string {
  for (let rest = report; rest !== ''; ) {
    const i = rest.lastIndexOf('\n');
    const line = trimSpace(rest.slice(i + 1));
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
