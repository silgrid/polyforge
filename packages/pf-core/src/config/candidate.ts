// candidate.ts — the one model-candidate format `<harness>:<model>[:<effort>]`
// (Go: internal/common/harness/harness.go ParseCandidate/Normalize,
// polyforge#175/#176) — the part the config tables validate with. The harness
// is split off at the FIRST `:`; of the rest, only a LAST `:` segment that is
// an effort-set word is the effort. The engine's harness module may later own
// this; until then it lives with its config readers.

import { goQuote, trimSpace } from './go/text.ts';

export const Pi = 'pi';
export const Claude = 'claude';

/** The closed thinking-effort set. */
export const Efforts: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const harnessEfforts: Record<string, readonly string[]> = {
  [Pi]: Efforts,
  [Claude]: ['low', 'medium', 'high', 'xhigh', 'max'],
};

/** The refusal hint of an unprefixed candidate. */
export const PrefixHint = 'pi:… or claude:…';

export interface Candidate {
  harness: string;
  model: string;
  effort: string;
}

export function validHarness(name: string): boolean {
  return name === Pi || name === Claude;
}

export function validEffort(e: string): boolean {
  return Efforts.includes(e);
}

/** The canonical `<harness>:<model>[:<effort>]` form. */
export function candidateString(c: Candidate): string {
  return c.harness + ':' + c.model + (c.effort !== '' ? ':' + c.effort : '');
}

/** harness.ParseCandidate (throws the refusal, meant to be prefixed with its location). */
export function parseCandidate(s: string): Candidate {
  const raw = trimSpace(s);
  const colon = raw.indexOf(':');
  if (colon < 0) throw new Error(`${goQuote(raw)} needs a harness prefix (${PrefixHint})`);
  const h = trimSpace(raw.slice(0, colon));
  let m = trimSpace(raw.slice(colon + 1));
  if (!validHarness(h)) throw new Error(`${goQuote(raw)} has an unknown harness prefix ${goQuote(h)} (want ${PrefixHint})`);
  let effort = '';
  let i = m.lastIndexOf(':');
  if (i >= 0) {
    const e = trimSpace(m.slice(i + 1));
    if (validEffort(e)) {
      effort = e;
      m = trimSpace(m.slice(0, i));
    }
  }
  if (m === '') throw new Error(`${goQuote(raw)} names no model after the harness prefix (want ${PrefixHint})`);
  if (effort !== '') {
    i = m.lastIndexOf(':');
    if (i >= 0 && validEffort(trimSpace(m.slice(i + 1)))) {
      throw new Error(`${goQuote(raw)} names two efforts (${goQuote(trimSpace(m.slice(i + 1)))} and ${goQuote(effort)}); give one: <harness>:<model>[:<effort>]`);
    }
    if (!harnessEfforts[h]!.includes(effort)) {
      throw new Error(`${goQuote(raw)}: effort ${goQuote(effort)} is not accepted by ${h} (it accepts ${harnessEfforts[h]!.join('|')})`);
    }
  }
  return { harness: h, model: m, effort };
}

/** harness.Normalize: the canonical form, or the parse refusal. */
export function normalizeCandidate(s: string): string {
  return candidateString(parseCandidate(s));
}
