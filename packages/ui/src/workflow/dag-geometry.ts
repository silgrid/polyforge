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

export function estimateTextWidth(text: string, fontSize = 11): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 255 ? fontSize * 1.15 : fontSize * 0.68;
  }
  return Math.ceil(width + 10);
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

function isClear(box: DagRect, ctx: LabelAvoidance, margin: number): boolean {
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
  const extras = [6, 12, 20, 30, 44, 62, 84];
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
            if (isClear(candidate.box, ctx, margin)) return candidate;
          }
        }
      }
    }
  }
  const mid = points[Math.floor(points.length / 2)] ?? { x: 0, y: 0 };
  return makeLabelBox(text, mid.x, mid.y - boxH - 8);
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
  const fractions = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9];
  const extras = [6, 12, 20, 32, 46, 64];
  for (const margin of [4, 2.5]) {
    for (const extra of extras) {
      for (const t of fractions) {
        const mx = p1.x + (p2.x - p1.x) * t;
        const my = p1.y + (p2.y - p1.y) * t;
        const cx = side === 'left' ? mx - boxW / 2 - extra : side === 'right' ? mx + boxW / 2 + extra : mx;
        const cy = side === 'top' ? my - boxH / 2 - extra : side === 'bottom' ? my + boxH / 2 + extra : my;
        const candidate = makeLabelBox(text, cx, cy);
        if (isClear(candidate.box, ctx, margin)) return candidate;
      }
    }
  }
  const mx = (p1.x + p2.x) / 2;
  const my = (p1.y + p2.y) / 2;
  return makeLabelBox(text, mx, side === 'top' ? my - boxH - 8 : my + boxH + 8);
}
