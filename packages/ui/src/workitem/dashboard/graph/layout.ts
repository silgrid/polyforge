import type { LinkNode } from '@polyforge/contract';
import { round1, textWidth } from '../charts/scale.ts';
import type {
  Column,
  GraphData,
  GraphLayout,
  GraphLetter,
  GraphOptions,
  GraphStart,
  LayoutEdge,
  LayoutNode,
} from './types.ts';

export const MANY_LINES = 24;
export const MAIN_STARTS = 14;
export const MAIN_LETTERS = 6;
export const MAX_COLUMN_NODES = 14;

const MAX_START_THICK = 12;
const MAX_LETTER_THICK_DESKTOP = 5;
const MAX_LETTER_THICK_SMALL = 3.5;
const DEFAULT_WIDTH = 720;
const COLUMN_KINDS = ['person', 'session', 'agent'] as const;
const THREE_COL_WIDTHS = {
  small: [34, 90, 84],
  mid: [114, 124, 150],
  wide: [124, 144, 150],
} as const;

type CrossEdge = {
  edge: LayoutEdge;
  left: LayoutNode;
  right: LayoutNode;
  skip: boolean;
};

type ColumnGeom = {
  x: Record<Column, number>;
  w: Record<Column, number>;
  leftArcRoom: number;
  rightArcRoom: number;
  activeCols: Column[];
};

type Placement = {
  skips: CrossEdge[];
  col1Top: number;
  totalHeight: number;
};

function pt(x: number, y: number): string {
  return `${round1(x)} ${round1(y)}`;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function columnOf(kind: LinkNode['kind']): Column {
  if (kind === 'person') return 0;
  if (kind === 'session' || kind === 'timer' || kind === 'event') return 1;
  return 2;
}

function clipText(text: string, maxWidth: number, fontSize: number): string {
  if (maxWidth <= 0) return '';
  if (textWidth(text, fontSize) <= maxWidth) return text;
  const ellipsis = '…';
  const budget = Math.max(0, maxWidth - textWidth(ellipsis, fontSize));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const w = (ch.charCodeAt(0) > 255 ? 1 : 0.58) * fontSize;
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out ? `${out}${ellipsis}` : ellipsis;
}

function makeLayoutNode(node: LinkNode, column: Column, grouped?: number): LayoutNode {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    label: '',
    column,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    count: 0,
    live: 0,
    ...(grouped ? { grouped } : {}),
  };
}

export function isPersonToSession(edge: LayoutEdge, nodeById: ReadonlyMap<string, LayoutNode>): boolean {
  if (edge.kind !== 'start') return false;
  const fromKind = nodeById.get(edge.from)?.kind;
  const toKind = nodeById.get(edge.to)?.kind;
  return fromKind === 'person' && (toKind === 'session' || toKind === 'timer');
}

function countRawDegrees(starts: GraphStart[], letters: GraphLetter[]): Map<string, number> {
  const degrees = new Map<string, number>();
  const add = (items: readonly (GraphStart | GraphLetter)[]) => {
    for (const item of items) {
      const amount = item.count ?? 1;
      degrees.set(item.from, (degrees.get(item.from) ?? 0) + amount);
      degrees.set(item.to, (degrees.get(item.to) ?? 0) + amount);
    }
  };
  add(starts);
  add(letters);
  return degrees;
}

function aggregateEdges(
  starts: GraphStart[],
  letters: GraphLetter[],
  remap: Map<string, string>,
): LayoutEdge[] {
  const map = new Map<string, LayoutEdge>();
  const getEdge = (kind: 'start' | 'letter', from: string, to: string): LayoutEdge => {
    const id = `${kind}|${from}|${to}`;
    let found = map.get(id);
    if (!found) {
      found = {
        id,
        kind,
        from,
        to,
        count: 0,
        live: 0,
        thick: 1.5,
        faint: false,
        path: '',
        starts: [],
        letters: [],
      };
      map.set(id, found);
    }
    return found;
  };
  for (const item of starts) {
    const from = remap.get(item.from) ?? item.from;
    const to = remap.get(item.to) ?? item.to;
    if (from === to) continue;
    const edge = getEdge('start', from, to);
    edge.starts.push(item);
    edge.count += item.count ?? 1;
    if (item.live) edge.live += 1;
  }
  for (const item of letters) {
    const rawFrom = remap.get(item.from) ?? item.from;
    const rawTo = remap.get(item.to) ?? item.to;
    if (rawFrom === rawTo) continue;
    const [from, to] = compareText(rawFrom, rawTo) <= 0 ? [rawFrom, rawTo] : [rawTo, rawFrom];
    const edge = getEdge('letter', from, to);
    edge.letters.push(item);
    edge.count += item.count ?? 1;
  }
  return [...map.values()].sort((a, b) => compareText(a.id, b.id));
}

