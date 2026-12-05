// @polyforge/harness/access — the unified authorization model's kernel and compilers (polyforge#286 dev.31
// AUTH-CORE; design: inv/dev31/auth-model.md §1–§2, §4, appendix A).
//
// One authorization point (Access: autonomy × files × network × confirm/deny × enforce) for a session, the
// three-key StepAccess for a workflow step; the presets, the canonical form, the "stricter" order, the capability
// matrix and the pure compilers into each harness's arguments. Shared by the workstation (sessions) and the engine
// (steps). Everything here is pure: no process, no I/O, no entry point (the Pi policy and PF_STEP_ACCESS reach a
// process as an environment value, never as a route or a socket action).

export type {
  Harness,
  Autonomy,
  Files,
  Network,
  Enforce,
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
  Availability,
  AccessProblem,
  ExpandedAction,
  ActionHit,
  ClaudePermissionMode,
  ClaudePermissionRules,
  ClaudeRestrictedProfile,
  ClaudeEcho,
  ClaudeSessionCompiled,
  PiRestrictedProfile,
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
  LooserKey,
  LaneAccessSummary,
  CompileClaudeSession,
  CompilePiSession,
  CompileStep,
} from './types.ts';

export { allowAll, presets, presetIds } from './presets.ts';

export {
  autonomies,
  fileScopes,
  networks,
  enforces,
  actionClasses,
  accessKeys,
  stepAccessKeys,
  sessionOnlyKeys,
  type AccessErrorCode,
  AccessError,
  normalizeAction,
  canonicalActions,
  normalize,
  normalizeStep,
  sameActions,
  sameAccess,
  presetOf,
} from './normalize.ts';

export { atLeastAsStrict, stricter, meet, validate, layerStep, forUnattended } from './order.ts';

export { capabilities, available } from './capabilities.ts';

export { actionsVersion, actionGlobs, expandAction, expandActions, commandSegments, matchCommand } from './actions.ts';

export { globMatches } from './match.ts';

export { compileClaudeSession, claudeEchoMismatches, compileClaudeStep, applyClaudeStep } from './claude.ts';

export { EnvStepAccess, piSessionTools, piReadOnlyTools, compilePiSession, compilePiStep } from './pi.ts';

export { stepDefaults, compileStep, relaxations, summarizeLane } from './step.ts';
