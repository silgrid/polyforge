import { indent } from '@polyforge/contract/host';
import type { Writer } from '../kernel/flag.ts';

export interface Out {
  readonly json: boolean;
  readonly stdout: Writer;
}

/** Writes the payload under --json only. */
export function emit(o: Out, raw: Uint8Array | null): void {
  if (!o.json) return;
  if (raw && raw.length > 0) out(o, raw);
}
/** The payload under --json, else human(). */
export function finish(o: Out, raw: Uint8Array | null, human: () => void): void {
  emit(o, raw);
  if (!o.json) human();
}
export function finishLine(o: Out, raw: Uint8Array | null, text: string): void {
  finish(o, raw, () => o.stdout.write(text));
}
/** Only human output needs decoding; a refusal to render falls back to the original JSON when requested. */
export function finishRead<T>(o: Out, raw: Uint8Array | null, read: (source: string) => T, human: (value: T) => unknown, fallback = false): void {
  finish(o, raw, () => {
    let value: T;
    try {
      value = read(raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');
    } catch {
      if (fallback) printJSON(o.stdout, raw ?? new Uint8Array());
      return;
    }
    if (human(value ?? ({} as T)) === false && fallback) printJSON(o.stdout, raw ?? new Uint8Array());
  });
}

/** Data to stdout, a newline added when it does not end in one. */
export function out(o: Out, data: Uint8Array | string): void {
  o.stdout.write(data);
  const last = typeof data === 'string' ? data.charCodeAt(data.length - 1) : data[data.length - 1];
  if (data.length > 0 && last !== 0x0a) o.stdout.write('\n');
}
/** Indented by two spaces; raw as is when it is not JSON. */
export function printJSON(w: Writer, raw: Uint8Array | string): void {
  const text = typeof raw === 'string' ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  let pretty: string;
  try {
    pretty = indent(text, '', '  ');
  } catch {
    w.write(text + '\n');
    return;
  }
  w.write(pretty + '\n');
}
