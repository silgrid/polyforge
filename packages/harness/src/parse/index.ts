// @polyforge/harness/parse — Go: internal/polyforge/supervise/{claude,pi}.go, internal/polyforge/task/{usage,context}.go;
// V: apps/workstation/service/adapters/{claude,pi}.ts record reading (polyforge#286 dev.29 HX1, F12 parse half).
//
// The harness stdout parse shared by the station's engine and the workstation (cut-list O3: V's parser is the
// reference): decodeClaude / decodePi turn one line into one normalized record; the translators fold records into the
// supervise Sink signals (F11); StreamParser and ContextTracker are a task's usage and context folds; the
// ClaudeContextUsage fold is the workstation's context_usage source. Everything here is pure: no process, no I/O.

export {
  type Frame,
  type ClaudeBlock,
  type ClaudeStreamEvent,
  type ClaudeMessage,
  type ClaudeErrorField,
  type ClaudeRecord,
  decodeClaude,
  ClaudeTranslator,
  newClaude,
  claudeCanonicalError,
} from './claude.ts';

export { type PiMessage, type PiAssistantEvent, type PiRecord, decodePi, PiTranslator, newPi } from './pi.ts';

export { type UsageTotals, claudeReportedModel, ClaudeContextUsage } from './claudecontext.ts';

export { supportsUsage, StreamParser, newStreamParser } from './usage.ts';

export { type ContextFold, contextFoldHarness, contextEntry, ContextTracker, newContextTracker } from './context.ts';

export { GranularityToken, GranularityMessage, OutputThinking, OutputText, OutputToolCall, PiSubagentTool } from './supervise.ts';
export type { Granularity, OutputKind, ExitInfo, Sink, Translator } from './supervise.ts';
