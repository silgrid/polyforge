import { goShapeFits, type GoShape } from './gojson.ts';

/**
 * It drives the default silence bound: a token-level harness emits output while the model thinks, so a short bound is
 * safe; a message-level one stays silent for the whole reply and needs a long one.
 */
export type Granularity = 'token' | 'message';

export type OutputKind = 'thinking' | 'text' | 'toolcall';

/** `lastError`: the last error text the process left behind (its stderr tail). */
export interface ExitInfo {
  code: number;
  signal?: string;
  lastError?: string;
}

/** Every method must be cheap and non-blocking: it runs on the harness stdout reader. */
export interface Sink {
  /** A work-class record arrived; a UI refresh is not work and arrives through noise. */
  alive(): void;
  /** Extension UI chatter, an echo, anything unclassified: it never counts as life. */
  noise(): void;
  /** A model call started; the model owes a reply. */
  waitingModel(): void;
  modelOutput(kind: OutputKind): void;
  toolStart(id: string, name: string, args: string): void;
  toolEnd(id: string, name: string): void;
  /**
   * A sub-agent works inside the running tool call `id`. It is life, and it restarts that call's clock: a sub-agent call
   * is judged on its silence, not on its whole run.
   */
  toolActive(id: string): void;
  turnEnded(ok: boolean, errText: string): void;
  /** Does not end the turn. */
  errorSeen(text: string): void;
  processExit(info: ExitInfo): void;
  /** A model it used (claude's `result.modelUsage[<model>].contextWindow`); window > 0. */
  contextWindow(model: string, window: number): void;
}

export interface Translator {
  name(): string;
  granularity(): Granularity;
  /** One line, already decoded from UTF-8. */
  feed(line: string): void;
  exit(info: ExitInfo): void;
}

export const GranularityToken: Granularity = 'token';
export const GranularityMessage: Granularity = 'message';
export const OutputThinking: OutputKind = 'thinking';
export const OutputText: OutputKind = 'text';
export const OutputToolCall: OutputKind = 'toolcall';
/** Pi's sub-agent tool, as its extension names it: its updates are the sub-agent's inner activity. */
export const PiSubagentTool = 'Agent';

/** null for a line that decodes to none, and after sink.noise() for one that is not JSON, has no type or does not fit `shape`. */
export function fedRecord<R extends { json: boolean; type: string; raw: unknown }>(rec: R | null, shape: GoShape, sink: Sink): R | null {
  if (rec === null) return null;
  if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, shape)) {
    sink.noise();
    return null;
  }
  return rec;
}
