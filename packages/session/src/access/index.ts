// One authorization model for sessions (the workstation) and workflow steps (the engine). Everything here is pure: no
// process, no I/O.

export type {
  Harness,
  AccessHarness,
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
  ClaudeSessionCompiled,
  PiPolicyConfig,
  PiSessionContext,
  PiSessionCompiled,
  StepContext,
  ClaudeStepCompiled,
  PiStepPolicy,
  PiStepCompiled,
} from './types.ts';

export { allowAll, presets, presetIds } from './presets.ts';

export {
  autonomies,
  fileScopes,
  networks,
  actionClasses,
  accessKeys,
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

export { compileClaudeSession, compileClaudeStep, applyClaudeStep } from './claude.ts';

export {
  agyNetworkRefusal, agySessionRefusal, agyStepRefusal, agyToolClass, agyPermission, antigravityPolicy,
} from './antigravity.ts';

export { EnvStepAccess, piSessionTools, piReadOnlyTools, compilePiSession, compilePiStep } from './pi.ts';
