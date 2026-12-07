/**
 * The context use's colour band by its share of the window (used / window, uncapped): `low` under 70%, `mid` from 70%
 * to 90% with both ends, `high` over 90%; none when the share is unknown (the meter keeps its neutral colour).
 */
export type ContextLevel = 'low' | 'mid' | 'high';

export function contextLevel(ratio: number | undefined): ContextLevel | undefined {
  if (ratio === undefined || !Number.isFinite(ratio)) return;
  return ratio < 0.7 ? 'low' : ratio <= 0.9 ? 'mid' : 'high';
}
