import { stripVTControlCharacters } from 'node:util';

export type Mask = readonly [RegExp, string];
export const urlCredentials: Mask = [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@'];

export function redactedTail(text: string, masks: readonly Mask[], paths: readonly (readonly [string | undefined, string])[] = [],
  { ansi = true } = {}): string {
  let out = ansi ? stripVTControlCharacters(text) : text;
  for (const [path, label] of paths) if (path && path.length > 1) out = out.replaceAll(path, label);
  for (const [pattern, replacement] of masks) out = out.replace(pattern, replacement);
  return out.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-40).join('\n').slice(-8000);
}

export function redactedDetail(text: string, paths: readonly [string | undefined, string][] = []): string {
  return redactedTail(text, npmMasks, paths, { ansi: false });
}
const npmMasks = [
  [/((?:_authToken|_auth|_password|authToken|token|password|secret)\s*[=:]\s*)\S+/gi, '$1***'], urlCredentials,
  [/\bnpm_[A-Za-z0-9]{16,}\b/g, 'npm_***'], [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
] as const;