function capColumns(
  data: GraphData,
): { nodes: Map<string, LayoutNode>; columns: LayoutNode[][]; edges: LayoutEdge[] } {
  const degrees = countRawDegrees(data.starts, data.letters);
  const byCol: LayoutNode[][] = [[], [], []];
  for (const item of data.nodes) {
    if (!degrees.has(item.id)) continue;
    const col = columnOf(item.kind);
    byCol[col]!.push(makeLayoutNode(item, col));
  }

  const remap = new Map<string, string>();
  const nodes = new Map<string, LayoutNode>();
  const columns: LayoutNode[][] = [[], [], []];
  for (const col of [0, 1, 2] as Column[]) {
    const list = byCol[col]!.sort(
      (a, b) => (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0) || compareText(a.id, b.id),
    );
    const keep = list.length <= MAX_COLUMN_NODES ? list : list.slice(0, MAX_COLUMN_NODES - 1);
    for (const node of keep) {
      nodes.set(node.id, node);
      columns[col]!.push(node);
    }
    if (list.length > MAX_COLUMN_NODES) {
      const tail = list.slice(MAX_COLUMN_NODES - 1);
      const id = `__other__:${col}`;
      const other = makeLayoutNode({ id, kind: COLUMN_KINDS[col], name: `另外 ${tail.length} 个` }, col, tail.length);
      for (const node of tail) remap.set(node.id, id);
      nodes.set(id, other);
      columns[col]!.push(other);
    }
  }
  const edges = aggregateEdges(data.starts, data.letters, remap);
  if (remap.size > 0) {
    const used = new Set<string>();
    for (const edge of edges) {
      used.add(edge.from);
      used.add(edge.to);
    }
    for (const col of [0, 1, 2] as Column[]) {
      columns[col] = columns[col]!.filter(node => used.has(node.id));
    }
  }
  return { nodes, columns, edges };
}

function degreeMap(edges: LayoutEdge[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const edge of edges) {
    totals.set(edge.from, (totals.get(edge.from) ?? 0) + edge.count);
    totals.set(edge.to, (totals.get(edge.to) ?? 0) + edge.count);
  }
  return totals;
}

function reorderColumn(
  target: LayoutNode[],
  refCols: LayoutNode[][],
  edges: LayoutEdge[],
  degrees: Map<string, number>,
): LayoutNode[] {
  const fixed = target.filter(node => Boolean(node.grouped));
  const movable = target.filter(node => !node.grouped);
  if (movable.length <= 1) return [...movable, ...fixed];

  const refPos = new Map<string, number>();
  for (const col of refCols) {
    const denom = Math.max(1, col.length - 1);
    col.forEach((node, index) => refPos.set(node.id, col.length === 1 ? 0.5 : index / denom));
  }
  const currentPos = new Map<string, number>();
  movable.forEach((node, index) => currentPos.set(node.id, index / (movable.length - 1)));

  const weightSum = new Map<string, number>();
  const posSum = new Map<string, number>();
  const addNeighbor = (hostId: string, refId: string, weight: number) => {
    if (!currentPos.has(hostId) || !refPos.has(refId)) return;
    weightSum.set(hostId, (weightSum.get(hostId) ?? 0) + weight);
    posSum.set(hostId, (posSum.get(hostId) ?? 0) + refPos.get(refId)! * weight);
  };
  for (const edge of edges) {
    addNeighbor(edge.to, edge.from, edge.count);
    addNeighbor(edge.from, edge.to, edge.count);
  }

  const scoreOf = (id: string) => {
    const total = weightSum.get(id) ?? 0;
    return total > 0 ? posSum.get(id)! / total : currentPos.get(id)!;
  };
  const sorted = [...movable].sort((a, b) => {
    const diff = scoreOf(a.id) - scoreOf(b.id);
    if (Math.abs(diff) > 1e-6) return diff;
    return (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0) || compareText(a.id, b.id);
  });
  return [...sorted, ...fixed];
}

