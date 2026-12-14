// The harness and work-item config must agree on candidate syntax and effort names.

export {
  Pi,
  Claude,
  validHarness,
  Efforts,
  validEffort,
  type Candidate,
  candidateString,
  PrefixHint,
  CandidateError,
  parseCandidate,
  normalizeCandidate,
} from '@polyforge/contract/host';

export { of, effortArgs } from './harness.ts';

export { conciseRule } from './concise.ts';

export { taskProhibitedActions } from './prohibited.ts';
