// step.ts — the step compiler's entry and the relaxations against the built-in default (auth-model §2.3, §4).
//
// The built-in default is today's step tool surface: files any, network off, no deny. An undeclared key keeps it; a
// declared key is tighter, the default, or looser — today only network open is looser.

import { compileClaudeStep } from './claude.ts';
import { compilePiStep } from './pi.ts';
import type {
  CompileStep, Harness, Relaxation, StepAccess, StepCompiled, StepContext, StepRelaxations,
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