function runBarycenterPasses(columns: LayoutNode[][], edges: LayoutEdge[]): void {
  const degrees = degreeMap(edges);
  columns[1] = reorderColumn(columns[1]!, [columns[0]!], edges, degrees);
  columns[2] = reorderColumn(columns[2]!, [columns[1]!, columns[0]!], edges, degrees);
  columns[1] = reorderColumn(columns[1]!, [columns[2]!], edges, degrees);
  columns[0] = reorderColumn(columns[0]!, [columns[1]!, columns[2]!], edges, degrees);
}

function markFaintEdges(edges: LayoutEdge[], nodes: ReadonlyMap<string, LayoutNode>, showAll: boolean): void {
  const dispatches = edges.filter(edge => edge.kind === 'start' && !isPersonToSession(edge, nodes));
  const letters = edges.filter(edge => edge.kind === 'letter');
  if (showAll || dispatches.length + letters.length <= MANY_LINES) return;
  dispatches.sort((a, b) => b.count - a.count || b.live - a.live || compareText(a.id, b.id));
  letters.sort((a, b) => b.count - a.count || compareText(a.id, b.id));
  for (let i = MAIN_STARTS; i < dispatches.length; i++) {
    if (dispatches[i]!.live === 0) dispatches[i]!.faint = true;
  }
  for (let i = MAIN_LETTERS; i < letters.length; i++) {
    letters[i]!.faint = true;
  }
}

function assignCountsAndThickness(
  nodes: Map<string, LayoutNode>,
  edges: LayoutEdge[],
  small: boolean,
): void {
  const outCount = new Map<string, number>();
  const layerOut = new Map<string, number>();
  const agentIn = new Map<string, number>();
  let firstMax = 1;
  for (const edge of edges) {
    if (edge.kind !== 'start') continue;
    const fromNode = nodes.get(edge.from)!;
    const toNode = nodes.get(edge.to)!;
    outCount.set(edge.from, (outCount.get(edge.from) ?? 0) + edge.count);
    if (isPersonToSession(edge, nodes)) {
      firstMax = Math.max(firstMax, edge.count);
    } else {
      layerOut.set(edge.from, (layerOut.get(edge.from) ?? 0) + edge.count);
      agentIn.set(edge.to, (agentIn.get(edge.to) ?? 0) + edge.count);
    }
    if (fromNode.kind !== 'agent') fromNode.live += edge.live;
    if (toNode.kind === 'agent') toNode.live += edge.live;
  }
  for (const [id, node] of nodes) {
    node.count = (node.kind === 'agent' ? agentIn.get(id) : outCount.get(id)) ?? 0;
  }

  const secondUnit = Math.min(small ? 2 : 3, 34 / Math.max(1, ...layerOut.values()), (small ? 80 : 112) / Math.max(1, ...agentIn.values()));
  const firstUnit = Math.min(3, MAX_START_THICK / firstMax);
  const maxLetter = small ? MAX_LETTER_THICK_SMALL : MAX_LETTER_THICK_DESKTOP;
  for (const edge of edges) {
    edge.thick = edge.kind === 'letter'
      ? round1(Math.min(maxLetter, 1.6 + 0.45 * Math.sqrt(edge.count)))
      : round1(Math.min(MAX_START_THICK, Math.max(1.5, edge.count * (isPersonToSession(edge, nodes) ? firstUnit : secondUnit))));
  }
}

function computeColumnGeometry(
  width: number,
  small: boolean,
  columns: LayoutNode[][],
  edges: LayoutEdge[],
  nodes: Map<string, LayoutNode>,
): ColumnGeom {
  const activeCols = ([0, 1, 2] as Column[]).filter(col => columns[col]!.length > 0);
  const firstCol = activeCols[0] ?? 0;
  const lastCol = activeCols[activeCols.length - 1] ?? 2;
  let hasLeftOuter = false;
  let hasRightOuter = false;
  for (const edge of edges) {
    const colA = nodes.get(edge.from)!.column;
    if (colA !== nodes.get(edge.to)!.column) continue;
    if (activeCols.length === 1 || colA === lastCol) hasRightOuter = true;
    else if (colA === firstCol) hasLeftOuter = true;
  }

  const leftArcRoom = hasLeftOuter ? (small ? 22 : 48) : 4;
  const rightArcRoom = hasRightOuter ? (small ? 22 : 48) : 4;
  const innerW = Math.max(220, width - leftArcRoom - rightArcRoom);
  const x: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };
  const w: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };

  if (activeCols.length === 3) {
    const tier = small ? 'small' : width < 760 ? 'mid' : 'wide';
    const [baseW0, w1, w2] = THREE_COL_WIDTHS[tier];
    const wideCol0 = small && columns[0]!.some(node => Boolean(node.grouped));
    const w0 = wideCol0 ? 60 : baseW0;
    const gap01 = Math.round((innerW - w0 - w1 - w2) * 0.48);
    x[0] = leftArcRoom;
    w[0] = w0;
    x[1] = leftArcRoom + w0 + gap01;
    w[1] = w1;
    x[2] = width - rightArcRoom - w2;
    w[2] = w2;
  } else if (activeCols.length === 2) {
    const [leftCol, rightCol] = activeCols as [Column, Column];
    w[leftCol] = small ? 104 : 168;
    w[rightCol] = small ? 96 : 176;
    x[leftCol] = leftArcRoom;
    x[rightCol] = width - rightArcRoom - w[rightCol];
  } else if (activeCols.length === 1) {
    const onlyCol = activeCols[0]!;
    w[onlyCol] = Math.min(small ? 180 : 220, innerW);
    x[onlyCol] = leftArcRoom;
  }
  return { x, w, leftArcRoom, rightArcRoom, activeCols };
}

