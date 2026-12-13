import { indent } from '@polyforge/contract/host';
import type { Writer } from '../kernel/flag.ts';

/** The output side of an invocation (a CliContext satisfies it). */
export interface Out {
  readonly json: boolean;
  readonly stdout: Writer;
}

/** Go ctx.emit: the payload under --json only (a newline added when missing). */
export function emit(o: Out, raw: Uint8Array | null): void {
  if (!o.json) return;
  if (raw && raw.length > 0) out(o, raw);
}
/** Go ctx.finish: --json → emit(raw); else human(). */
export function finish(o: Out, raw: Uint8Array | null, human: () => void): void {
  emit(o, raw);
  if (!o.json) human();
}
/** Go ctx.finishLine: finish with one human line (text written as given). */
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

/** Go ctx.Out: data to stdout, a newline added when it does not end in one. */
export function out(o: Out, data: Uint8Array | string): void {
  o.stdout.write(data);
  const last = typeof data === 'string' ? data.charCodeAt(data.length - 1) : data[data.length - 1];
  if (data.length > 0 && last !== 0x0a) o.stdout.write('\n');
}
/** Go printJSON: json.Indent(raw, "", "  ") + "\n"; raw as is + "\n" when it is not JSON. */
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
