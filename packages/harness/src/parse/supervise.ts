// supervise.ts — what the translators share with supervise (polyforge#286 dev.29 HX1; dev.30 M8: one copy).
//
// The F11 constants are spelled once, here: harness takes only TYPES from pf-engine (main-session ruling 12-04:
// pf-engine depends on harness at run time), so the values live in harness and @polyforge/pf-engine/supervise
// re-exports them. fedRecord is the translators' common first step for one stdout line.

import type { Granularity, OutputKind, Sink } from '@polyforge/pf-engine/supervise';
import { goShapeFits, type GoShape } from './gojson.ts';

export const GranularityToken: Granularity = 'token';
export const GranularityMessage: Granularity = 'message';
export const OutputThinking: OutputKind = 'thinking';
export const OutputText: OutputKind = 'text';
export const OutputToolCall: OutputKind = 'toolcall';
/** pi's subagent extension tool name (Go pi.go piSubagentTool): its updates are the sub-agent's inner activity. */
export const PiSubagentTool = 'subagent';

/**
 * The record a translator acts on: null for a line that decodes to none; null after sink.noise() for one Go's
 * json.Unmarshal into the record struct rejects (not JSON, no type, a field that does not fit shape).
 */
export function fedRecord<R extends { json: boolean; type: string; raw: unknown }>(rec: R | null, shape: GoShape, sink: Sink): R | null {
  if (rec === null) return null;
  if (!rec.json || rec.type === '' || !goShapeFits(rec.raw, shape)) {
    sink.noise();
    return null;
  }
  return rec;
}