function classifyEdges(
  edges: LayoutEdge[],
  nodes: Map<string, LayoutNode>,
  activeCols: Column[],
): { cross: CrossEdge[]; sameCol: LayoutEdge[] } {
  const activeIndex = new Map<Column, number>();
  activeCols.forEach((col, index) => activeIndex.set(col, index));
  const cross: CrossEdge[] = [];
  const sameCol: LayoutEdge[] = [];
  for (const edge of edges) {
    const fromNode = nodes.get(edge.from)!;
    const toNode = nodes.get(edge.to)!;
    const idxFrom = activeIndex.get(fromNode.column)!;
    const idxTo = activeIndex.get(toNode.column)!;
    if (idxFrom === idxTo) {
      sameCol.push(edge);
      continue;
    }
    const left = idxFrom < idxTo ? fromNode : toNode;
    const right = idxFrom < idxTo ? toNode : fromNode;
    cross.push({ edge, left, right, skip: Math.abs(idxFrom - idxTo) === 2 });
  }
  return { cross, sameCol };
}

function baseNodeHeight(kind: LinkNode['kind'], small: boolean, compact: boolean): number {
  if (kind === 'person') return small ? 48 : 40;
  if (kind === 'agent') return small ? 36 : 40;
  if (kind === 'timer' || kind === 'event') return 28;
  return compact ? 42 : 34;
}

function fitLabel(node: LayoutNode, small: boolean, scale: number): string {
  const nameSize = (small ? 12 : 13) * scale;
  const tinySize = (small ? 11 : 11.5) * scale;
  const livePad = node.live > 0 ? 16 : 0;
  if (node.kind === 'person' && !node.grouped) {
    const budget = small ? node.w + 10 : node.w - 52;
    return clipText(node.name, budget, small ? tinySize : nameSize);
  }
  if (node.kind === 'agent' && !node.grouped) {
    const budget = small ? node.w - 18 - livePad : node.w - 50 - livePad;
    return clipText(node.name, budget, nameSize);
  }
  const soft = node.kind === 'timer' || node.kind === 'event' || Boolean(node.grouped);
  const countBudget = !small && node.count > 0 ? textWidth(String(node.count), tinySize) + 12 : 0;
  const sidePad = small ? (node.column === 0 ? 4 : 18) : 24;
  const budget = node.w - sidePad - countBudget - livePad;
  return clipText(node.name, budget, soft ? tinySize : nameSize);
}

function edgeStacks(cross: CrossEdge[]): { left: Map<string, number>; right: Map<string, number> } {
  const left = new Map<string, number>();
  const right = new Map<string, number>();
  for (const item of cross) {
    right.set(item.left.id, (right.get(item.left.id) ?? 0) + item.edge.thick);
    left.set(item.right.id, (left.get(item.right.id) ?? 0) + item.edge.thick);
  }
  return { left, right };
}

