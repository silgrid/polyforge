import * as dagre from 'dagre-d3-es/src/dagre/index.js';
import { Graph } from 'dagre-d3-es/src/graphlib/index.js';
import {
  conditionalSteps,
  forwardEdges,
  pipelineOfStep,
  type LanePipeline,
  type LaneStep,
} from '@polyforge/contract';
import {
  estimateTextWidth,
  isBoxClear,
  makeLabelBox,
  placeBackLabel,
  placeForwardLabel,
  rectsOverlap,
  segmentIntersectsRect,
  wrapIdentifier,
  type DagDirection,
  type DagLabel,
  type DagNodeSize,
  type DagPoint,
  type DagRect,
  type LabelAvoidance,
  type Segment,
} from './dag-geometry.ts';

export {
  estimateTextWidth,
  rectsOverlap,
  segmentIntersectsRect,
  wrapIdentifier,
  type DagDirection,
  type DagLabel,
  type DagNodeSize,
  type DagPoint,
  type DagRect,
};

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

function defaultNodeSize(step: LaneStep): DagNodeSize {
  const lines = wrapIdentifier(step.id || '未命名', 20);
  const titleW = Math.max(...lines.map(line => estimateTextWidth(line, 13, true))) + 18;
  return { width: Math.max(116, titleW), height: 38 + lines.length * 16 };
}

function collectSegments(edges: readonly DagForwardEdge[], backs: readonly Omit<DagBackTrunk, 'label'>[]): Segment[] {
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

function pathHitsAnyNode(points: readonly DagPoint[], skipId: string, nodes: readonly DagNode[]): boolean {
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    for (const other of nodes) {
      if (other.id === skipId) continue;
      if (segmentIntersectsRect(a, b, other, 2)) return true;
    }
  }
  return false;
}

function routeSpur(
  node: DagNode,
  lane: number,
  side: DagBackTrunk['side'],
  nodes: readonly DagNode[],
): DagPoint[] {
  const isVert = side === 'top' || side === 'bottom';
  const center = isVert ? node.x + node.width / 2 : node.y + node.height / 2;
  const span = Math.max(0, (isVert ? node.width : node.height) / 2 - 10);
  const offsets = [0, -Math.min(18, span), Math.min(18, span), -Math.min(34, span), Math.min(34, span)];
  for (const delta of offsets) {
    const coord = center + delta;
    const pts: DagPoint[] = isVert
      ? [{ x: coord, y: side === 'top' ? node.y : node.y + node.height }, { x: coord, y: lane }]
      : [{ x: side === 'left' ? node.x : node.x + node.width, y: coord }, { x: lane, y: coord }];
    if (!pathHitsAnyNode(pts, node.id, nodes)) return pts;
  }
  const gaps = [18, 28, 40, 56, 76, 100];
  for (const gap of gaps) {
    for (const dir of [-1, 1] as const) {
      if (isVert) {
        const edgeX = dir < 0 ? node.x : node.x + node.width;
        const exitY = node.y + node.height / 2;
        const gutterX = edgeX + dir * gap;
        const pts: DagPoint[] = [
          { x: edgeX, y: exitY },
          { x: gutterX, y: exitY },
          { x: gutterX, y: lane },
        ];
        if (!pathHitsAnyNode(pts, node.id, nodes)) return pts;
      } else {
        const edgeY = dir < 0 ? node.y : node.y + node.height;
        const exitX = node.x + node.width / 2;
        const gutterY = edgeY + dir * gap;
        const pts: DagPoint[] = [
          { x: exitX, y: edgeY },
          { x: exitX, y: gutterY },
          { x: lane, y: gutterY },
        ];
        if (!pathHitsAnyNode(pts, node.id, nodes)) return pts;
      }
    }
  }
  return isVert
    ? [{ x: center, y: side === 'top' ? node.y : node.y + node.height }, { x: center, y: lane }]
    : [{ x: side === 'left' ? node.x : node.x + node.width, y: center }, { x: lane, y: center }];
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
  const laneStep = 56;
  const trunks: Omit<DagBackTrunk, 'label'>[] = [];
  let sideIndex = 0;
  for (const [to, froms] of grouped) {
    const target = nodeById.get(to)!;
    const preferAlt = sideIndex % 2 === 1;
    sideIndex++;
    if (direction === 'LR') {
      const side: 'top' | 'bottom' = preferAlt ? 'top' : 'bottom';
      const laneY = side === 'bottom' ? maxY + 34 : minY - 34;
      if (side === 'bottom') maxY = laneY + laneStep;
      else minY = laneY - laneStep;
      const spurs = froms.map(fromId => ({
        from: fromId,
        points: routeSpur(nodeById.get(fromId)!, laneY, side, nodes),
      }));
      const targetLeg = routeSpur(target, laneY, side, nodes).reverse();
      const targetLaneX = targetLeg[0]!.x;
      const xs = [...spurs.map(s => s.points[s.points.length - 1]!.x), targetLaneX];
      const farX = Math.abs(Math.max(...xs) - targetLaneX) >= Math.abs(Math.min(...xs) - targetLaneX)
        ? Math.max(...xs) : Math.min(...xs);
      const trunkPoints: DagPoint[] = [
        { x: farX, y: laneY },
        { x: farX, y: laneY },
        ...targetLeg,
      ];
      trunks.push({ to, froms, side, trunkPoints, spurs });
    } else {
      const side: 'left' | 'right' = preferAlt ? 'left' : 'right';
      const laneX = side === 'right' ? maxX + 34 : minX - 34;
      if (side === 'right') maxX = laneX + laneStep;
      else minX = laneX - laneStep;
      const spurs = froms.map(fromId => ({
        from: fromId,
        points: routeSpur(nodeById.get(fromId)!, laneX, side, nodes),
      }));
      const targetLeg = routeSpur(target, laneX, side, nodes).reverse();
      const targetLaneY = targetLeg[0]!.y;
      const ys = [...spurs.map(s => s.points[s.points.length - 1]!.y), targetLaneY];
      const farY = Math.abs(Math.max(...ys) - targetLaneY) >= Math.abs(Math.min(...ys) - targetLaneY)
        ? Math.max(...ys) : Math.min(...ys);
      const trunkPoints: DagPoint[] = [
        { x: laneX, y: farY },
        { x: laneX, y: farY },
        ...targetLeg,
      ];
      trunks.push({ to, froms, side, trunkPoints, spurs });
    }
  }
  return trunks;
}

