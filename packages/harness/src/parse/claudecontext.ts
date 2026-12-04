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

/**
 * The model a record reports (V reportModel): a printable label of at most 256 characters, and never claude's own
 * `<synthetic>` (a reply it made up itself, an API error say); undefined otherwise.
 */
export function claudeReportedModel(value: unknown): string | undefined {
  void value;
  throw new Error('unimplemented: claudeReportedModel');
}

/** The usage fold of one Claude session (V claude.ts:584-631). */
export class ClaudeContextUsage {
  /** The latest top-level request's tokens (input + cache creation + cache read + output); undefined until known. */
  usedTokens: number | undefined;
  /** The context window claude reported for the model in use; undefined until known. */
  contextWindow: number | undefined;
  /** The session's running totals; undefined until a result reports any. */
  totals: UsageTotals | undefined;

  constructor() {
    throw new Error('unimplemented: ClaudeContextUsage');
  }

  /**
   * A request's usage (V reportUsage): a stream_event message_start's / an assistant record's message.usage with
   * the message (its id keys the request), or a message_delta's usage without one (the grown output count). A report
   * that counts nothing leaves the context as it was.
   */
  reportUsage(usage: unknown, message?: unknown): void {
    void usage;
    void message;
    throw new Error('unimplemented: ClaudeContextUsage.reportUsage');
  }

  /** A result's modelUsage (V reportContextWindow): the window of `model`, or of the only model listed. */
  reportContextWindow(modelUsage: unknown, model: string | undefined): void {
    void modelUsage;
    void model;
    throw new Error('unimplemented: ClaudeContextUsage.reportContextWindow');
  }

  /** A result record's totals (V reportTotals): an errored result reporting zeros keeps the last totals. */
  reportTotals(result: Frame): void {
    void result;
    throw new Error('unimplemented: ClaudeContextUsage.reportTotals');
  }

  /** A get_context_usage reply's apiUsage (V receiveContextUsage): the latest request's final usage. */
  reportApiUsage(apiUsage: unknown): void {
    void apiUsage;
    throw new Error('unimplemented: ClaudeContextUsage.reportApiUsage');
  }
}
