export type ChartTone =
  | 'c0' | 'c1' | 'c1-soft' | 'c2' | 'c3' | 'c4'
  | 'good' | 'bad' | 'low'
  | 'h0' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5';

export const HARNESS_TONES: Record<string, ChartTone> = {
  claude: 'c1',
  codex: 'c2',
  pi: 'c3',
  antigravity: 'c4',
  agy: 'c4',
};

export function toneVar(tone: ChartTone): string {
  return `var(--${tone})`;
}

export function harnessTone(harness: string): ChartTone {
  return HARNESS_TONES[harness] ?? 'c0';
}
