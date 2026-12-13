// packages/session/src/access — the unified authorization model's kernel and compilers (design: auth-model §1–§2, §4,
// appendix A).
//
// One authorization point (Access: autonomy × files × network × confirm/deny) for a session, the three-key
// StepAccess for a workflow step; the presets, the canonical form, the capability matrix and the pure compilers into
// each harness's arguments. Shared by the workstation (sessions) and the engine (steps). Everything here is pure: no
// process, no I/O, no entry point (the Pi policy and PF_STEP_ACCESS reach a process as an environment value, never as
// a route or a socket action).

export type {
  Harness,
  Autonomy,
  Files,
  Network,
  ActionClass,
  CommandAction,
  Action,
  Access,
  StepAccess,
  PresetId,
  Strength,
  ReasonCode,
  Capability,
  SessionCapabilities,
  CapabilityMatrix,
  AccessStrengths,
  Enforcement,
  ExpandedAction,
  ActionHit,
  ClaudePermissionMode,
  ClaudePermissionRules,
  ClaudeEcho,
  ClaudeSessionCompiled,
  PiPolicyConfig,
  PiSessionContext,
  PiSessionCompiled,
  StepContext,
  Degradation,
  ClaudeStepCompiled,
  PiStepPolicy,
  PiStepCompiled,
  StepCompiled,
  Relaxation,
  StepRelaxations,
  CompileClaudeSession,
  CompilePiSession,
  CompileStep,
} from './types.ts';

export { allowAll, presets, presetIds } from './presets.ts';

export {
  autonomies,
  fileScopes,
  networks,
  actionClasses,
  accessKeys,
  stepAccessKeys,
  type AccessErrorCode,
  AccessError,
  normalizeAction,
  canonicalActions,
  normalize,
  sameActions,
  sameAccess,
  presetOf,
} from './normalize.ts';

export { capabilities, enforcement } from './capabilities.ts';

export { actionsVersion, actionGlobs, expandAction, expandActions, commandSegments, matchCommand } from './actions.ts';

export { globMatches } from '../pi-extensions/policy/match.ts';

export { compileClaudeSession, claudeEchoMismatches, compileClaudeStep, applyClaudeStep } from './claude.ts';

export { EnvStepAccess, piSessionTools, piReadOnlyTools, compilePiSession, compilePiStep } from './pi.ts';

export { stepDefaults, compileStep, relaxations } from './step.ts';
