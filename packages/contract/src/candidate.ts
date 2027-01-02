import { trimSpace } from './whitespace.ts';
import type { SignInWay } from './harness-account.ts';
import type { HarnessPicks, ModelRef } from './harness-options.ts';

export const piEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const codexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
/** Long and costly: for a session its user opens, not for a candidate, which steps and butlers run on. */
export const sessionEfforts = ['ultra', 'persistent'];

export const candidateHarnesses = ['pi', 'claude', 'antigravity', 'codex'] as const;
export type CandidateHarness = (typeof candidateHarnesses)[number];

export type HarnessUse = 'interactive' | 'step' | 'butler' | 'task';

export type HarnessFacts = {
  readonly displayName: string;
  readonly pickerName: string;
  readonly command: string;
  readonly efforts: readonly string[];
  readonly effortFlag: string | null;
  readonly uses: Readonly<Record<HarnessUse, boolean>>;
  readonly install: 'npm' | 'agy' | 'external';
  readonly account: false | { readonly signOut: boolean; readonly several: boolean; readonly ways?: readonly SignInWay[] };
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

export const harnessFacts: Readonly<Record<CandidateHarness, HarnessFacts>> = {
  pi: {
    displayName: 'Pi', pickerName: 'pi', command: 'pi', efforts: piEfforts, effortFlag: '--thinking', uses: allUses,
    install: 'npm', account: false, model: { requiresProvider: true, effortTiming: 'runtime' }, features: baseFeatures,
  },
  claude: {
    displayName: 'Claude Code', pickerName: 'Claude Code', command: 'claude', efforts: claudeEfforts, effortFlag: '--effort', uses: allUses,
    install: 'npm', account: { signOut: true, several: true }, model: { requiresProvider: false, effortTiming: 'catalog' }, features: baseFeatures,
  },
  antigravity: {
    displayName: 'Antigravity', pickerName: 'antigravity', command: 'agy', efforts: Object.freeze([]), effortFlag: null,
    uses: Object.freeze({ interactive: true, step: true, butler: true, task: false }),
    install: 'agy', account: Object.freeze({ signOut: true, several: true }), model: Object.freeze({ requiresProvider: false, effortTiming: 'runtime' }),
    features: Object.freeze({ fork: false, resume: true, backgroundTasks: false, subagents: false, usage: true }),
  },
  codex: {
    displayName: 'Codex', pickerName: 'Codex', command: 'codex', efforts: codexEfforts, effortFlag: null, uses: allUses,
    install: 'npm', account: { signOut: true, several: true, ways: ['link', 'code', 'key'] }, model: { requiresProvider: false, effortTiming: 'catalog' },
    features: { fork: true, resume: true, backgroundTasks: true, subagents: false, usage: true },
  },
} satisfies Record<CandidateHarness, HarnessFacts>;

export const harnessEfforts: Readonly<Record<CandidateHarness, readonly string[]>> = {
  pi: harnessFacts.pi.efforts, claude: harnessFacts.claude.efforts, antigravity: harnessFacts.antigravity.efforts,
  codex: harnessFacts.codex.efforts.filter(level => !sessionEfforts.includes(level)),
};

export const isCandidateHarness = (value: unknown): value is CandidateHarness =>
  typeof value === 'string' && (candidateHarnesses as readonly string[]).includes(value);

export const isEffort = (value: string): boolean => piEfforts.includes(value);

export type CandidateReading = { efforts?: 'closed-set' | 'harness'; strict?: boolean };

export type CandidateRefusal = 'no-prefix' | 'unknown-harness' | 'no-model' | 'two-efforts' | 'effort-not-accepted';

export type CandidateRead =
  | { ok: true; harness: CandidateHarness; model: string; effort: string }
  | { ok: false; refusal: CandidateRefusal; raw: string; harness: string; effort: string; other: string };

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

export const candidateString = (c: { harness: string; model: string; effort?: string }) =>
  `${c.harness}:${c.model}${c.effort ? `:${c.effort}` : ''}`;

export type StepAccessCheck = { readonly network?: string };

export function stepHarnessUnusable(harness: string, access?: StepAccessCheck): string | undefined {
  return harness === 'antigravity' && access?.network !== 'open' ? '这一步没开联网，Antigravity 用不了' : undefined;
}

function normalizedCandidateOf(candidate: string): { harness: CandidateHarness; normalized: string } | undefined {
  const pick = candidatePicks(candidate);
  if (!pick) return;
  const normalized = candidateString({ harness: pick.harness, model: pick.model, effort: pick.requested.effort });
  return { harness: pick.harness, normalized };
}

export function stepCandidateProblem(candidate: string, access?: StepAccessCheck): { reason: string; refusal: string } | undefined {
  const parsed = normalizedCandidateOf(candidate);
  if (!parsed) return;
  const reason = stepHarnessUnusable(parsed.harness, access);
  if (!reason) return;
  return {
    reason,
    refusal: `这一步没开联网，Antigravity 关不掉联网搜索，不能用 ${parsed.normalized}。在工作流里给这一步写 access: {network: open}，或换模型。`,
  };
}

export function stepChainRefusal(before: readonly string[], next: readonly string[], access?: StepAccessCheck): string | undefined {
  const existing = new Set<string>();
  for (const item of before) {
    const parsed = normalizedCandidateOf(item);
    if (parsed) existing.add(parsed.normalized);
  }
  for (let index = 0; index < next.length; index++) {
    const candidate = next[index]!;
    const problem = stepCandidateProblem(candidate, access);
    if (!problem) continue;
    const parsed = normalizedCandidateOf(candidate)!;
    if (index === 0 || !existing.has(parsed.normalized)) return problem.refusal;
  }
}

const modelId = /^[A-Za-z0-9][A-Za-z0-9._/@+:-]{0,199}$/;

export function isCandidateParts(value: unknown): value is { harness: CandidateHarness; model: string; effort?: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { harness, model, effort, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || !isCandidateHarness(harness) || typeof model !== 'string' || !modelId.test(model)) return false;
  if (effort !== undefined && typeof effort !== 'string') return false;
  const read = readCandidate(`${harness}:${model}${effort === undefined ? '' : `:${effort}`}`);
  return read.ok && read.model === model && read.effort === (effort ?? '');
}
