// The harness and work-item config must agree on candidate syntax and effort names.

export {
  type Candidate,
  candidateString,
  parseCandidate,
  normalizeCandidate,
} from '@polyforge/contract/host';

export { of, effortArgs } from './harness.ts';

export { conciseRule } from './concise.ts';

export { taskProhibitedActions } from './prohibited.ts';

export {
  antigravityId, agyCommand, antigravityFacts, antigravityDefaultMode, antigravityModes,
  AntigravitySystemPromptAppend, createAntigravityAdapter, createAntigravityRegistration,
  type AntigravityRegistration,
} from './antigravity.ts';
