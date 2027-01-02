import * as dagre from 'dagre-d3-es/src/dagre/index.js';
import { Graph } from 'dagre-d3-es/src/graphlib/index.js';
import {
  conditionalSteps,
  forwardEdges,
  pipelineOfStep,
  type LanePipeline,
  type LaneStep,
} from '@polyforge/contract';

export type DagDirection = 'LR' | 'TB';
export type DagPoint = { x: number; y: number };
export type DagRect = { x: number; y: number; width: number; height: number };
export type DagNodeSize = { width: number; height: number };

export type DagNode = DagRect & {
  id: string;
  step: LaneStep;
  conditional: boolean;
  pipelineIndex?: number;
  concurrent: boolean;
};

export type DagGroup = DagRect & {
  index: number;
  label: string;
  labelPos: DagPoint;
  labelBox: DagRect;
  steps: string[];
  progress: string;
  concurrent: string[];
};

export type DagLabel = {
  text: string;
  x: number;
  y: number;
  box: DagRect;
  anchor: 'middle' | 'start' | 'end';
};

export type DagForwardEdge = {
  from: string;
  to: string;
  points: DagPoint[];
  when?: string;
  conditional: boolean;
  label?: DagLabel;
};

export type DagBackTrunk = {
  to: string;
  froms: string[];
  side: 'top' | 'bottom' | 'left' | 'right';
  trunkPoints: DagPoint[];
  spurs: { from: string; points: DagPoint[] }[];
  label: DagLabel;
};

export type DagLayout = {
  direction: DagDirection;
  width: number;
  height: number;
  nodes: DagNode[];
  groups: DagGroup[];
  edges: DagForwardEdge[];
  backs: DagBackTrunk[];
};

export type DagLayoutInput = {
  steps: readonly LaneStep[];
  pipelines?: readonly LanePipeline[];
  direction: DagDirection;
  nodeSize?: (step: LaneStep, meta: { conditional: boolean; concurrent: boolean; pipeline?: LanePipeline }) => DagNodeSize;
  nodesep?: number;
  ranksep?: number;
};

type Segment = { a: DagPoint; b: DagPoint };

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

function defaultNodeSize(step: LaneStep): DagNodeSize {
  const titleW = estimateTextWidth(step.id || '未命名', 13) + 18;
  return { width: Math.max(116, Math.min(220, titleW)), height: 54 };
}

function makeLabelBox(text: string, cx: number, cy: number): DagLabel {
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

function isClear(
  box: DagRect,
  obstacles: readonly DagRect[],
  segments: readonly Segment[],
  placed: readonly DagRect[],
  margin: number,
): boolean {
  for (const obs of obstacles) {
    if (rectsOverlap(box, obs, margin)) return false;
  }
  for (const other of placed) {
    if (rectsOverlap(box, other, margin)) return false;
  }
  for (const seg of segments) {
    if (segmentIntersectsRect(seg.a, seg.b, box, margin)) return false;
  }
  return true;
}

function collectSegments(edges: readonly DagForwardEdge[], backs: readonly DagBackTrunk[]): Segment[] {
  const segments: Segment[] = [];
  for (const edge of edges) {
    for (let i = 0; i < edge.points.length - 1; i++) {
      segments.push({ a: edge.points[i]!, b: edge.points[i + 1]! });
    }
  }
  for (const back of backs) {
    for (let i = 0; i < back.trunkPoints.length - 1; i++) {
      segments.push({ a: back.trunkPoints[i]!, b: back.trunkPoints[i + 1]! });
    }
    for (const spur of back.spurs) {
      for (let i = 0; i < spur.points.length - 1; i++) {
        segments.push({ a: spur.points[i]!, b: spur.points[i + 1]! });
      }
    }
  }
  return segments;
}

function placeForwardLabel(
  text: string,
  points: readonly DagPoint[],
  obstacles: readonly DagRect[],
  segments: readonly Segment[],
  placed: readonly DagRect[],
): DagLabel {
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
            if (isClear(candidate.box, obstacles, segments, placed, margin)) return candidate;
          }
        }
      }
    }
  }
  const mid = points[Math.floor(points.length / 2)] ?? { x: 0, y: 0 };
  return makeLabelBox(text, mid.x, mid.y - boxH - 8);
}

function placeBackLabel(
  text: string,
  side: DagBackTrunk['side'],
  trunkPoints: readonly DagPoint[],
  obstacles: readonly DagRect[],
  segments: readonly Segment[],
  placed: readonly DagRect[],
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
        if (isClear(candidate.box, obstacles, segments, placed, margin)) return candidate;
      }
    }
  }
  const mx = (p1.x + p2.x) / 2;
  const my = (p1.y + p2.y) / 2;
  return makeLabelBox(text, mx, side === 'top' ? my - boxH - 8 : my + boxH + 8);
}

