import { HOUR_MS } from '../words.ts';

export { HOUR_MS };
export const ZONE_MS = 20 * 60_000;
const SLOT_MS = 10 * 60_000;
const LANE_GAP_MS = 2 * 60_000;

export interface PlotFrame {
  left: number;
  right: number;
  top: number;
  bottom: number;
  wide: number;
  scale: { top: number; step: number };
  ticks: number[];
  y: (value: number) => number;
}

export interface TimeSpan {
  start: number;
  end: number;
}

export const round1 = (value: number) => Math.round(value * 10) / 10;

export function textWidth(text: string, size = 12): number {
  let wide = 0;
  for (const char of text) {
    wide += char.charCodeAt(0) > 255 ? 1 : 0.58;
  }
  return wide * size;
}

export function niceTop(max: number): { top: number; step: number } {
  if (max <= 4) return { top: 4, step: 2 };
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10]
    .map(factor => factor * power)
    .find(value => value >= raw && ((value >= 1 && value % 1 === 0) || value > 10))
    ?? Math.ceil(raw);
  return { top: Math.ceil(max / step) * step, step };
}

export function createFrame(
  width: number,
  height: number,
  max: number,
  format: (value: number) => string = String,
  padRight = 2,
): PlotFrame {
  const scale = niceTop(max);
  const topLabel = textWidth(format(scale.top));
  const prevLabel = textWidth(format(scale.top - scale.step));
  const left = Math.max(topLabel, prevLabel) + 10;
  const right = width - padRight;
  const top = 10;
  const bottom = height - 24;
  const ticks: number[] = [];
  for (let v = 0; v <= scale.top + 0.001; v += scale.step) {
    ticks.push(Math.round(v * 1000) / 1000);
  }
  const y = (value: number) => bottom - (value / scale.top) * (bottom - top);
  return { left, right, top, bottom, wide: right - left, scale, ticks, y };
}

export function roundedTopPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.min(radius, w / 2, h);
  const r1 = round1(r);
  const x0 = round1(x);
  const x1 = round1(x + w - r);
  const yBottom = round1(y + h);
  const yCurve = round1(y + r);
  return `M${x0} ${yBottom}V${yCurve}q0 ${-r1} ${r1} ${-r1}H${x1}q${r1} 0 ${r1} ${r1}V${yBottom}z`;
}

export function linePath(points: readonly [number, number][]): string {
  return points.length ? `M${points.map(([px, py]) => `${round1(px)} ${round1(py)}`).join('L')}` : '';
}

export function visibleBandIndices(labels: readonly string[], wide: number): number[] {
  const band = wide / labels.length;
  const widest = Math.max(...labels.map(label => textWidth(label))) + 6;
  const every = Math.max(1, Math.ceil(widest / band));
  return labels.map((_, i) => i).filter(i => (labels.length - 1 - i) % every === 0);
}

export function ceilToHour(ms: number): number {
  const d = new Date(ms);
  const floor = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime();
  return floor === ms ? ms : floor + HOUR_MS;
}

export function hourTicks(fromMs: number, toMs: number, everyHours: number): number[] {
  const out: number[] = [];
  for (let t = ceilToHour(fromMs); t <= toMs; t += HOUR_MS) {
    if (Math.round((toMs - t) / HOUR_MS) % everyHours === 0) {
      out.push(t);
    }
  }
  return out;
}

export function concurrencySteps(intervals: readonly TimeSpan[], from: number, to: number): [number, number][] {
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
  for (let slot = from; slot < to; slot += SLOT_MS) {
    let peak = active;
    while (cursor < marks.length && marks[cursor]![0] < slot + SLOT_MS) {
      active += marks[cursor]![1];
      peak = Math.max(peak, active);
      cursor++;
    }
    if (!out.length || out.at(-1)![1] !== peak) {
      out.push([slot, peak]);
    }
  }
  out.push([to, out.at(-1)?.[1] ?? 0]);
  return out;
}

export function packTimelineLanes<T extends TimeSpan>(runs: readonly T[]): { item: T; lane: number }[] {
  const laneEnds: number[] = [];
  return [...runs]
    .sort((a, b) => a.start - b.start)
    .map(item => {
      let lane = laneEnds.findIndex(end => end + LANE_GAP_MS <= item.start);
      if (lane < 0) {
        lane = laneEnds.length;
        laneEnds.push(item.end);
      } else {
        laneEnds[lane] = item.end;
      }
      return { item, lane };
    });
}
