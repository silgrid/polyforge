import { GranularityMessage, type Granularity } from '../parse/index.ts';

export { GranularityToken, GranularityMessage, OutputThinking, OutputText, OutputToolCall } from '../parse/index.ts';

export function defaultSilence(g: Granularity): number {
  return g === GranularityMessage ? 30 * 60_000 : 10 * 60_000;
}