function pickSpurCoord(
  node: DagNode,
  lane: number,
  axis: 'x' | 'y',
  side: DagBackTrunk['side'],
  nodes: readonly DagNode[],
): number {
  const center = axis === 'x' ? node.x + node.width / 2 : node.y + node.height / 2;
  const span = axis === 'x' ? node.width / 2 - 10 : node.height / 2 - 10;
  const offsets = [0, -Math.min(18, span), Math.min(18, span), -Math.min(34, span), Math.min(34, span)];
  for (const delta of offsets) {
    const coord = center + delta;
    const a: DagPoint = axis === 'x'
      ? { x: coord, y: side === 'top' ? node.y : node.y + node.height }
      : { x: side === 'left' ? node.x : node.x + node.width, y: coord };
    const b: DagPoint = axis === 'x' ? { x: coord, y: lane } : { x: lane, y: coord };
    const blocked = nodes.some(other => other.id !== node.id && segmentIntersectsRect(a, b, other, 2));
    if (!blocked) return coord;
  }
  return center;
}

function buildBackTrunks(
  steps: readonly LaneStep[],
  nodes: readonly DagNode[],
  groups: readonly DagGroup[],
  direction: DagDirection,
): Omit<DagBackTrunk, 'label'>[] {
  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const grouped = new Map<string, string[]>();
  for (const step of steps) {
    for (const target of step.back ?? []) {
      if (!nodeById.has(target)) continue;
      const list = grouped.get(target);
      if (list) {
        if (!list.includes(step.id)) list.push(step.id);
      } else {
        grouped.set(target, [step.id]);
      }
    }
  }
  if (grouped.size === 0) return [];
  const allBoxes: DagRect[] = [...nodes, ...groups];
  let minX = Math.min(...allBoxes.map(r => r.x));
  let maxX = Math.max(...allBoxes.map(r => r.x + r.width));
  let minY = Math.min(...allBoxes.map(r => r.y));
  let maxY = Math.max(...allBoxes.map(r => r.y + r.height));
  const laneStep = 48;
  const trunks: Omit<DagBackTrunk, 'label'>[] = [];
  let sideToggle = 0;
  for (const [to, froms] of grouped) {
    const target = nodeById.get(to)!;
    if (direction === 'LR') {
      const preferBottom = froms.length > 1 || sideToggle % 2 === 1;
      sideToggle++;
      const side: 'top' | 'bottom' = preferBottom ? 'bottom' : 'top';
      const laneY = side === 'bottom' ? maxY + 34 : minY - 34;
      if (side === 'bottom') maxY = laneY + laneStep;
      else minY = laneY - laneStep;
      const targetX = pickSpurCoord(target, laneY, 'x', side, nodes);
      const targetY = side === 'bottom' ? target.y + target.height : target.y;
      const spurs = froms.map(fromId => {
        const src = nodeById.get(fromId)!;
        const sx = pickSpurCoord(src, laneY, 'x', side, nodes);
        const sy = side === 'bottom' ? src.y + src.height : src.y;
        return { from: fromId, points: [{ x: sx, y: sy }, { x: sx, y: laneY }] };
      });
      const xs = [...spurs.map(s => s.points[0]!.x), targetX];
      const farX = Math.abs(Math.max(...xs) - targetX) >= Math.abs(Math.min(...xs) - targetX)
        ? Math.max(...xs) : Math.min(...xs);
      const trunkPoints: DagPoint[] = [
        { x: farX, y: laneY },
        { x: farX, y: laneY },
        { x: targetX, y: laneY },
        { x: targetX, y: targetY },
      ];
      trunks.push({ to, froms, side, trunkPoints, spurs });
    } else {
      const preferRight = froms.length > 1 || sideToggle % 2 === 1;
      sideToggle++;
      const side: 'left' | 'right' = preferRight ? 'right' : 'left';
      const laneX = side === 'right' ? maxX + 34 : minX - 34;
      if (side === 'right') maxX = laneX + laneStep;
      else minX = laneX - laneStep;
      const targetY = pickSpurCoord(target, laneX, 'y', side, nodes);
      const targetX = side === 'right' ? target.x + target.width : target.x;
      const spurs = froms.map(fromId => {
        const src = nodeById.get(fromId)!;
        const sy = pickSpurCoord(src, laneX, 'y', side, nodes);
        const sx = side === 'right' ? src.x + src.width : src.x;
        return { from: fromId, points: [{ x: sx, y: sy }, { x: laneX, y: sy }] };
      });
      const ys = [...spurs.map(s => s.points[0]!.y), targetY];
      const farY = Math.abs(Math.max(...ys) - targetY) >= Math.abs(Math.min(...ys) - targetY)
        ? Math.max(...ys) : Math.min(...ys);
      const trunkPoints: DagPoint[] = [
        { x: laneX, y: farY },
        { x: laneX, y: farY },
        { x: laneX, y: targetY },
        { x: targetX, y: targetY },
      ];
      trunks.push({ to, froms, side, trunkPoints, spurs });
    }
  }
  return trunks;
}