function placeNodeBoxes(
  columns: LayoutNode[][],
  cross: CrossEdge[],
  geom: ColumnGeom,
  { small, compact, scale }: { small: boolean; compact: boolean; scale: number },
): Placement {
  const stacks = edgeStacks(cross);
  const pitch = compact ? 16 : 8;
  const colHeights: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };
  for (const col of geom.activeCols) {
    let sum = 0;
    for (const node of columns[col]!) {
      const base = baseNodeHeight(node.kind, small, compact);
      const needed = Math.ceil(Math.max(stacks.left.get(node.id) ?? 0, stacks.right.get(node.id) ?? 0)) + 8;
      const narrowPerson = small && col === 0 && node.kind === 'person' && !node.grouped;
      const boxW = narrowPerson ? Math.min(34, geom.w[col]) : geom.w[col];
      node.w = round1(boxW);
      node.h = round1(Math.max(base, needed));
      node.x = round1(geom.x[col] + (geom.w[col] - boxW) / 2);
      sum += node.h;
    }
    colHeights[col] = sum + Math.max(0, columns[col]!.length - 1) * pitch;
  }

  const bodyH = Math.max(40, ...geom.activeCols.map(col => colHeights[col]));
  for (const col of geom.activeCols) {
    let cursorY = (bodyH - colHeights[col]) / 2;
    for (const node of columns[col]!) {
      node.y = cursorY;
      cursorY += node.h + pitch;
    }
  }

  const skips = cross.filter(item => item.skip);
  const col1TopRaw = (bodyH - colHeights[1]) / 2;
  const topPad = skips.length > 0 ? Math.max(6, 10 + skips.length * 12 - col1TopRaw) : 6;
  const bottomPad = 6;
  for (const col of geom.activeCols) {
    for (const node of columns[col]!) {
      node.y = round1(node.y + topPad);
      node.label = fitLabel(node, small, scale);
    }
  }
  return { skips, col1Top: topPad + col1TopRaw, totalHeight: Math.ceil(topPad + bodyH + bottomPad) };
}

function centerY(node: LayoutNode): number {
  return node.y + node.h / 2;
}

function staggerPorts(cross: CrossEdge[], side: 'left' | 'right'): Map<string, number> {
  const groups = new Map<LayoutNode, CrossEdge[]>();
  for (const item of cross) {
    const host = side === 'left' ? item.left : item.right;
    const list = groups.get(host) ?? [];
    list.push(item);
    groups.set(host, list);
  }
  const ports = new Map<string, number>();
  for (const [host, rows] of groups) {
    rows.sort((a, b) => {
      const otherA = side === 'left' ? a.right : a.left;
      const otherB = side === 'left' ? b.right : b.left;
      const diff = centerY(otherA) - centerY(otherB);
      return Math.abs(diff) > 1e-6 ? diff : compareText(a.edge.id, b.edge.id);
    });
    const totalThick = rows.reduce((sum, item) => sum + item.edge.thick, 0);
    let cursor = centerY(host) - totalThick / 2;
    for (const item of rows) {
      ports.set(item.edge.id, cursor + item.edge.thick / 2);
      cursor += item.edge.thick;
    }
  }
  return ports;
}

function crossEdgePath(
  item: CrossEdge,
  y1: number,
  y2: number,
  laneY: number | undefined,
  geom: ColumnGeom,
): string {
  const x1 = item.left.x + item.left.w;
  const colRight = geom.x[item.left.column] + geom.w[item.left.column];
  const sx = Math.max(x1, colRight);
  const stub = sx > x1 ? `L${pt(sx, y1)}` : '';
  const x2 = item.right.x;
  if (!item.skip || laneY === undefined) {
    const bend = (x2 - sx) * 0.5;
    return [
      `M${pt(x1, y1)}${stub}`,
      `C${pt(sx + bend, y1)} ${pt(x2 - bend, y2)} ${pt(x2, y2)}`,
    ].join('');
  }
  const col1X = geom.x[1];
  const col1Right = geom.x[1] + geom.w[1];
  const g1 = (sx + col1X) / 2;
  const g2 = (col1Right + x2) / 2;
  const m1 = (sx + g1) / 2;
  const m2 = (g2 + x2) / 2;
  return [
    `M${pt(x1, y1)}${stub}`,
    `C${pt(m1, y1)} ${pt(m1, laneY)} ${pt(g1, laneY)}`,
    `L${pt(g2, laneY)}`,
    `C${pt(m2, laneY)} ${pt(m2, y2)} ${pt(x2, y2)}`,
  ].join('');
}

