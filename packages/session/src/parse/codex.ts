import { GranularityToken } from './supervise.ts';
import type { ExitInfo, Granularity, Sink, Translator } from './supervise.ts';

export class CodexTranslator implements Translator {
  readonly #sink: Sink;

  constructor(sink: Sink) { this.#sink = sink; }

  name(): string { return 'codex'; }

  granularity(): Granularity { return GranularityToken; }

  feed(_line: string): void { this.#sink.noise(); }

  exit(info: ExitInfo): void { this.#sink.processExit(info); }
}
