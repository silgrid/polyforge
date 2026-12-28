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

export function estimateUpdatedTokens(previous: Estimate | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);
  let tokens = previous.tokens;
  let from = previous.text.length;
  if (from > 0 && from < text.length && isHighSurrogate(previous.text.charCodeAt(from - 1)) && isLowSurrogate(text.charCodeAt(from))) {
    tokens -= 1 / 4;
    from--;
  }
  return tokens + estimateTokens(text.slice(from));
}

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

/** Outside the view: a remount would divide every token so far by the time since the remount. */
export type StreamRateStart = { at: number; tokens: number };

const maxTrackedReplies = 32;
const starts = new Map<string, StreamRateStart>();

export function streamRateKey(reply: { provider?: string; model?: string; timestamp?: number } | undefined): string | null {
  if (typeof reply?.timestamp !== 'number') return null;
  return `${reply.provider ?? ''}/${reply.model ?? ''}@${reply.timestamp}`;
}

export function streamRateStart(key: string | null, tokens: number, now: number): StreamRateStart {
  const known = key === null ? undefined : starts.get(key);
  if (known) return known;
  const start = { at: now, tokens };
  if (key !== null) {
    starts.set(key, start);
    if (starts.size > maxTrackedReplies) starts.delete(starts.keys().next().value!);
  }
  return start;
}

export function streamTokensPerSecond(start: StreamRateStart, tokens: number, now: number): number | null {
  const elapsedSeconds = (now - start.at) / 1000;
  return elapsedSeconds > 0.5 ? (tokens - start.tokens) / elapsedSeconds : null;
}

export type RateTier = 'fast' | 'good' | 'fair' | 'slow';

export function rateTier(tokensPerSecond: number): RateTier {
  return tokensPerSecond >= 50 ? 'fast' : tokensPerSecond >= 30 ? 'good' : tokensPerSecond >= 15 ? 'fair' : 'slow';
}
