// candidate.ts — the model-candidate format `<harness>:<model>[:<effort>]`
// the config tables validate with (Go: internal/common/harness ParseCandidate
// / Normalize), re-exported from src/workflow.

export {
  Claude, Efforts, Pi, PrefixHint, candidateString, normalizeCandidate, parseCandidate, validEffort, validHarness, type Candidate,
} from '../workflow/candidate.ts';
