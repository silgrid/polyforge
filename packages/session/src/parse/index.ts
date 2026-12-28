// The harness stdout parse shared by the station's engine and the workstation. Pure: no process, no I/O.

export {
  type Frame,
  type ClaudeBlock,
  type ClaudeStreamEvent,
  type ClaudeMessage,
  type ClaudeErrorField,
  type ClaudeRecord,
  decodeClaude,
  ClaudeTranslator,
  claudeCanonicalError,
} from './claude.ts';

export { type PiMessage, type PiAssistantEvent, type PiRecord, decodePi, PiTranslator } from './pi.ts';

export {
  type AcpUpdate,
  type AcpPromptResult,
  type AcpUsageUpdate,
  type AcpTotals,
  type AcpTool,
  acpUpdateOf,
  acpContentText,
  acpPromptResult,
  acpUsageUpdate,
  acpResultUsage,
  acpCommands,
  acpTool,
  acpToolContent,
  AcpTranslator,
} from './acp.ts';

export { type UsageTotals, claudeReportedModel, ClaudeContextUsage } from './claudecontext.ts';

export { supportsUsage, StreamParser } from './usage.ts';
export { AgyTaskParser, AgyTaskTranslator, agyUsageTotal } from './agy-task.ts';

export { GranularityToken, GranularityMessage, OutputThinking, OutputText, OutputToolCall, PiSubagentTool } from './supervise.ts';
export type { Granularity, OutputKind, ExitInfo, Sink, Translator } from './supervise.ts';
