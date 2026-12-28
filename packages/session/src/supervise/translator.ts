// A new harness adds a Translator and nothing else changes: the supervisor only ever sees its signals.

import { GranularityMessage, type Granularity } from '../parse/index.ts';

export { GranularityToken, GranularityMessage, OutputThinking, OutputText, OutputToolCall } from '../parse/index.ts';

/** The default X, in ms. */
export function defaultSilence(g: Granularity): number {
  return g === GranularityMessage ? 30 * 60_000 : 10 * 60_000;
}
