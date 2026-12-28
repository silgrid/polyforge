/** An estimate from the text, not the provider's count. */

// A CJK character is about one token (GLM, DeepSeek, GPT-o200k); four others are about one.
const cjk = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;

export function estimateTokens(text: string): number {
  let wide = 0;
  let rest = 0;
  for (const ch of text) {
    if (cjk.test(ch)) wide++;
    else rest++;
  }
  return wide + rest / 4;
}

type Estimate = { text: string; tokens: number };

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/** Counts only what was added when `text` grew since `previous`. */
export function estimateUpdatedTokens(previous: Estimate | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);
  let tokens = previous.tokens;
  let from = previous.text.length;
  // A streamed delta can complete a surrogate pair that was counted as two non-CJK code points in the previous count.
  if (from > 0 && from < text.length && isHighSurrogate(previous.text.charCodeAt(from - 1)) && isLowSurrogate(text.charCodeAt(from))) {
    tokens -= 1 / 4;
    from--;
  }
  return tokens + estimateTokens(text.slice(from));
}

/** By any block key; each block is counted again only for what it added. */
export class TokenEstimate {
  private estimates = new Map<string, Estimate>();

  count(blocks: Readonly<Record<string, string>>): number {
    const next = new Map<string, Estimate>();
    let total = 0;
    for (const [index, text] of Object.entries(blocks)) {
      const tokens = estimateUpdatedTokens(this.estimates.get(index), text);
      next.set(index, { text, tokens });
      total += tokens;
    }
    this.estimates = next;
    return total;
  }
}

/**
 * Kept per reply outside the session view, because switching sessions remounts it, and a measurement started over would
 * divide every token streamed so far by the time since the remount.
 */
export type StreamRateStart = { at: number; tokens: number };

// A reply that finishes while its session is not shown is never looked up again; only the newest few are kept.
const maxTrackedReplies = 32;
const starts = new Map<string, StreamRateStart>();

/** The harness stamps its message when the request starts. */
export function streamRateKey(reply: { provider?: string; model?: string; timestamp?: number } | undefined): string | null {
  if (typeof reply?.timestamp !== 'number') return null;
  return `${reply.provider ?? ''}/${reply.model ?? ''}@${reply.timestamp}`;
}

export function streamRateStart(key: string | null, tokens: number, now: number): StreamRateStart {
  const known = key === null ? undefined : starts.get(key);
  if (known) return known;
  // Joining a reply already under way with no record (a page reload): the tokens already there took an unknown time,
  // so only later ones count.
  const start = { at: now, tokens };
  if (key !== null) {
    starts.set(key, start);
    if (starts.size > maxTrackedReplies) starts.delete(starts.keys().next().value!);
  }
  return start;
}

/** null until half a second has passed. */
export function streamTokensPerSecond(start: StreamRateStart, tokens: number, now: number): number | null {
  const elapsedSeconds = (now - start.at) / 1000;
  return elapsedSeconds > 0.5 ? (tokens - start.tokens) / elapsedSeconds : null;
}

export type RateTier = 'fast' | 'good' | 'fair' | 'slow';

export function rateTier(tokensPerSecond: number): RateTier {
  return tokensPerSecond >= 50 ? 'fast' : tokensPerSecond >= 30 ? 'good' : tokensPerSecond >= 15 ? 'fair' : 'slow';
}
