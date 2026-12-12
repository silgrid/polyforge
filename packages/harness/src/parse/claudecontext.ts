// claudecontext.ts — V: apps/workstation/service/adapters/claude.ts reportModel/reportUsage/reportContextWindow/
// reportTotals/receiveContextUsage (polyforge#286 dev.29 HX1, F12; cut-list M1 "V 已有 usage 与 context 统计").
//
// What a Claude session's context holds and what it spent, folded from its stdout records: the latest top-level
// request's input + both cache parts + reply (usedTokens), the window claude reports for the model in use, and the
// session's running totals (result.modelUsage, total_cost_usd). Pure: the adapter feeds the records, reads the fields
// and emits its own `context_usage` event.

import type { Frame } from './claude.ts';

/** The session's running totals (V UsageStats.totals). */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** total_cost_usd when positive. */
  cost?: number;
}

const isObject = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Frame => isObject(value) ? value : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const usageParts = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

/** V @polyforge/contract harness-options.ts label: a printable string of at most 256 characters that is not blank. */
function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

/**
 * The model a record reports (V reportModel): a printable label of at most 256 characters, and never claude's own
 * `<synthetic>` (a reply it made up itself, an API error say); undefined otherwise.
 */
export function claudeReportedModel(value: unknown): string | undefined {
  const reported = label(value);
  return reported === undefined || reported === '<synthetic>' ? undefined : reported;
}

/** The usage fold of one Claude session (V claude.ts:584-631). */
export class ClaudeContextUsage {
  /** The latest top-level request's tokens (input + cache creation + cache read + output); undefined until known. */
  usedTokens: number | undefined;
  /** The context window claude reported for the model in use; undefined until known. */
  contextWindow: number | undefined;
  /** The session's running totals; undefined until a result reports any. */
  totals: UsageTotals | undefined;
  // The latest top-level request's usage, keyed by its message id: its frames report the output count as it grows.
  #step: { id?: string; parts: Record<string, number> } = { parts: {} };

  constructor() {
    this.usedTokens = undefined;
    this.contextWindow = undefined;
    this.totals = undefined;
  }

  /**
   * A request's usage (V reportUsage): a stream_event message_start's / an assistant record's message.usage with
   * the message (its id keys the request), or a message_delta's usage without one (the grown output count). A report
   * that counts nothing leaves the context as it was.
   */
  reportUsage(usage: unknown, message?: unknown): void {
    const parts = record(usage);
    // A report that counts nothing (a reply Claude made up itself) leaves the context as it was.
    if (!usageParts.some(key => { const part = parts[key]; return count(part) && part > 0; })) return;
    if (message !== undefined) {
      const id = record(message).id;
      if (typeof id !== 'string' || !id || id !== this.#step.id) this.#step = { id: typeof id === 'string' && id ? id : undefined, parts: {} };
    }
    for (const key of usageParts) {
      const part = parts[key];
      if (count(part)) this.#step.parts[key] = key === 'output_tokens' ? Math.max(this.#step.parts[key] ?? 0, part) : part;
    }
    const counted = Object.values(this.#step.parts);
    if (counted.length) this.usedTokens = counted.reduce((sum, part) => sum + part, 0);
  }

  /** A result's modelUsage (V reportContextWindow): the window of `model`, or of the only model listed. */
  reportContextWindow(modelUsage: unknown, model: string | undefined): void {
    const models = record(modelUsage);
    const names = Object.keys(models);
    const entry = record(model && Object.hasOwn(models, model) ? models[model] : names.length === 1 ? models[names[0]!] : undefined);
    if (count(entry.contextWindow) && entry.contextWindow > 0) this.contextWindow = entry.contextWindow;
  }

  /** A result record's totals (V reportTotals): an errored result reporting zeros keeps the last totals. */
  reportTotals(result: Frame): void {
    const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const value of Object.values(record(result.modelUsage))) {
      const entry = record(value);
      const add = (part: unknown) => count(part) ? part : 0;
      sums.input += add(entry.inputTokens);
      sums.output += add(entry.outputTokens);
      sums.cacheRead += add(entry.cacheReadInputTokens);
      sums.cacheWrite += add(entry.cacheCreationInputTokens);
    }
    const cost = result.total_cost_usd;
    const priced = typeof cost === 'number' && Number.isFinite(cost) && cost > 0;
    if (!sums.input && !sums.output && !sums.cacheRead && !sums.cacheWrite && !priced) return;
    this.totals = { ...sums, ...(priced ? { cost } : {}) };
  }

  /** A get_context_usage reply's apiUsage (V receiveContextUsage): the latest request's final usage. */
  reportApiUsage(apiUsage: unknown): void {
    const api = usageParts.map(key => record(apiUsage)[key]).filter(count);
    if (api.length) this.usedTokens = api.reduce((sum, part) => sum + part, 0);
  }
}
