export type ChartTone =
  | 'c0' | 'c1' | 'c1-soft' | 'c2' | 'c3' | 'c4'
  | 'good' | 'bad' | 'low'
  | 'h0' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5';

const HARNESS_TONES: Record<string, ChartTone> = {
  claude: 'c1',
  codex: 'c2',
  pi: 'c3',
  antigravity: 'c4',
  agy: 'c4',
};

const CHART_VARS: Partial<Record<ChartTone, string>> = {
  c0: '--chart-0',
  c1: '--chart-1',
  c2: '--chart-2',
  c3: '--chart-3',
  c4: '--chart-4',
};

export const toneVar = (tone: ChartTone) => `var(${CHART_VARS[tone] ?? `--${tone}`})`;
export const harnessTone = (harness: string): ChartTone => HARNESS_TONES[harness] ?? 'c0';
