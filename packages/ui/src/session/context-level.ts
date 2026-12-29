import type { ContextUsage } from '@polyforge/contract';

export type ContextLevel = 'low' | 'mid' | 'high';

export function contextLevel(ratio: number | undefined): ContextLevel | undefined {
  if (ratio === undefined || !Number.isFinite(ratio)) return;
  return ratio < 0.7 ? 'low' : ratio <= 0.9 ? 'mid' : 'high';
}

export function nearlyFull({ usedTokens, contextWindow, stats }: ContextUsage = {}): boolean {
  const room = stats?.autoCompact || contextWindow;
  return usedTokens !== undefined && Boolean(room) && contextLevel(usedTokens / room!) === 'high';
}
