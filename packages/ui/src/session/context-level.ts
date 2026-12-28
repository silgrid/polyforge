/** `ratio`: used / window, uncapped. Undefined when unknown: the meter keeps its neutral colour. */
export type ContextLevel = 'low' | 'mid' | 'high';

export function contextLevel(ratio: number | undefined): ContextLevel | undefined {
  if (ratio === undefined || !Number.isFinite(ratio)) return;
  return ratio < 0.7 ? 'low' : ratio <= 0.9 ? 'mid' : 'high';
}
