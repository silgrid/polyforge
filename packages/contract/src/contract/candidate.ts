// candidate.ts — a model candidate `<harness>:<model>[:<effort>]`, read by @polyforge/contract's readCandidate (the
// one reading pf, the host service and the page share); this module gives pf's names and the Go refusal texts.

import { candidateHarnesses, candidateString, harnessEfforts, readCandidate, type CandidateHarness, type CandidateRead } from '../candidate.ts';
import { diagnosticString } from '@polyforge/kernel';

export { candidateString, type CandidateHarness };

/** The closed harness set. */
export const Pi = candidateHarnesses[0];
export const Claude = candidateHarnesses[1];
export const Antigravity = candidateHarnesses[2];

/** One parsed model candidate. */
export interface Candidate {
  harness: string;
  model: string;
  /** "" = none given */
  effort: string;
}

/** PrefixHint: the shape every refusal of an unprefixed candidate names. */
export const PrefixHint = candidateHarnesses.map(harness => `${harness}:…`).join(' or ');

/** A refused candidate: `.message` is the Go refusal's text. */
export class CandidateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateError';
  }
}

function refusalText(c: Extract<CandidateRead, { ok: false }>): string {
  const raw = diagnosticString(c.raw);
  switch (c.refusal) {
    case 'no-prefix': return `${raw} needs a harness prefix (${PrefixHint})`;
    case 'unknown-harness': return `${raw} has an unknown harness prefix ${diagnosticString(c.harness)} (want ${PrefixHint})`;
    case 'no-model': return `${raw} names no model after the harness prefix (want ${PrefixHint})`;
    case 'two-efforts': return `${raw} names two efforts (${diagnosticString(c.other)} and ${diagnosticString(c.effort)}); give one: <harness>:<model>[:<effort>]`;
    case 'effort-not-accepted':
      return `${raw}: effort ${diagnosticString(c.effort)} is not accepted by ${c.harness} (it accepts ${harnessEfforts[c.harness as CandidateHarness].join('|')})`;
  }
}

/**
 * ParseCandidate: one `<harness>:<model>[:<effort>]` candidate (whitespace around the whole and each part ignored);
 * throws a CandidateError with the Go refusal's text.
 */
export function parseCandidate(s: string): Candidate {
  const c = readCandidate(s);
  if (!c.ok) throw new CandidateError(refusalText(c));
  return { harness: c.harness, model: c.model, effort: c.effort };
}

/** Normalize: the canonical form of one candidate, or the ParseCandidate refusal (thrown). */
export function normalizeCandidate(s: string): string {
  return candidateString(parseCandidate(s));
}