function normalizeLayout(layout: DagLayout, pad = 16): DagLayout {
  const xs: number[] = [];
  const ys: number[] = [];
  const addRect = (r: DagRect) => {
    xs.push(r.x, r.x + r.width);
    ys.push(r.y, r.y + r.height);
  };
  const addPt = (p: DagPoint) => {
    xs.push(p.x);
    ys.push(p.y);
  };
  for (const node of layout.nodes) {
    addRect(node);
    if (node.concurrent) addRect({ x: node.x + 6, y: node.y + 6, width: node.width, height: node.height });
  }
  for (const group of layout.groups) {
    addRect(group);
    addRect(group.labelBox);
  }
  for (const edge of layout.edges) {
    for (const p of edge.points) addPt(p);
    if (edge.label) addRect(edge.label.box);
  }
  for (const back of layout.backs) {
    for (const p of back.trunkPoints) addPt(p);
    for (const spur of back.spurs) {
      for (const p of spur.points) addPt(p);
    }
    addRect(back.label.box);
  }
  if (xs.length === 0) return { ...layout, width: 160, height: 80 };
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const dx = pad - minX;
  const dy = pad - minY;
  const shiftPt = (p: DagPoint): DagPoint => ({ x: p.x + dx, y: p.y + dy });
  const shiftRect = <T extends DagRect>(r: T): T => ({ ...r, x: r.x + dx, y: r.y + dy });
  const shiftLabel = (l: DagLabel): DagLabel => ({ ...l, x: l.x + dx, y: l.y + dy, box: shiftRect(l.box) });
  return {
    direction: layout.direction,
    width: Math.ceil(maxX - minX + pad * 2),
    height: Math.ceil(maxY - minY + pad * 2),
    nodes: layout.nodes.map(shiftRect),
    groups: layout.groups.map(group => ({
      ...shiftRect(group),
      labelPos: shiftPt(group.labelPos),
      labelBox: shiftRect(group.labelBox),
    })),
    edges: layout.edges.map(edge => ({
      ...edge,
      points: edge.points.map(shiftPt),
      ...(edge.label ? { label: shiftLabel(edge.label) } : {}),
    })),
    backs: layout.backs.map(back => ({
      ...back,
      trunkPoints: back.trunkPoints.map(shiftPt),
      spurs: back.spurs.map(spur => ({ ...spur, points: spur.points.map(shiftPt) })),
      label: shiftLabel(back.label),
    })),
  };
}

