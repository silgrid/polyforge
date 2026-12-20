import { isUtf8 } from 'node:buffer';
import { diagnosticEscapes } from './diagnostic-escapes.ts';

// Each invalid byte must survive a path round trip and produce its own JSON escape.
export function byteText(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (isUtf8(buf)) return buf.toString();
  return buf.toString('latin1').replace(/[\xc2-\xf4][\x80-\xbf]{1,3}|[\x80-\xff]/g, part => {
    const raw = Buffer.from(part, 'latin1');
    const width = raw[0]! < 0xe0 ? 2 : raw[0]! < 0xf0 ? 3 : 4;
    const valid = raw.length >= width && isUtf8(raw.subarray(0, width)) ? width : 0;
    return raw.toString('utf8', 0, valid) + [...raw.subarray(valid)].map(b => String.fromCharCode(0xdc00 + b)).join('');
  });
}

export function pathBytes(path: string): string | Buffer {
  if (!/[\udc80-\udcff]/u.test(path)) return path;
  return Buffer.concat(path.split(/([\udc80-\udcff])/u).map((s, i) =>
    i % 2 ? Buffer.from([s.charCodeAt(0) - 0xdc00]) : Buffer.from(s)));
}

const escapes: Record<string, string> = { '\x07': 'a', '\b': 'b', '\f': 'f', '\n': 'n', '\r': 'r', '\t': 't', '\v': 'v', '"': '"', '\\': '\\' };

export function diagnosticString(text: string): string {
  return '"' + text.replace(diagnosticEscapes, ch => {
    if (escapes[ch]) return '\\' + escapes[ch];
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xdc80 && cp <= 0xdcff) return '\\x' + (cp - 0xdc00).toString(16);
    if (cp >= 0xd800 && cp <= 0xdfff) return '\ufffd';
    if (cp <= 0x7f) return '\\x' + cp.toString(16).padStart(2, '0');
    return cp <= 0xffff ? '\\u' + cp.toString(16).padStart(4, '0') : '\\U' + cp.toString(16).padStart(8, '0');
  }) + '"';
}

/** strings.TrimRight(s, cutset) for an ASCII cutset. */
export function trimRightASCII(s: string, cutset: string): string {
  let end = s.length;
  while (end > 0 && cutset.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

/** One line of a server answer: a well-formed string without control characters, at most `max` long, trimmed. */
export function line(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed() || /[\x00-\x1f\x7f-\x9f]/.test(value)) return;
  return value.trim() || undefined;
}

/** The longest prefix of `value` in at most `maxBytes` of its UTF-8 encoding, without splitting a code point. */
export function utf8Prefix(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const bytes = Buffer.from(value, 'utf8');
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}
