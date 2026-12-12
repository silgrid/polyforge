// translator.ts — Go: internal/polyforge/supervise/translator.go (polyforge#286 dev.29 D3c).
//
// The harness translator seam (v2-converge 2.5). Every harness gets one
// Translator that folds its native stdout records into the standard signals
// below; the supervisor only ever sees those signals. This is also the plug-in
// point for "per-step harness selection": a new harness adds a Translator,
// nothing else changes. The translators themselves (Go claude.go, pi.go) live
// in the harness package (HX1); this file is only the seam.
//
// Durations are milliseconds (number), per the dev.29 coding conventions.

import { GranularityMessage, type Granularity } from '@polyforge/harness/parse';

export { GranularityToken, GranularityMessage, OutputThinking, OutputText, OutputToolCall } from '@polyforge/harness/parse';

/**
 * The default X for a granularity (2.4), in ms: 10 minutes for token-level
 * harnesses, 30 for message-level ones.
 */
export function defaultSilence(g: Granularity): number {
  return g === GranularityMessage ? 30 * 60_000 : 10 * 60_000;
}