export function layoutLaneDag({ steps, pipelines, direction, nodeSize, nodesep, ranksep }: DagLayoutInput): DagLayout {
  if (steps.length === 0) {
    return { direction, width: 160, height: 80, nodes: [], groups: [], edges: [], backs: [] };
  }
  const conditionalSet = conditionalSteps(steps);
  const edgesRaw = forwardEdges(steps);
  const pipeList = pipelines ?? [];
  const pipeIndexOf = new Map<string, number>();
  pipeList.forEach((pipeline, index) => {
    for (const id of pipeline.steps) pipeIndexOf.set(id, index);
  });

  const g = new Graph({ compound: true });
  g.setGraph({
    rankdir: direction,
    nodesep: nodesep ?? (direction === 'LR' ? 54 : 52),
    ranksep: ranksep ?? (direction === 'LR' ? 76 : 62),
    marginx: 16,
    marginy: 16,
  });
  g.setDefaultEdgeLabel(() => ({}));

  pipeList.forEach((_, index) => {
    g.setNode(`__pipe_${index}`, {});
  });

  const sizes = new Map<string, DagNodeSize>();
  for (const step of steps) {
    const pipeline = pipelineOfStep(pipeList, step.id);
    const concurrent = Boolean(pipeline?.concurrent?.includes(step.id));
    const conditional = conditionalSet.has(step.id);
    const size = nodeSize ? nodeSize(step, { conditional, concurrent, pipeline }) : defaultNodeSize(step);
    sizes.set(step.id, size);
    g.setNode(step.id, { width: size.width, height: size.height });
    const pIdx = pipeIndexOf.get(step.id);
    if (pIdx !== undefined) g.setParent(step.id, `__pipe_${pIdx}`);
  }

  const edgeLabels: (string | undefined)[] = edgesRaw.map(edge => {
    const fromPipe = pipeIndexOf.get(edge.from);
    const toPipe = pipeIndexOf.get(edge.to);
    if (fromPipe !== undefined && fromPipe !== toPipe) return edge.when ?? '全部单元完成';
    return edge.when;
  });

  edgesRaw.forEach((edge, idx) => {
    const labelText = edgeLabels[idx];
    if (labelText) {
      g.setEdge(edge.from, edge.to, { width: estimateTextWidth(labelText, 11) + 20, height: 32, labelpos: 'c' });
    } else {
      g.setEdge(edge.from, edge.to, {});
    }
  });

  dagre.layout(g, {});

  const nodes: DagNode[] = steps.map(step => {
    const placed = g.node(step.id) as { x: number; y: number; width: number; height: number };
    const size = sizes.get(step.id)!;
    const pIdx = pipeIndexOf.get(step.id);
    const pipeline = pIdx !== undefined ? pipeList[pIdx] : undefined;
    return {
      id: step.id,
      step,
      conditional: conditionalSet.has(step.id),
      ...(pIdx !== undefined ? { pipelineIndex: pIdx } : {}),
      concurrent: Boolean(pipeline?.concurrent?.includes(step.id)),
      x: placed.x - size.width / 2,
      y: placed.y - size.height / 2,
      width: size.width,
      height: size.height,
    };
  });

  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const groups: DagGroup[] = pipeList.map((pipeline, index) => {
    const members = pipeline.steps.map(id => nodeById.get(id)).filter((n): n is DagNode => Boolean(n));
    const hasStack = members.some(n => n.concurrent);
    const label = pipeline.label ?? '流水线段：每个单元各走一遍';
    const labelW = estimateTextWidth(label, 11);
    const padX = 16;
    const padTop = 30;
    const padBottom = hasStack ? 22 : 16;
    const minX = Math.min(...members.map(n => n.x)) - padX;
    const maxX = Math.max(...members.map(n => n.x + n.width + (n.concurrent ? 6 : 0))) + padX;
    const minY = Math.min(...members.map(n => n.y)) - padTop;
    const maxY = Math.max(...members.map(n => n.y + n.height + (n.concurrent ? 6 : 0))) + padBottom;
    const width = Math.max(maxX - minX, labelW + 24);
    const gx = minX - (width - (maxX - minX)) / 2;
    const labelPos = { x: gx + width / 2, y: minY + 15 };
    return {
      index,
      label,
      labelPos,
      labelBox: { x: labelPos.x - labelW / 2, y: labelPos.y - 9, width: labelW, height: 18 },
      steps: [...pipeline.steps],
      progress: pipeline.progress,
      concurrent: [...(pipeline.concurrent ?? [])],
      x: gx,
      y: minY,
      width,
      height: maxY - minY,
    };
  });

  const rawEdges: DagForwardEdge[] = edgesRaw.map((edge, idx) => {
    const laid = g.edge(edge.from, edge.to) as { points?: DagPoint[] } | undefined;
    const src = nodeById.get(edge.from)!;
    const dst = nodeById.get(edge.to)!;
    const points = laid?.points?.length
      ? laid.points.map(p => ({ x: p.x, y: p.y }))
      : [{ x: src.x + src.width / 2, y: src.y + src.height / 2 }, { x: dst.x + dst.width / 2, y: dst.y + dst.height / 2 }];
    return {
      from: edge.from,
      to: edge.to,
      points,
      ...(edgeLabels[idx] !== undefined ? { when: edgeLabels[idx] } : {}),
      conditional: conditionalSet.has(edge.to),
    };
  });

  const rawBacks = buildBackTrunks(steps, nodes, groups, direction);
  const allSegments = collectSegments(
    rawEdges,
    rawBacks.map(b => ({ ...b, label: makeLabelBox('', 0, 0) })),
  );
  const obstacles: DagRect[] = [
    ...nodes.map(n => n.concurrent ? { x: n.x, y: n.y, width: n.width + 6, height: n.height + 6 } : n),
    ...groups.map(group => group.labelBox),
  ];
  const placedLabels: DagRect[] = [];

  const edges: DagForwardEdge[] = rawEdges.map(edge => {
    if (!edge.when) return edge;
    const label = placeForwardLabel(edge.when, edge.points, obstacles, allSegments, placedLabels);
    placedLabels.push(label.box);
    return { ...edge, label };
  });

  const backs: DagBackTrunk[] = rawBacks.map(back => {
    const text = `${back.froms.join('、')} → ${back.to}`;
    const label = placeBackLabel(text, back.side, back.trunkPoints, obstacles, allSegments, placedLabels);
    placedLabels.push(label.box);
    return { ...back, label };
  });

  return normalizeLayout({ direction, width: 0, height: 0, nodes, groups, edges, backs });
}
