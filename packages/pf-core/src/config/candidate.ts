// candidate.ts — the model-candidate format `<harness>:<model>[:<effort>]`
// the config tables validate with (Go: internal/common/harness ParseCandidate
// / Normalize). One implementation: lane B1's port in src/workflow, re-exported
// here so the config modules keep their import path.

export {
  Claude, Efforts, Pi, PrefixHint, candidateString, normalizeCandidate, parseCandidate, validEffort, validHarness, type Candidate,
} from '../workflow/candidate.ts';
