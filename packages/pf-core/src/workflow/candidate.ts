// candidate.ts — a model candidate `<harness>:<model>[:<effort>]` (port of
// the parse half of internal/common/harness/harness.go, polyforge#286
// dev.29 B1): the lane loader's WFC-198 judge, and the one ParseCandidate
// the station's settings and work-item modules can import instead of their
// own copies (cut-list: settings-service.ts, work-items.ts,
// subagent-settings.ts).

import { goQuote } from '../yaml/goquote.ts';
import { trimSpace } from './gofs.ts';

/** The closed harness set. */
export const Pi = 'pi';
export const Claude = 'claude';

/** Valid: whether name is a harness of the closed set. */
export function validHarness(name: string): boolean {
  return name === Pi || name === Claude;
}

/** Efforts: the closed thinking-effort set (polyforge#176). */
export const Efforts: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const harnessEfforts: ReadonlyMap<string, readonly string[]> = new Map([
  [Pi, Efforts],
  [Claude, ['low', 'medium', 'high', 'xhigh', 'max']],
]);

/** ValidEffort: whether e is a word of the closed effort set. */
export function validEffort(e: string): boolean {
  return Efforts.includes(e);
}

/** EffortsOf: the effort levels harness h accepts (null outside the set). */
export function effortsOf(h: string): readonly string[] | null {
  return harnessEfforts.get(h) ?? null;
}

function accepts(h: string, e: string): boolean {
  return (harnessEfforts.get(h) ?? []).includes(e);
}

/** One parsed model candidate. */
export interface Candidate {
  harness: string;
  model: string;
  /** "" = none given */
  effort: string;
}

/** Candidate.String: the canonical `<harness>:<model>[:<effort>]`. */
export function candidateString(c: Candidate): string {
  return c.harness + ':' + c.model + (c.effort !== '' ? ':' + c.effort : '');
}

/** PrefixHint: the shape every refusal of an unprefixed candidate names. */
export const PrefixHint = 'pi:… or claude:…';

/** A refused candidate: `.message` is the Go refusal's text. */
export class CandidateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateError';
  }
}

/**
 * ParseCandidate: one `<harness>:<model>[:<effort>]` candidate (whitespace
 * around the whole and each part ignored); throws a CandidateError with the
 * Go refusal's text.
 */
export function parseCandidate(s: string): Candidate {
  const raw = trimSpace(s);
  const colon = raw.indexOf(':');
  if (colon < 0) throw new CandidateError(`${goQuote(raw)} needs a harness prefix (${PrefixHint})`);
  const h = trimSpace(raw.slice(0, colon));
  let m = trimSpace(raw.slice(colon + 1));
  if (!validHarness(h)) throw new CandidateError(`${goQuote(raw)} has an unknown harness prefix ${goQuote(h)} (want ${PrefixHint})`);
  let effort = '';
  let i = m.lastIndexOf(':');
  if (i >= 0) {
    const e = trimSpace(m.slice(i + 1));
    if (validEffort(e)) {
      effort = e;
      m = trimSpace(m.slice(0, i));
    }
  }
  if (m === '') throw new CandidateError(`${goQuote(raw)} names no model after the harness prefix (want ${PrefixHint})`);
  if (effort !== '') {
    i = m.lastIndexOf(':');
    if (i >= 0 && validEffort(trimSpace(m.slice(i + 1)))) {
      throw new CandidateError(`${goQuote(raw)} names two efforts (${goQuote(trimSpace(m.slice(i + 1)))} and ${goQuote(effort)}); give one: <harness>:<model>[:<effort>]`);
    }
    if (!accepts(h, effort)) {
      throw new CandidateError(`${goQuote(raw)}: effort ${goQuote(effort)} is not accepted by ${h} (it accepts ${(harnessEfforts.get(h) ?? []).join('|')})`);
    }
  }
  return { harness: h, model: m, effort };
}

/** Normalize: the canonical form of one candidate, or the ParseCandidate refusal (thrown). */
export function normalizeCandidate(s: string): string {
  return candidateString(parseCandidate(s));
}
