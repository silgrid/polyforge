export type DagDirection = 'LR' | 'TB';
export type DagPoint = { x: number; y: number };
export type DagRect = { x: number; y: number; width: number; height: number };
export type DagNodeSize = { width: number; height: number };

export type DagLabel = {
  text: string;
  x: number;
  y: number;
  box: DagRect;
  anchor: 'middle' | 'start' | 'end';
};

export type Segment = { a: DagPoint; b: DagPoint };

export type LabelAvoidance = {
  obstacles: readonly DagRect[];
  segments: readonly Segment[];
  placed: readonly DagRect[];
};

export function rectsOverlap(a: DagRect, b: DagRect, margin = 0): boolean {
  return a.x - margin < b.x + b.width
    && a.x + a.width + margin > b.x
    && a.y - margin < b.y + b.height
    && a.y + a.height + margin > b.y;
}

export function segmentIntersectsRect(a: DagPoint, b: DagPoint, rect: DagRect, margin = 0): boolean {
  const minX = rect.x - margin;
  const maxX = rect.x + rect.width + margin;
  const minY = rect.y - margin;
  const maxY = rect.y + rect.height + margin;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const checks: [number, number][] = [
    [-dx, a.x - minX],
    [dx, maxX - a.x],
    [-dy, a.y - minY],
    [dy, maxY - a.y],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return t0 <= t1;
}

export function estimateTextWidth(text: string, fontSize = 11, mono = false): number {
  let width = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) > 255) {
      width += fontSize * 1.18;
    } else {
      width += fontSize * (mono ? 0.72 : 0.7);
    }
  }
  return Math.ceil(width + 12);
}

export function wrapIdentifier(text: string, maxChars = 20): string[] {
  if (text.length <= maxChars) return [text];
  const lines: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars);
    const dash = slice.lastIndexOf('-');
    const cut = dash >= Math.floor(maxChars / 3) ? dash + 1 : maxChars;
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) lines.push(rest);
  return lines;
}

export function makeLabelBox(text: string, cx: number, cy: number): DagLabel {
  const width = estimateTextWidth(text, 11);
  const height = 18;
  return {
    text,
    x: cx,
    y: cy,
    anchor: 'middle',
    box: { x: cx - width / 2, y: cy - height / 2, width, height },
  };
}

export function isBoxClear(box: DagRect, ctx: LabelAvoidance, margin: number): boolean {
  for (const obs of ctx.obstacles) {
    if (rectsOverlap(box, obs, margin)) return false;
  }
  for (const other of ctx.placed) {
    if (rectsOverlap(box, other, margin)) return false;
  }
  for (const seg of ctx.segments) {
    if (segmentIntersectsRect(seg.a, seg.b, box, margin)) return false;
  }
  return true;
}

export function placeForwardLabel(text: string, points: readonly DagPoint[], ctx: LabelAvoidance): DagLabel {
  const boxW = estimateTextWidth(text, 11);
  const boxH = 18;
  const spans: { a: DagPoint; b: DagPoint; len: number }[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 1) spans.push({ a, b, len });
  }
  spans.sort((x, y) => y.len - x.len);
  const fractions = [0.5, 0.35, 0.65, 0.25, 0.75, 0.15, 0.85];
  const extras = [6, 12, 20, 30, 44, 62, 84, 112];
  for (const margin of [4, 2.5]) {
    for (const extra of extras) {
      for (const span of spans) {
        const dx = (span.b.x - span.a.x) / span.len;
        const dy = (span.b.y - span.a.y) / span.len;
        const nx = -dy;
        const ny = dx;
        const dist = (Math.abs(nx) * boxW + Math.abs(ny) * boxH) / 2 + extra;
        for (const t of fractions) {
          const mx = span.a.x + (span.b.x - span.a.x) * t;
          const my = span.a.y + (span.b.y - span.a.y) * t;
          for (const sign of [-1, 1]) {
            const candidate = makeLabelBox(text, mx + nx * dist * sign, my + ny * dist * sign);
            if (isBoxClear(candidate.box, ctx, margin)) return candidate;
          }
        }
      }
    }
  }
  const mid = points[Math.floor(points.length / 2)] ?? { x: 0, y: 0 };
  for (let step = 1; step <= 16; step++) {
    const candidate = makeLabelBox(text, mid.x, mid.y - boxH / 2 - step * 20);
    if (isBoxClear(candidate.box, ctx, 3)) return candidate;
  }
  return makeLabelBox(text, mid.x, mid.y - boxH - 12);
}

export function placeBackLabel(
  text: string,
  side: 'top' | 'bottom' | 'left' | 'right',
  trunkPoints: readonly DagPoint[],
  ctx: LabelAvoidance,
): DagLabel {
  const boxW = estimateTextWidth(text, 11);
  const boxH = 18;
  const p1 = trunkPoints[1] ?? trunkPoints[0]!;
  const p2 = trunkPoints[2] ?? trunkPoints[trunkPoints.length - 1]!;
  const fractions = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9, 0, 1];
  const extras = [6, 14, 24, 38, 56, 78, 104, 134, 168];
  const dirs: (1 | -1)[] = [1, -1];
  for (const margin of [4, 2.5]) {
    for (const extra of extras) {
      for (const dir of dirs) {
        for (const t of fractions) {
          const mx = p1.x + (p2.x - p1.x) * t;
          const my = p1.y + (p2.y - p1.y) * t;
          const cx = side === 'left'
            ? mx - dir * (boxW / 2 + extra)
            : side === 'right' ? mx + dir * (boxW / 2 + extra) : mx;
          const cy = side === 'top'
            ? my - dir * (boxH / 2 + extra)
            : side === 'bottom' ? my + dir * (boxH / 2 + extra) : my;
          const candidate = makeLabelBox(text, cx, cy);
          if (isBoxClear(candidate.box, ctx, margin)) return candidate;
        }
      }
    }
  }
  const allX = ctx.obstacles.flatMap(r => [r.x, r.x + r.width]);
  const allY = ctx.obstacles.flatMap(r => [r.y, r.y + r.height]);
  const segX = ctx.segments.flatMap(s => [s.a.x, s.b.x]);
  const segY = ctx.segments.flatMap(s => [s.a.y, s.b.y]);
  const cx = (p1.x + p2.x) / 2;
  const cy = (p1.y + p2.y) / 2;
  if (side === 'top') return makeLabelBox(text, cx, Math.min(...allY, ...segY) - boxH / 2 - 12);
  if (side === 'bottom') return makeLabelBox(text, cx, Math.max(...allY, ...segY) + boxH / 2 + 12);
  if (side === 'left') return makeLabelBox(text, Math.min(...allX, ...segX) - boxW / 2 - 12, cy);
  return makeLabelBox(text, Math.max(...allX, ...segX) + boxW / 2 + 12, cy);
}

export function smoothDagPath(
  points: readonly DagPoint[],
  mapPoint: (point: DagPoint) => DagPoint = point => point,
): string {
  if (points.length === 0) return '';
  const mapped = points.map(mapPoint);
  if (mapped.length === 2) {
    return `M ${mapped[0]!.x} ${mapped[0]!.y} L ${mapped[1]!.x} ${mapped[1]!.y}`;
  }
  let d = `M ${mapped[0]!.x} ${mapped[0]!.y}`;
  for (let i = 1; i < mapped.length - 1; i++) {
    const curr = mapped[i]!;
    const next = mapped[i + 1]!;
    d += ` Q ${curr.x} ${curr.y} ${(curr.x + next.x) / 2} ${(curr.y + next.y) / 2}`;
  }
  const last = mapped[mapped.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
}
