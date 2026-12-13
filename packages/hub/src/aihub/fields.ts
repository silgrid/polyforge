import { GoRawJSON } from '@polyforge/kernel';

// Input is already valid JSON. Keep original member and array element spans:
// payloads can contain duplicate keys, escaped strings and numbers beyond JS precision.
export function* members(text: string): Generator<[string, string]> {
  let key: string | undefined, start = 0, depth = 0;
  const list = text.trimStart().startsWith('[');
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    if (depth === 0) start = index + 1;
    if (depth === 1) {
      if (!list && key === undefined && token.startsWith('"')) key = JSON.parse(token);
      else if (token === ':') start = index + 1;
      else if (token === ',' || token === '}' || token === ']') {
        const value = text.slice(start, index).trim();
        if (value) yield [key ?? '', value];
        start = index + 1;
        key = undefined;
      }
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
  }
}

export function rawObject(text: string): Record<string, GoRawJSON> | null {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Array.from(members(text), ([k, v]) => [k, new GoRawJSON(v)]));
}

export function objectFields(text: string): Record<string, string> {
  if (text === 'null') return {};
  if (!text.startsWith('{')) throw new Error('expected a JSON object');
  return Object.fromEntries(Array.from(members(text), ([k, v]) => [k.toLowerCase(), v]));
}

export function listValues(text: string | undefined): string[] | null {
  if (text === undefined || text === 'null') return null;
  if (!text.startsWith('[')) throw new Error('expected a JSON array');
  return Array.from(members(text), ([, v]) => v);
}
