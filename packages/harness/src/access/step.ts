// step.ts — the step compiler's entry, the relaxations against the built-in default and the lane summary
// (polyforge#286 dev.31 AUTH-CORE; auth-model §2.3, §4; OD-AM15, OD-WD10).
//
// The built-in default is today's step tool surface: files any, network off, no deny. An undeclared key keeps it; a
// declared key is tighter, the default, or looser — today only network open is looser. The summary rides with a
// published lane version (AIHub does not parse it) and drives the claim-time confirmation of looser keys.

import { compileClaudeStep } from './claude.ts';
import { canonicalActions } from './normalize.ts';
import { compilePiStep } from './pi.ts';
import type {
  CompileStep, Harness, LaneAccessSummary, LooserKey, Relaxation, StepAccess, StepCompiled, StepContext, StepRelaxations,
} from './types.ts';

/** The built-in step default (an undeclared key's value). */
export const stepDefaults: Required<StepAccess> = Object.freeze({ files: 'any', network: 'off', deny: Object.freeze([]) });

/**
 * A step's access → its harness's arguments. undefined (no layer declared access) and an all-default declaration
 * change nothing: today's argv and environment, byte for byte.
 */
export const compileStep: CompileStep = ((access: StepAccess | undefined, harness: Harness, ctx: StepContext): StepCompiled =>
  harness === 'claude' ? compileClaudeStep(access, ctx) : compilePiStep(access, ctx)) as CompileStep;

/** Each key of a step's access against the built-in default. */
export function relaxations(access: StepAccess | undefined): StepRelaxations {
  const files: Relaxation = access?.files === undefined || access.files === 'any' ? 'default' : 'tighter';
  const network: Relaxation = access?.network === 'open' ? 'looser' : 'default';
  const deny: Relaxation = (access?.deny?.length ?? 0) > 0 ? 'tighter' : 'default';
  return { files, network, deny };
}

/** A lane's steps (their layered access) → per step its access and relaxations, then every looser key. Stable JSON. */
export function summarizeLane(steps: readonly { readonly id: string; readonly access?: StepAccess }[]): LaneAccessSummary {
  const looser: LooserKey[] = [];
  const out = steps.map(({ id, access }) => {
    const r = relaxations(access);
    for (const key of ['files', 'network', 'deny'] as const) {
      if (r[key] === 'looser') looser.push({ step: id, key, value: String(access?.[key]) });
    }
    if (access === undefined) return { id, relaxations: r };
    const canonical: StepAccess = {
      ...(access.files !== undefined ? { files: access.files } : {}),
      ...(access.network !== undefined ? { network: access.network } : {}),
      ...(access.deny !== undefined ? { deny: canonicalActions(access.deny) } : {}),
    };
    return { id, access: canonical, relaxations: r };
  });
  return { version: 1, steps: out, looser };
}
