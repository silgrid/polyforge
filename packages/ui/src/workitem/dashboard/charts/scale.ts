const FONT_SIZE = 12;
const HOUR_MS = 3_600_000;
const DEFAULT_SLOT_MS = 10 * 60_000;
const DEFAULT_LANE_GAP_MS = 2 * 60_000;

export interface ScaleSpec {
  top: number;
  step: number;
}

export interface PlotFrame {
  left: number;
  right: number;
  top: number;
  bottom: number;
  wide: number;
  scale: ScaleSpec;
  ticks: number[];
  y: (value: number) => number;
}

export interface FrameOptions {
  width: number;
  height: number;
  padRight?: number;
  axisFormat?: (value: number) => string;
}

export interface TimeSpan {
  start: number;
  end: number;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function textWidth(text: string, size: number = FONT_SIZE): number {
  let wide = 0;
  for (const char of text) {
    wide += char.charCodeAt(0) > 255 ? 1 : 0.58;
  }
  return wide * size;
}

export function niceTop(max: number): ScaleSpec {
  if (max <= 4) return { top: 4, step: 2 };
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const candidates = [1, 2, 2.5, 5, 10].map(factor => factor * power);
  const step = candidates.find(value => value >= raw && ((value >= 1 && value % 1 === 0) || value > 10))
    ?? Math.ceil(raw);
  return { top: Math.ceil(max / step) * step, step };
}

export function createFrame(options: FrameOptions, max: number): PlotFrame {
  const scale = niceTop(max);
  const fmt = options.axisFormat ?? String;
  const topLabel = textWidth(fmt(scale.top));
  const prevLabel = textWidth(fmt(scale.top - scale.step));
  const left = Math.max(topLabel, prevLabel) + 10;
  const right = Math.max(left + 10, options.width - (options.padRight ?? 2));
  const top = 10;
  const bottom = Math.max(top + 10, options.height - 24);
  const wide = right - left;
  const ticks: number[] = [];
  for (let value = 0; value <= scale.top + 0.001; value += scale.step) {
    ticks.push(Math.round(value * 1000) / 1000);
  }
  const y = (value: number) => bottom - (value / scale.top) * (bottom - top);
  return { left, right, top, bottom, wide, scale, ticks, y };
}

export function roundedTopPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h));
  const x0 = round1(x);
  const y0 = round1(y);
  const x1 = round1(x + w - r);
  const yBottom = round1(y + h);
  const yCurve = round1(y + r);
  const r1 = round1(r);
  return `M${x0} ${yBottom}V${yCurve}q0 ${-r1} ${r1} ${-r1}H${x1}q${r1} 0 ${r1} ${r1}V${yBottom}z`;
}

export function linePath(points: readonly [number, number][]): string {
  if (!points.length) return '';
  return `M${points.map(([px, py]) => `${round1(px)} ${round1(py)}`).join('L')}`;
}

export function visibleBandIndices(labels: readonly string[], wide: number): number[] {
  if (!labels.length || wide <= 0) return [];
  const band = wide / labels.length;
  const widest = Math.max(...labels.map(label => textWidth(label))) + 6;
  const every = Math.max(1, Math.ceil(widest / band));
  const indices: number[] = [];
  for (let i = 0; i < labels.length; i++) {
    if ((labels.length - 1 - i) % every === 0) indices.push(i);
  }
  return indices;
}

export function ceilToHour(ms: number): number {
  const date = new Date(ms);
  const floor = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), 0, 0, 0).getTime();
  return floor === ms ? ms : floor + HOUR_MS;
}

export function hourTicks(fromMs: number, toMs: number, everyHours: number): number[] {
  const step = Math.max(1, everyHours);
  const out: number[] = [];
  const first = ceilToHour(fromMs);
  for (let t = first; t <= toMs; t += HOUR_MS) {
    const hoursFromEnd = Math.round((toMs - t) / HOUR_MS);
    if (hoursFromEnd % step === 0) out.push(t);
  }
  return out;
}

export function concurrencySteps(
  intervals: readonly TimeSpan[],
  from: number,
  to: number,
  slotMs: number = DEFAULT_SLOT_MS,
): [number, number][] {
  if (to <= from) return [[from, 0]];
  const marks: [number, number][] = [];
  for (const item of intervals) {
    if (item.end <= from || item.start >= to) continue;
    marks.push([Math.max(from, item.start), 1]);
    if (item.end < to) marks.push([item.end, -1]);
  }
  marks.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  let active = 0;
  let cursor = 0;
  for (let slot = from; slot < to; slot += slotMs) {
    let peak = active;
    while (cursor < marks.length && marks[cursor]![0] < slot + slotMs) {
      active += marks[cursor]![1];
      peak = Math.max(peak, active);
      cursor++;
    }
    if (!out.length || out.at(-1)![1] !== peak) out.push([slot, peak]);
  }
  const lastCount = out.length ? out.at(-1)![1] : 0;
  out.push([to, lastCount]);
  return out;
}

export function packTimelineLanes<T extends TimeSpan>(
  runs: readonly T[],
  gapMs: number = DEFAULT_LANE_GAP_MS,
): { item: T; lane: number }[] {
  const sorted = [...runs].sort((a, b) => a.start - b.start);
  const laneEnds: number[] = [];
  return sorted.map(item => {
    let lane = laneEnds.findIndex(end => end + gapMs <= item.start);
    if (lane < 0) {
      lane = laneEnds.length;
      laneEnds.push(item.end);
    } else {
      laneEnds[lane] = item.end;
    }
    return { item, lane };
  });
}
