// @polyforge/pf-core/harness — Go: internal/common/harness (polyforge#286 dev.29 D2b): the step harnesses a
// workflow step runs on and the one model-candidate format, the Claude Code session identity, the prohibited
// actions and the concise output-discipline rule. The candidate parse is lane B1's port (../workflow/candidate.ts),
// re-exported here under its B1 names; read this module as Go's package: `import * as harness from
// '@polyforge/pf-core/harness'`, then `harness.of(h)`, `harness.Pi`, `harness.parseCandidate(s)`.

export {
  Pi,
  Claude,
  validHarness,
  Efforts,
  validEffort,
  effortsOf,
  type Candidate,
  candidateString,
  PrefixHint,
  CandidateError,
  parseCandidate,
  normalizeCandidate,
} from '../workflow/candidate.ts';

export {
  of,
  effortArgs,
  newSessionID,
  validSessionID,
  claudeProjectDirName,
  locateClaudeSession,
  claudeSubagentFiles,
} from './harness.ts';

export { conciseRule } from './concise.ts';

export { stepProhibitedActions, taskProhibitedActions } from './prohibited.ts';
