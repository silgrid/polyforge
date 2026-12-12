// A model candidate `<harness>:<model>[:<effort>]`: pf's grammar (Go internal/common/harness ParseCandidate, the TS
// pf's packages/session/src/harness), read here once for pf, the host service and the page.
// conformance/tables/candidate-vectors.json pins every reading below, and the Go parse, to the same cases.
import { claudeEfforts, piEfforts } from './harness-options.ts';

export type CandidateHarness = 'pi' | 'claude';

/** The closed harness set and the efforts each accepts; pi's list is the whole closed effort set. */
export const harnessEfforts: Readonly<Record<CandidateHarness, readonly string[]>> = { pi: piEfforts, claude: claudeEfforts };

export const isCandidateHarness = (value: unknown): value is CandidateHarness => value === 'pi' || value === 'claude';

/** A word of the closed effort set. */
export const isEffort = (value: string): boolean => piEfforts.includes(value);

/**
 * How a reader splits and judges a candidate. pf's own reading is the default: any word of the closed set ends the
 * model as its effort, and two efforts or one its harness does not accept are refused. `efforts: 'harness'` splits off
 * only the harness's own words (`claude:x:minimal` is the model `x:minimal`), as the butler picks a session's model;
 * `strict: false` refuses only a missing prefix, an unknown harness and an empty model.
 */
export type CandidateReading = { efforts?: 'closed-set' | 'harness'; strict?: boolean };

export type CandidateRefusal = 'no-prefix' | 'unknown-harness' | 'no-model' | 'two-efforts' | 'effort-not-accepted';

/**
 * One read candidate (`effort` '' when none is given), or why it is refused: `raw` is the trimmed input, `harness`
 * the prefix read, `effort` the trailing effort and `other` the second effort before it.
 */
export type CandidateRead =
  | { ok: true; harness: CandidateHarness; model: string; effort: string }
  | { ok: false; refusal: CandidateRefusal; raw: string; harness: string; effort: string; other: string };

// Go's unicode.IsSpace: U+0085 is a space and U+FEFF is not, unlike String.prototype.trim.
const goSpace = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
const trimSpace = (s: string) => s.replace(goSpace, '');

/** Reads one candidate; whitespace around the whole and around each part is ignored. */
export function readCandidate(s: string, { efforts = 'closed-set', strict = true }: CandidateReading = {}): CandidateRead {
  const raw = trimSpace(s);
  const refuse = (refusal: CandidateRefusal, harness = '', effort = '', other = ''): CandidateRead =>
    ({ ok: false, refusal, raw, harness, effort, other });
  const colon = raw.indexOf(':');
  if (colon < 0) return refuse('no-prefix');
  const harness = trimSpace(raw.slice(0, colon));
  if (!isCandidateHarness(harness)) return refuse('unknown-harness', harness);
  const words = efforts === 'harness' ? harnessEfforts[harness] : piEfforts;
  let model = trimSpace(raw.slice(colon + 1));
  let effort = '';
  let at = model.lastIndexOf(':');
  if (at >= 0 && words.includes(trimSpace(model.slice(at + 1)))) {
    effort = trimSpace(model.slice(at + 1));
    model = trimSpace(model.slice(0, at));
  }
  if (model === '') return refuse('no-model', harness);
  if (strict && effort !== '') {
    at = model.lastIndexOf(':');
    const other = at >= 0 ? trimSpace(model.slice(at + 1)) : '';
    if (isEffort(other)) return refuse('two-efforts', harness, effort, other);
    if (!harnessEfforts[harness].includes(effort)) return refuse('effort-not-accepted', harness, effort);
  }
  return { ok: true, harness, model, effort };
}

/** The canonical `<harness>:<model>[:<effort>]`. */
export const candidateString = (c: { harness: string; model: string; effort?: string }) =>
  `${c.harness}:${c.model}${c.effort ? `:${c.effort}` : ''}`;

/** A model ID the page may send as a candidate's model: no whitespace, no control character, not a flag. */
const modelId = /^[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}$/;

/**
 * A candidate the page sends as parts (`{ harness, model, effort? }`, nothing else): a model ID that pf reads back as
 * the same model, so it does not end in an effort word, and an effort of the harness's own.
 */
export function isCandidateParts(value: unknown): value is { harness: CandidateHarness; model: string; effort?: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { harness, model, effort, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || !isCandidateHarness(harness) || typeof model !== 'string' || !modelId.test(model)) return false;
  if (effort !== undefined && typeof effort !== 'string') return false;
  const read = readCandidate(`${harness}:${model}${effort === undefined ? '' : `:${effort}`}`);
  return read.ok && read.model === model && read.effort === (effort ?? '');
}
