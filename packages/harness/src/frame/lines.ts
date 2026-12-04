// lines.ts — Go: internal/polyforge/runtime/spawn.go readBoundedLine, maxRecordLineBytes; V:
// apps/workstation/service/pi-extensions/common.ts LineSplitter (polyforge#286 dev.29 HX2, F12b).
//
// The harness stdout is one record per line. The reader keeps at most maxBytes bytes of one line's content (the
// station must not balloon on a hostile harness): a longer line is counted and skipped through its newline, and the
// reading goes on (Go). Bytes are counted, not UTF-16 units; a complete line is decoded as UTF-8 with its trailing
// carriage returns removed.

/** Go maxRecordLineBytes: the longest stdout line the engine keeps (4 MiB). */
export const MaxLineBytes = 4 << 20;

/** Splits a byte stream into bounded lines. */
export class LineReader {
  /** Lines dropped so far for exceeding the bound. */
  overlong = 0;

  constructor(maxBytes: number = MaxLineBytes) {
    void maxBytes;
    throw new Error('unimplemented: LineReader');
  }

  /** The complete lines chunk finishes, in order (an overlong one is counted in overlong instead). */
  push(chunk: Uint8Array): string[] {
    void chunk;
    throw new Error('unimplemented: LineReader.push');
  }

  /** The end of the stream: the unfinished last line, or null when there is none (or it was overlong). */
  end(): string | null {
    throw new Error('unimplemented: LineReader.end');
  }
}
