import { goShapeFits, type GoShape } from './gojson.ts';

/**
 * How finely a harness reports model output. It drives the default silence
 * bound X (2.4): token-level harnesses emit output while the model thinks, so
 * a short bound is safe; message-level ones stay silent for the whole reply
 * and need a long one.
 */
export type Granularity = 'token' | 'message';

/** One piece of model output. */
export type OutputKind = 'thinking' | 'text' | 'toolcall';

/**
 * The process-exit signal: the exit code and the last error text the process
 * left behind (stderr tail), when known. An absent field is Go's zero value
 * ('').
 */
export interface ExitInfo {
  code: number;
  signal?: string;
  lastError?: string;
}

/**
 * Sink receives the standard signals. The Tracker implements it; tests use
 * recording sinks. Every method must be cheap and non-blocking: it runs on the
 * harness stdout reader.
 */
export interface Sink {
  /** A work-class record arrived. UI refreshes are NOT work (F15) and arrive through noise instead. */
  alive(): void;
  /** A non-work record (extension UI chatter, an echo, anything unclassified). It never counts as life. */
  noise(): void;
  /** A model call started; the model owes a reply. */
  waitingModel(): void;
  /** The model produced output. */
  modelOutput(kind: OutputKind): void;
  /** toolStart / toolEnd bracket one tool execution. */
  toolStart(id: string, name: string, args: string): void;
  toolEnd(id: string, name: string): void;
  /**
   * The running tool call id reported inner activity — a sub-agent working
   * inside it (Claude: a record whose parent_tool_use_id names the Agent call;
   * pi: the subagent tool's tool_execution_update). It is life, and it
   * restarts that call's rule-3 clock: a sub-agent call is judged on its
   * silence, not on its whole run.
   */
  toolActive(id: string): void;
  /** The agent turn ended, ok or with an error text. */
  turnEnded(ok: boolean, errText: string): void;
  /** Records the latest error text without ending the turn. */
  errorSeen(text: string): void;
  /** The process is gone. */
  processExit(info: ExitInfo): void;
  /**
   * The harness reported the context window of a model it used (claude's
   * `result.modelUsage[<model>].contextWindow`); window > 0.
   */
  contextWindow(model: string, window: number): void;
}

/** Translator folds one harness's native records into Sink signals. */
export interface Translator {
  /** The harness id ("pi"). */
  name(): string;
  /** The output granularity of the harness. */
  granularity(): Granularity;
  /** Consumes ONE native stdout record (one line, already decoded from UTF-8). */
  feed(line: string): void;
  /** Reports the process exit (code + last error text). */
  exit(info: ExitInfo): void;
}

export const GranularityToken: Granularity = 'token';
export const GranularityMessage: Granularity = 'message';
export const OutputThinking: OutputKind = 'thinking';
export const OutputText: OutputKind = 'text';
export const OutputToolCall: OutputKind = 'toolcall';
/** pi's subagent extension tool name (Go pi.go piSubagentTool): its updates are the sub-agent's inner activity. */
export const PiSubagentTool = 'subagent';

/**
 * The record a translator acts on: null for a line that decodes to none; null after sink.noise() for one Go's
 * json.Unmarshal into the record struct rejects (not JSON, no type, a field that does not fit shape).
 */
export function fedRecord<R extends { json: boolean; type: string; raw: unknown }>(rec: R | null, shape: GoShape, sink: Sink): R | null {
  if (rec === null) return null;
  if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, shape)) {
    sink.noise();
    return null;
  }
  return rec;
}
