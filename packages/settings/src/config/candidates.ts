import { diagnosticString } from '@polyforge/kernel';
import { normalizeCandidate, parseCandidate, trimSpace } from '@polyforge/contract/host';

/** PlaceholderPrefix opens a placeholder model name (`<harness>:example-…`). */
export const PlaceholderPrefix = 'example-';

/** IsPlaceholder: whether a candidate names a placeholder model (an unparseable one does not). */
export function isPlaceholder(candidate: string): boolean {
  let model: string;
  try {
    model = parseCandidate(candidate).model;
  } catch {
    return false;
  }
  return model.startsWith(PlaceholderPrefix);
}
export function normalizeModels(list: readonly string[] | null): string[] {
  if (list === null || list.length === 0) throw new Error('models list is empty');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (trimSpace(m) === '') throw new Error('models list has an empty candidate');
    const c = normalizeCandidate(m);
    if (seen.has(c)) throw new Error(`models list repeats ${diagnosticString(c)}`);
    seen.add(c);
    out.push(c);
  }
  return out;
}
