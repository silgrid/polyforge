// supervise.ts — the F11 constants the translators emit, spelled here (polyforge#286 dev.29 HX1). Internal: not
// exported from @polyforge/harness/parse.
//
// harness takes only TYPES from pf-engine (main-session ruling 12-04: pf-engine depends on harness at run time), so
// supervise's GranularityToken, Output* and PiSubagentTool are not imported as values. Each is bound to supervise's
// own declaration through `typeof import(...)`: PiSubagentTool is a literal there, so tsc rejects any other value;
// Granularity* and Output* are declared with their union type, so tsc checks membership only and
// test/parse/supervise-constants.test.ts pins the exact values against supervise's at run time.

type Supervise = typeof import('@polyforge/pf-engine/supervise');

export const GranularityToken: Supervise['GranularityToken'] = 'token';
export const OutputThinking: Supervise['OutputThinking'] = 'thinking';
export const OutputText: Supervise['OutputText'] = 'text';
export const OutputToolCall: Supervise['OutputToolCall'] = 'toolcall';
/** The subagent extension's tool name (Go pi.go piSubagentTool): its updates are the sub-agent's inner activity. */
export const PiSubagentTool: Supervise['PiSubagentTool'] = 'subagent';
