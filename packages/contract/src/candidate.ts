// A model candidate `<harness>:<model>[:<effort>]`: pf's grammar (Go internal/common/harness ParseCandidate, the TS
// pf's packages/session/src/harness), read here once for pf, the host service and the page.
// conformance/tables/candidate-vectors.json pins every reading below, and the Go parse, to the same cases.
import { trimSpace } from './whitespace.ts';
import type { HarnessPicks, ModelRef } from './harness-options.ts';

export const piEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The closed harness set. */
export const candidateHarnesses = ['pi', 'claude', 'antigravity'] as const;
export type CandidateHarness = (typeof candidateHarnesses)[number];

/** The purposes a harness can serve; each table keyed by this must list every purpose. */
export type HarnessUse = 'interactive' | 'step' | 'butler' | 'task';

/** Static facts about one harness, keyed by the closed harness set. */
export type HarnessFacts = {
  readonly displayName: string;
  readonly pickerName: string;
  readonly command: string;
  readonly efforts: readonly string[];
  readonly effortFlag: string | null;
  readonly uses: Readonly<Record<HarnessUse, boolean>>;
  readonly install: 'npm' | 'agy' | 'external';
  /**
   * The harness's own account, signed in to on the host; false when it has none. `ownerOnly`: a paired phone neither
   * reads nor changes it. `several`: further ones can be added, and one of them all is in use. The page and the
   * station's routes read this; the host's account service reads its providers.
   */
  readonly account: false | { readonly signOut: boolean; readonly ownerOnly: boolean; readonly several: boolean };
  readonly model: { readonly requiresProvider: boolean; readonly effortTiming: 'runtime' | 'catalog' };
  readonly features: {
    readonly fork: boolean;
    readonly resume: boolean;
    readonly backgroundTasks: boolean;
    readonly subagents: boolean;
    readonly usage: boolean;
  };
};

const allUses: Readonly<Record<HarnessUse, boolean>> = { interactive: true, step: true, butler: true, task: true };
const baseFeatures = { fork: true, resume: true, backgroundTasks: true, subagents: true, usage: true } as const;

/** The one static table of harness facts. */
export const harnessFacts: Readonly<Record<CandidateHarness, HarnessFacts>> = {
  pi: {
    displayName: 'Pi', pickerName: 'pi', command: 'pi', efforts: piEfforts, effortFlag: '--thinking', uses: allUses,
    install: 'npm', account: false, model: { requiresProvider: true, effortTiming: 'runtime' }, features: baseFeatures,
  },
  claude: {
    displayName: 'Claude Code', pickerName: 'Claude Code', command: 'claude', efforts: claudeEfforts, effortFlag: '--effort', uses: allUses,
    install: 'npm', account: { signOut: true, ownerOnly: false, several: true }, model: { requiresProvider: false, effortTiming: 'catalog' }, features: baseFeatures,
  },
  antigravity: {
    displayName: 'Antigravity', pickerName: 'antigravity', command: 'agy', efforts: Object.freeze([]), effortFlag: null,
    uses: Object.freeze({ interactive: true, step: true, butler: true, task: false }),
    install: 'agy', account: Object.freeze({ signOut: true, ownerOnly: true, several: false }), model: Object.freeze({ requiresProvider: false, effortTiming: 'runtime' }),
    features: Object.freeze({ fork: false, resume: true, backgroundTasks: false, subagents: false, usage: true }),
  },
} satisfies Record<CandidateHarness, HarnessFacts>;

/** The closed harness set's effort lists, derived from {@link harnessFacts}. */
export const harnessEfforts: Readonly<Record<CandidateHarness, readonly string[]>> = {
  pi: harnessFacts.pi.efforts, claude: harnessFacts.claude.efforts, antigravity: harnessFacts.antigravity.efforts,
};

export const isCandidateHarness = (value: unknown): value is CandidateHarness =>
  typeof value === 'string' && (candidateHarnesses as readonly string[]).includes(value);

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

/**
 * One read candidate as a session's picks: its model, split into provider and ID where the harness requires a provider,
 * and its effort; undefined without a model ID.
 */
export function candidatePicksOf({ harness, model, effort }: { harness: CandidateHarness; model: string; effort: string }):
  { harness: CandidateHarness; requested: { model: ModelRef; effort?: string } } | undefined {
  const slash = harnessFacts[harness]?.model.requiresProvider ? model.indexOf('/') : -1;
  const id = model.slice(slash + 1);
  if (!id) return;
  return { harness, requested: { model: slash < 0 ? { id } : { provider: model.slice(0, slash), id }, ...(effort ? { effort } : {}) } };
}

export function candidatePicks(candidate: string): { harness: CandidateHarness; requested: HarnessPicks; model: string } | undefined {
  const read = readCandidate(candidate, { efforts: 'harness', strict: false });
  if (!read.ok) return;
  const picks = candidatePicksOf(read);
  return picks && { ...picks, model: read.model };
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