function buildGroups(
  pipeList: readonly LanePipeline[],
  nodeById: ReadonlyMap<string, DagNode>,
  rawEdges: readonly DagForwardEdge[],
): DagGroup[] {
  const edgeSegs: Segment[] = rawEdges.flatMap(edge =>
    edge.points.slice(0, -1).map((a, i) => ({ a, b: edge.points[i + 1]! })),
  );
  return pipeList.map((pipeline, index) => {
    const members = pipeline.steps.map(id => nodeById.get(id)!);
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
    let width = Math.max(maxX - minX, labelW + 24);
    let gx = minX - (width - (maxX - minX)) / 2;
    const labelY = minY + 15;
    const checkBox = (cx: number): DagRect => ({ x: cx - labelW / 2, y: labelY - 9, width: labelW, height: 18 });
    let labelCx = gx + width / 2;
    const blocked = (box: DagRect) => edgeSegs.some(seg => segmentIntersectsRect(seg.a, seg.b, box, 4));
    if (blocked(checkBox(labelCx))) {
      const crossing = edgeSegs.find(seg => segmentIntersectsRect(seg.a, seg.b, checkBox(labelCx), 4));
      const crossX = crossing ? Math.max(crossing.a.x, crossing.b.x) : gx + width / 2;
      const rightCx = crossX + 12 + labelW / 2;
      const rightEnd = rightCx + labelW / 2 + 10;
      if (rightEnd > gx + width) width = rightEnd - gx;
      labelCx = rightCx;
    }
    return {
      index,
      label,
      labelPos: { x: labelCx, y: labelY },
      labelBox: checkBox(labelCx),
      steps: [...pipeline.steps],
      progress: pipeline.progress,
      concurrent: [...(pipeline.concurrent ?? [])],
      x: gx,
      y: minY,
      width,
      height: maxY - minY,
    };
  });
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

function attachLabels(
  nodes: readonly DagNode[],
  groups: readonly DagGroup[],
  rawEdges: readonly DagForwardEdge[],
  rawBacks: readonly Omit<DagBackTrunk, 'label'>[],
): { edges: DagForwardEdge[]; backs: DagBackTrunk[] } {
  const placed: DagRect[] = [];
  const ctx: LabelAvoidance = {
    obstacles: [
      ...nodes.map(n => n.concurrent ? { x: n.x, y: n.y, width: n.width + 6, height: n.height + 6 } : n),
      ...groups.map(group => group.labelBox),
    ],
    segments: collectSegments(rawEdges, rawBacks),
    placed,
  };
  const edges = rawEdges.map(edge => {
    if (!edge.when) return edge;
    const label = placeForwardLabel(edge.when, edge.points, ctx);
    placed.push(label.box);
    return { ...edge, label };
  });
  const backs = rawBacks.map(back => {
    const text = `${back.froms.join('、')} → ${back.to}`;
    const label = placeBackLabel(text, back.side, back.trunkPoints, ctx);
    placed.push(label.box);
    return { ...back, label };
  });
  return { edges, backs };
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
  pipeList.forEach((_, index) => g.setNode(`__pipe_${index}`, {}));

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

  const edgeLabels = edgesRaw.map(edge => {
    const fromPipe = pipeIndexOf.get(edge.from);
    const toPipe = pipeIndexOf.get(edge.to);
    return fromPipe !== undefined && fromPipe !== toPipe ? (edge.when ?? '全部单元完成') : edge.when;
  });
  edgesRaw.forEach((edge, idx) => {
    const labelText = edgeLabels[idx];
    g.setEdge(
      edge.from,
      edge.to,
      labelText ? { width: estimateTextWidth(labelText, 11) + 20, height: 32, labelpos: 'c' } : {},
    );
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
  const rawEdges: DagForwardEdge[] = edgesRaw.map((edge, idx) => {
    const laid = g.edge(edge.from, edge.to) as { points: DagPoint[] };
    return {
      from: edge.from,
      to: edge.to,
      points: laid.points.map(p => ({ x: p.x, y: p.y })),
      ...(edgeLabels[idx] !== undefined ? { when: edgeLabels[idx] } : {}),
      conditional: conditionalSet.has(edge.to),
    };
  });
  const groups = buildGroups(pipeList, nodeById, rawEdges);
  const rawBacks = buildBackTrunks(steps, nodes, groups, direction);
  const { edges, backs } = attachLabels(nodes, groups, rawEdges, rawBacks);
  return normalizeLayout({ direction, width: 0, height: 0, nodes, groups, edges, backs });
}

export { isBoxClear, makeLabelBox };
