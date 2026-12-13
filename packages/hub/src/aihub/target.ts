import { byteText } from '@polyforge/kernel';

// Request signatures cover the unescaped bytes, not a re-encoded Unicode string.
export function pathBytes(path: string | Uint8Array): Buffer {
  const input = Buffer.from(path).toString('latin1');
  const bad = /%(?![\da-f]{2})/i.exec(input);
  if (bad) throw new Error(`invalid URL escape ${JSON.stringify(input.slice(bad.index, bad.index + 3))}`);
  return Buffer.from(input.replace(/%[\da-f]{2}/gi, hex => String.fromCharCode(parseInt(hex.slice(1), 16))), 'latin1');
}

function escapeBytes(input: string | Uint8Array, safe: RegExp): string {
  return Buffer.from(input).toString('latin1').replace(safe, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

export const segment = (text: string | Uint8Array) => escapeBytes(text, /[^a-zA-Z0-9_.~$&+:=@-]/g);
export const queryPart = (text: string) => escapeBytes(text, /[^a-zA-Z0-9_.~-]/g).replaceAll('%20', '+');
export function query(params: URLSearchParams): string {
  params.sort();
  return params.toString().replaceAll('*', '%2A').replaceAll('%7E', '~');
}

export function headerName(key: string): string {
  return key.toLowerCase().replace(/(^|-)[a-z]/g, s => s.toUpperCase());
}

export function target(text: string, base?: URL) {
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error('net/url: invalid control character in URL');
  const [resource, ...fragment] = text.split('#');
  if (fragment.length) pathBytes(fragment.join('#'));
  const q = resource!.indexOf('?');
  const path = q < 0 ? resource! : resource!.slice(0, q);
  const raw = pathBytes(path);
  // An already escaped path retains its spelling. A path needing escaping is encoded as a whole.
  const escaped = /[^\w.~!$&'()*+,;=:@%/\[\]-]/.test(path)
    ? escapeBytes(raw, /[^a-zA-Z0-9_.~$&+,/:;=@-]/g) : path;
  const suffix = q < 0 ? '' : resource!.slice(q);
  const url = new URL(escaped + suffix + (fragment.length ? '#' + fragment.join('#') : ''), base);
  // URL resolves dot segments and quotes apostrophes; the first hop must send the exact signed target.
  const pathname = base ? url.pathname : escaped.replace(/^[a-z]+:\/\/[^/]*/i, '') || '/';
  return Object.assign(url, { requestURI: pathname + (base && !path && q < 0 ? url.search : suffix) });
}

export const responseText = (data: Uint8Array) => byteText(data).toWellFormed();

export function waitDuration(ms: number): string {
  const ns = Math.round(ms * 1e6);
  if (ns === 0) return '0s';
  if (ns < 1000) return `${ns}ns`;
  if (ns < 1e6) return `${ns / 1000}µs`;
  if (ns < 1e9) return `${ns / 1e6}ms`;
  const h = Math.floor(ns / 3.6e12), m = Math.floor(ns / 6e10) % 60;
  return (h ? `${h}h` : '') + (h || m ? `${m}m` : '') + `${ns % 6e10 / 1e9}s`;
}