function sameColumnPath(
  edge: LayoutEdge,
  nodes: Map<string, LayoutNode>,
  geom: ColumnGeom,
): string {
  const firstCol = geom.activeCols[0] ?? 0;
  const lastCol = geom.activeCols[geom.activeCols.length - 1] ?? 2;
  const nodeA = nodes.get(edge.from)!;
  const nodeB = nodes.get(edge.to)!;
  const top = centerY(nodeA) <= centerY(nodeB) ? nodeA : nodeB;
  const bot = top === nodeA ? nodeB : nodeA;

  let side = -1;
  let room = geom.leftArcRoom - 6;
  if (geom.activeCols.length === 1 || top.column === lastCol) {
    side = 1;
    room = geom.rightArcRoom - 6;
  } else if (top.column !== firstCol) {
    side = -1;
    room = geom.x[top.column] - (geom.x[firstCol] + geom.w[firstCol]) - 10;
  }

  const y1 = centerY(top) + Math.min(8, top.h / 4);
  const y2 = centerY(bot) - Math.min(8, bot.h / 4);
  const x1 = side > 0 ? top.x + top.w : top.x;
  const x2 = side > 0 ? bot.x + bot.w : bot.x;
  const outer = side > 0 ? geom.x[top.column] + geom.w[top.column] : geom.x[top.column];
  const bend = Math.min(Math.max(4, room / 0.75), 24 + Math.abs(y2 - y1) * 0.34);
  const ctrlX = outer + side * bend;
  const lead = x1 !== outer ? `L${pt(outer, y1)}` : '';
  const tail = x2 !== outer ? `L${pt(x2, y2)}` : '';
  return [
    `M${pt(x1, y1)}${lead}`,
    `C${pt(ctrlX, y1)} ${pt(ctrlX, y2)} ${pt(outer, y2)}${tail}`,
  ].join('');
}

function buildEdgePaths(
  cross: CrossEdge[],
  sameCol: LayoutEdge[],
  nodes: Map<string, LayoutNode>,
  geom: ColumnGeom,
  place: Placement,
): void {
  const y1Map = staggerPorts(cross, 'left');
  const y2Map = staggerPorts(cross, 'right');
  const lanes = new Map<string, number>();

  place.skips
    .sort((a, b) => centerY(b.right) - centerY(a.right) || centerY(b.left) - centerY(a.left) || compareText(a.edge.id, b.edge.id))
    .forEach((item, index) => lanes.set(item.edge.id, place.col1Top - 12 - index * 12));

  for (const item of cross) {
    item.edge.path = crossEdgePath(
      item,
      y1Map.get(item.edge.id)!,
      y2Map.get(item.edge.id)!,
      lanes.get(item.edge.id),
      geom,
    );
  }
  for (const edge of sameCol) {
    edge.path = sameColumnPath(edge, nodes, geom);
  }
}

export function layoutGraph(data: GraphData, options: GraphOptions = {}): GraphLayout {
  const width = Math.max(280, Math.round(options.width ?? DEFAULT_WIDTH));
  const small = width < 520;
  const scale = options.scale ?? 1;
  const { nodes, columns, edges } = capColumns(data);

  if (edges.length === 0) {
    return { width, height: 0, small, nodes: [], edges: [] };
  }

  runBarycenterPasses(columns, edges);
  markFaintEdges(edges, nodes, Boolean(options.showAll));
  assignCountsAndThickness(nodes, edges, small);

  const geom = computeColumnGeometry(width, small, columns, edges, nodes);
  const { cross, sameCol } = classifyEdges(edges, nodes, geom.activeCols);
  const place = placeNodeBoxes(columns, cross, geom, { small, compact: Boolean(options.compact), scale });
  buildEdgePaths(cross, sameCol, nodes, geom, place);

  const orderedNodes = geom.activeCols.flatMap(col => columns[col]!);
  return { width, height: place.totalHeight, small, nodes: orderedNodes, edges };
}

export function ownedIds(layout: GraphLayout, id: string): Set<string> {
  const nodeById = new Map(layout.nodes.map(node => [node.id, node]));
  const owned = new Set<string>([id]);
  if (nodeById.get(id)?.kind === 'person') {
    for (const edge of layout.edges) {
      if (isPersonToSession(edge, nodeById) && edge.from === id) owned.add(edge.to);
    }
  }
  return owned;
}

export function litIds(layout: GraphLayout, pick: string | null): ReadonlySet<string> | null {
  if (!pick) return null;
  const owned = ownedIds(layout, pick);
  const lit = new Set<string>([pick]);
  for (const edge of layout.edges) {
    if (edge.id === pick || owned.has(edge.from) || owned.has(edge.to)) {
      lit.add(edge.id);
      lit.add(edge.from);
      lit.add(edge.to);
    }
  }
  return lit;
}
