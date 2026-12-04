// lines.ts — Go: internal/polyforge/runtime/spawn.go readBoundedLine, maxRecordLineBytes; V:
// apps/workstation/service/pi-extensions/common.ts LineSplitter (polyforge#286 dev.29 HX2, F12b).
//
// The harness stdout is one record per line. The reader keeps at most maxBytes bytes of one line's content (the
// station must not balloon on a hostile harness): a longer line is counted and skipped through its newline, and the
// reading goes on (Go). Bytes are counted, not UTF-16 units; a complete line is decoded as UTF-8 with its trailing
// carriage returns removed.
//
// Go's bound, exactly: a line ending in a newline is overlong when its content — without the newline and one
// carriage return before it — exceeds maxBytes; the unfinished last line at EOF when all its bytes do.

/** Go maxRecordLineBytes: the longest stdout line the engine keeps (4 MiB). */
export const MaxLineBytes = 4 << 20;

const LF = 0x0a;
const CR = 0x0d;

/** Splits a byte stream into bounded lines. */
export class LineReader {
  /** Lines dropped so far for exceeding the bound. */
  overlong = 0;
  readonly #max: number;
  #parts: Buffer[] = [];
  #size = 0;
  // The line passed max + 1 bytes: overlong whatever ends it, so its bytes are no longer kept.
  #dropping = false;

  constructor(maxBytes: number = MaxLineBytes) {
    this.#max = maxBytes;
  }

  /** The complete lines chunk finishes, in order (an overlong one is counted in overlong instead). */
  push(chunk: Uint8Array): string[] {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const lines: string[] = [];
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(LF, start);
      const end = nl < 0 ? buf.length : nl;
      this.#take(buf.subarray(start, end));
      if (nl < 0) break;
      const line = this.#finish(true);
      if (line !== null) lines.push(line);
      start = nl + 1;
    }
    return lines;
  }

  /** The end of the stream: the unfinished last line, or null when there is none (or it was overlong). */
  end(): string | null {
    if (this.#size === 0 && !this.#dropping) return null;
    return this.#finish(false);
  }

  #take(piece: Buffer): void {
    if (piece.length === 0) return;
    this.#size += piece.length;
    if (this.#dropping) return;
    if (this.#size > this.#max + 1) {
      this.#dropping = true;
      this.#parts = [];
      return;
    }
    this.#parts.push(Buffer.from(piece)); // a copy: the chunk's memory is the stream's
  }

  #finish(newline: boolean): string | null {
    const dropping = this.#dropping;
    const parts = this.#parts;
    this.#parts = [];
    this.#size = 0;
    this.#dropping = false;
    if (dropping) {
      this.overlong++;
      return null;
    }
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    let content = bytes.length;
    if (newline && content > 0 && bytes[content - 1] === CR) content--;
    if (content > this.#max) {
      this.overlong++;
      return null;
    }
    let cut = bytes.length;
    while (cut > 0 && bytes[cut - 1] === CR) cut--;
    return bytes.toString('utf8', 0, cut);
  }
}
