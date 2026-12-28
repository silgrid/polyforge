import { goShapeFits, type GoShape } from './gojson.ts';

export type Granularity = 'token' | 'message';

export type OutputKind = 'thinking' | 'text' | 'toolcall';

export interface ExitInfo {
  code: number;
  signal?: string;
  lastError?: string;
}

/** Every method must be cheap and non-blocking: it runs on the harness stdout reader. */
export interface Sink {
  alive(): void;
  noise(): void;
  waitingModel(): void;
  modelOutput(kind: OutputKind): void;
  toolStart(id: string, name: string, args: string): void;
  toolEnd(id: string, name: string): void;
  toolActive(id: string): void;
  turnEnded(ok: boolean, errText: string): void;
  errorSeen(text: string): void;
  processExit(info: ExitInfo): void;
  contextWindow(model: string, window: number): void;
}

export interface Translator {
  name(): string;
  granularity(): Granularity;
  feed(line: string): void;
  exit(info: ExitInfo): void;
}

export const GranularityToken: Granularity = 'token';
export const GranularityMessage: Granularity = 'message';
export const OutputThinking: OutputKind = 'thinking';
export const OutputText: OutputKind = 'text';
export const OutputToolCall: OutputKind = 'toolcall';
export const PiSubagentTool = 'Agent';

export function fedRecord<R extends { json: boolean; type: string; raw: unknown }>(rec: R | null, shape: GoShape, sink: Sink): R | null {
  if (rec === null) return null;
  if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, shape)) {
    sink.noise();
    return null;
  }
  return rec;
}
