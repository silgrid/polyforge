import type {
  Column,
  GraphLayout,
  GraphOptions,
  GraphTableRow,
  LayoutEdge,
  LayoutNode,
  LinkLetter,
  LinksReply,
  LinkNode,
  LinkStart,
} from './types.ts';

export const MANY_LINES = 24;
export const MAIN_STARTS = 14;
export const MAIN_LETTERS = 6;
export const MAX_COLUMN_NODES = 14;

const MAX_START_THICK = 12;
const MAX_LETTER_THICK_DESKTOP = 5;
const MAX_LETTER_THICK_SMALL = 3.5;
const DEFAULT_WIDTH = 720;

type RawNode = LinkNode & {
  column: Column;
  grouped?: number;
  members?: string[];
};

type RawEdge = {
  id: string;
  kind: 'start' | 'letter';
  from: string;
  to: string;
  count: number;
  live: number;
  thick: number;
  faintable: boolean;
  faint: boolean;
  starts: LinkStart[];
  letters: LinkLetter[];
};

type Box = { x: number; y: number; w: number; h: number };

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function columnOf(kind: LinkNode['kind']): Column {
  if (kind === 'person' || kind === 'timer') return 0;
  if (kind === 'session') return 1;
  return 2;
}

function kindOrder(kind: LinkNode['kind']): number {
  if (kind === 'person') return 0;
  if (kind === 'timer') return 1;
  if (kind === 'session') return 2;
  return 3;
}

function columnPrimaryKind(column: Column): LinkNode['kind'] {
  if (column === 0) return 'person';
  if (column === 1) return 'session';
  return 'agent';
}

function textWidth(text: string, size: number): number {
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 255 ? 1 : 0.58;
  }
  return units * size;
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

function resolveRawNodes(data: LinksReply): Map<string, RawNode> {
  const byId = new Map<string, RawNode>();
  for (const node of data.nodes) {
    byId.set(node.id, { ...node, column: columnOf(node.kind) });
  }
  const ensure = (id: string) => {
    if (!byId.has(id)) {
      byId.set(id, { id, kind: 'session', name: id, column: 1 });
    }
  };
  for (const item of data.starts) {
    if (item.from !== item.to) {
      ensure(item.from);
      ensure(item.to);
    }
  }
  for (const item of data.letters) {
    if (item.from !== item.to) {
      ensure(item.from);
      ensure(item.to);
    }
  }
  return byId;
}

function aggregateEdges(starts: LinkStart[], letters: LinkLetter[]): RawEdge[] {
  const map = new Map<string, RawEdge>();
  const getEdge = (kind: 'start' | 'letter', from: string, to: string): RawEdge => {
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
        faintable: false,
        faint: false,
        starts: [],
        letters: [],
      };
      map.set(id, found);
    }
    return found;
  };

  for (const item of starts) {
    if (item.from === item.to) continue;
    const edge = getEdge('start', item.from, item.to);
    edge.starts.push(item);
    edge.count += 1;
    if (item.live) edge.live += 1;
  }

  for (const item of letters) {
    if (item.from === item.to) continue;
    const pair = compareText(item.from, item.to) <= 0 ? [item.from, item.to] : [item.to, item.from];
    const edge = getEdge('letter', pair[0]!, pair[1]!);
    edge.letters.push(item);
    edge.count += 1;
  }

  const list = [...map.values()];
  for (const edge of list) {
    edge.starts.sort((a, b) => a.at - b.at || compareText(a.session, b.session));
    edge.letters.sort((a, b) => a.at - b.at || compareText(a.session, b.session));
  }
  list.sort((a, b) => compareText(a.id, b.id));
  return list;
}

function degreeMap(edges: RawEdge[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const edge of edges) {
    totals.set(edge.from, (totals.get(edge.from) ?? 0) + edge.count);
    totals.set(edge.to, (totals.get(edge.to) ?? 0) + edge.count);
  }
  return totals;
}

function capColumns(
  allNodes: Map<string, RawNode>,
  starts: LinkStart[],
  letters: LinkLetter[],
): { nodes: Map<string, RawNode>; columns: RawNode[][]; edges: RawEdge[] } {
  const initialEdges = aggregateEdges(starts, letters);
  const degrees = degreeMap(initialEdges);
  const activeIds = new Set<string>(degrees.keys());
  const byCol: RawNode[][] = [[], [], []];

  for (const id of activeIds) {
    const node = allNodes.get(id)!;
    byCol[node.column]!.push(node);
  }

  const remap = new Map<string, string>();
  const keptNodes = new Map<string, RawNode>();
  const columns: RawNode[][] = [[], [], []];

  for (const col of [0, 1, 2] as Column[]) {
    const list = byCol[col]!;
    list.sort((a, b) => {
      const diff = (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0);
      if (diff !== 0) return diff;
      const kindDiff = kindOrder(a.kind) - kindOrder(b.kind);
      if (kindDiff !== 0) return kindDiff;
      const nameDiff = compareText(a.name, b.name);
      if (nameDiff !== 0) return nameDiff;
      return compareText(a.id, b.id);
    });

    if (list.length <= MAX_COLUMN_NODES) {
      for (const node of list) {
        keptNodes.set(node.id, node);
        columns[col]!.push(node);
      }
      continue;
    }

    const head = list.slice(0, MAX_COLUMN_NODES - 1);
    const tail = list.slice(MAX_COLUMN_NODES - 1);
    const members = tail.map(node => node.id).sort(compareText);
    const groupedId = `__other__:${col}`;
    const groupedNode: RawNode = {
      id: groupedId,
      kind: columnPrimaryKind(col),
      name: `另外 ${tail.length} 个`,
      column: col,
      grouped: tail.length,
      members,
    };

    for (const node of head) {
      keptNodes.set(node.id, node);
      columns[col]!.push(node);
    }
    for (const node of tail) {
      remap.set(node.id, groupedId);
    }
    keptNodes.set(groupedId, groupedNode);
    columns[col]!.push(groupedNode);
  }

  if (remap.size === 0) {
    return { nodes: keptNodes, columns, edges: initialEdges };
  }

  const mappedStarts: LinkStart[] = [];
  for (const item of starts) {
    const from = remap.get(item.from) ?? item.from;
    const to = remap.get(item.to) ?? item.to;
    if (from === to) continue;
    mappedStarts.push({ ...item, from, to });
  }
  const mappedLetters: LinkLetter[] = [];
  for (const item of letters) {
    const from = remap.get(item.from) ?? item.from;
    const to = remap.get(item.to) ?? item.to;
    if (from === to) continue;
    mappedLetters.push({ ...item, from, to });
  }

  const finalEdges = aggregateEdges(mappedStarts, mappedLetters);
  const finalActive = new Set<string>();
  for (const edge of finalEdges) {
    finalActive.add(edge.from);
    finalActive.add(edge.to);
  }
  for (const col of [0, 1, 2] as Column[]) {
    columns[col] = columns[col]!.filter(node => finalActive.has(node.id));
  }
  return { nodes: keptNodes, columns, edges: finalEdges };
}

function reorderColumn(
  target: RawNode[],
  refCols: RawNode[][],
  edges: RawEdge[],
  degrees: Map<string, number>,
): RawNode[] {
  if (target.length <= 1) return target;
  const fixed = target.filter(node => Boolean(node.grouped));
  const movable = target.filter(node => !node.grouped);
  if (movable.length <= 1) return [...movable, ...fixed];

  const refPos = new Map<string, number>();
  for (const col of refCols) {
    const denom = Math.max(1, col.length - 1);
    col.forEach((node, index) => {
      refPos.set(node.id, col.length === 1 ? 0.5 : index / denom);
    });
  }

  const currentPos = new Map<string, number>();
  const denom = Math.max(1, movable.length - 1);
  movable.forEach((node, index) => {
    currentPos.set(node.id, index / denom);
  });

  const weightSum = new Map<string, number>();
  const posSum = new Map<string, number>();
  for (const edge of edges) {
    if (refPos.has(edge.from) && currentPos.has(edge.to)) {
      weightSum.set(edge.to, (weightSum.get(edge.to) ?? 0) + edge.count);
      posSum.set(edge.to, (posSum.get(edge.to) ?? 0) + refPos.get(edge.from)! * edge.count);
    }
    if (refPos.has(edge.to) && currentPos.has(edge.from)) {
      weightSum.set(edge.from, (weightSum.get(edge.from) ?? 0) + edge.count);
      posSum.set(edge.from, (posSum.get(edge.from) ?? 0) + refPos.get(edge.to)! * edge.count);
    }
  }

  const scoreOf = (node: RawNode): number => {
    const totalW = weightSum.get(node.id) ?? 0;
    if (totalW > 0) return posSum.get(node.id)! / totalW;
    return currentPos.get(node.id)!;
  };

  const sorted = [...movable].sort((a, b) => {
    const diff = scoreOf(a) - scoreOf(b);
    if (Math.abs(diff) > 1e-6) return diff;
    const degDiff = (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0);
    if (degDiff !== 0) return degDiff;
    return compareText(a.id, b.id);
  });
  return [...sorted, ...fixed];
}

function runBarycenterPasses(columns: RawNode[][], edges: RawEdge[]): void {
  const degrees = degreeMap(edges);
  columns[1] = reorderColumn(columns[1]!, [columns[0]!], edges, degrees);
  columns[2] = reorderColumn(columns[2]!, [columns[1]!, columns[0]!], edges, degrees);
  columns[1] = reorderColumn(columns[1]!, [columns[2]!], edges, degrees);
  columns[0] = reorderColumn(columns[0]!, [columns[1]!, columns[2]!], edges, degrees);
}

function markFaintEdges(edges: RawEdge[], showAll: boolean): { faintableCount: number; faintCount: number } {
  if (edges.length <= MANY_LINES) {
    return { faintableCount: 0, faintCount: 0 };
  }
  const starts = edges
    .filter(edge => edge.kind === 'start')
    .sort((a, b) => b.count - a.count || b.live - a.live || compareText(a.id, b.id));
  const letters = edges
    .filter(edge => edge.kind === 'letter')
    .sort((a, b) => b.count - a.count || compareText(a.id, b.id));

  let faintableCount = 0;
  for (let i = MAIN_STARTS; i < starts.length; i++) {
    const edge = starts[i]!;
    if (edge.live === 0) {
      edge.faintable = true;
      faintableCount += 1;
    }
  }
  for (let i = MAIN_LETTERS; i < letters.length; i++) {
    const edge = letters[i]!;
    edge.faintable = true;
    faintableCount += 1;
  }

  let faintCount = 0;
  for (const edge of edges) {
    edge.faint = !showAll && edge.faintable;
    if (edge.faint) faintCount += 1;
  }
  return { faintableCount, faintCount };
}

function assignThickness(edges: RawEdge[], small: boolean): void {
  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind !== 'start') continue;
    outCount.set(edge.from, (outCount.get(edge.from) ?? 0) + edge.count);
    inCount.set(edge.to, (inCount.get(edge.to) ?? 0) + edge.count);
  }
  const maxOut = Math.max(1, ...outCount.values());
  const maxIn = Math.max(1, ...inCount.values());
  const unit = Math.min(small ? 2 : 3, 34 / maxOut, (small ? 80 : 112) / maxIn);
  const maxLetter = small ? MAX_LETTER_THICK_SMALL : MAX_LETTER_THICK_DESKTOP;

  for (const edge of edges) {
    if (edge.kind === 'start') {
      edge.thick = round1(Math.min(MAX_START_THICK, Math.max(1.5, edge.count * unit)));
    } else {
      edge.thick = round1(Math.min(maxLetter, 1.6 + 0.45 * Math.sqrt(edge.count)));
    }
  }
}

type ColumnGeom = {
  x: Record<Column, number>;
  w: Record<Column, number>;
  leftArcRoom: number;
  rightArcRoom: number;
  activeCols: Column[];
};

function computeColumnGeometry(
  width: number,
  small: boolean,
  columns: RawNode[][],
  edges: RawEdge[],
  nodes: Map<string, RawNode>,
): ColumnGeom {
  const activeCols = ([0, 1, 2] as Column[]).filter(col => columns[col]!.length > 0);
  const firstCol = activeCols[0] ?? 0;
  const lastCol = activeCols[activeCols.length - 1] ?? 2;

  let hasLeftOuter = false;
  let hasRightOuter = false;
  for (const edge of edges) {
    const colA = nodes.get(edge.from)!.column;
    const colB = nodes.get(edge.to)!.column;
    if (colA !== colB) continue;
    if (activeCols.length === 1 || colA === lastCol) {
      hasRightOuter = true;
    } else if (colA === firstCol) {
      hasLeftOuter = true;
    }
  }

  const leftArcRoom = hasLeftOuter ? (small ? 22 : 48) : 4;
  const rightArcRoom = hasRightOuter ? (small ? 22 : 48) : 4;
  const innerW = Math.max(220, width - leftArcRoom - rightArcRoom);
  const x: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };
  const w: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };

  if (activeCols.length === 3) {
    let w0 = small ? Math.min(46, Math.floor(innerW * 0.16)) : Math.min(124, Math.floor(innerW * 0.21));
    let w1 = small ? Math.min(90, Math.floor(innerW * 0.3)) : Math.min(144, Math.floor(innerW * 0.25));
    let w2 = small ? Math.min(84, Math.floor(innerW * 0.28)) : Math.min(150, Math.floor(innerW * 0.26));
    const minGap = small ? 28 : 64;
    const maxBoxes = Math.max(120, innerW - minGap * 2);
    if (w0 + w1 + w2 > maxBoxes) {
      const scale = maxBoxes / (w0 + w1 + w2);
      w0 = Math.floor(w0 * scale);
      w1 = Math.floor(w1 * scale);
      w2 = Math.floor(w2 * scale);
    }
    const slack = innerW - w0 - w1 - w2;
    const gap01 = Math.round(slack * 0.48);
    x[0] = leftArcRoom;
    w[0] = w0;
    x[1] = leftArcRoom + w0 + gap01;
    w[1] = w1;
    x[2] = width - rightArcRoom - w2;
    w[2] = w2;
  } else if (activeCols.length === 2) {
    const leftCol = activeCols[0]!;
    const rightCol = activeCols[1]!;
    let wL = small ? Math.min(108, Math.floor(innerW * 0.36)) : Math.min(168, Math.floor(innerW * 0.32));
    let wR = small ? Math.min(108, Math.floor(innerW * 0.36)) : Math.min(176, Math.floor(innerW * 0.32));
    const minGap = small ? 36 : 72;
    if (wL + wR > innerW - minGap) {
      const scale = (innerW - minGap) / (wL + wR);
      wL = Math.floor(wL * scale);
      wR = Math.floor(wR * scale);
    }
    x[leftCol] = leftArcRoom;
    w[leftCol] = wL;
    x[rightCol] = width - rightArcRoom - wR;
    w[rightCol] = wR;
  } else if (activeCols.length === 1) {
    const onlyCol = activeCols[0]!;
    w[onlyCol] = Math.min(small ? 180 : 220, innerW);
    x[onlyCol] = leftArcRoom;
  }

  return { x, w, leftArcRoom, rightArcRoom, activeCols };
}

function baseNodeHeight(kind: LinkNode['kind'], small: boolean, compact: boolean): number {
  if (kind === 'person') return small ? 48 : 40;
  if (kind === 'agent') return small ? 36 : 40;
  if (kind === 'timer') return 28;
  return compact ? 42 : 34;
}

function computeDisplayCounts(
  nodes: Map<string, RawNode>,
  edges: RawEdge[],
): { count: Map<string, number>; live: Map<string, number> } {
  const startOut = new Map<string, number>();
  const startIn = new Map<string, number>();
  const totalAny = new Map<string, number>();
  const liveOut = new Map<string, number>();
  const liveIn = new Map<string, number>();

  for (const edge of edges) {
    totalAny.set(edge.from, (totalAny.get(edge.from) ?? 0) + edge.count);
    totalAny.set(edge.to, (totalAny.get(edge.to) ?? 0) + edge.count);
    if (edge.kind === 'start') {
      startOut.set(edge.from, (startOut.get(edge.from) ?? 0) + edge.count);
      startIn.set(edge.to, (startIn.get(edge.to) ?? 0) + edge.count);
      liveOut.set(edge.from, (liveOut.get(edge.from) ?? 0) + edge.live);
      liveIn.set(edge.to, (liveIn.get(edge.to) ?? 0) + edge.live);
    }
  }

  const count = new Map<string, number>();
  const live = new Map<string, number>();
  for (const [id, node] of nodes) {
    if (node.kind === 'agent') {
      count.set(id, startIn.get(id) ?? totalAny.get(id) ?? 0);
      live.set(id, liveIn.get(id) ?? 0);
    } else if (node.kind === 'person' || node.kind === 'timer') {
      count.set(id, startOut.get(id) ?? totalAny.get(id) ?? 0);
      live.set(id, liveOut.get(id) ?? 0);
    } else {
      const out = startOut.get(id) ?? 0;
      count.set(id, out > 0 ? out : (startIn.get(id) ?? totalAny.get(id) ?? 0));
      live.set(id, liveOut.get(id) ?? 0);
    }
  }
  return { count, live };
}

function fitLabel(node: RawNode, w: number, small: boolean, count: number, live: number): string {
  const livePad = live > 0 ? 16 : 0;
  if (node.kind === 'person') {
    const budget = small ? w - 4 : w - 42 - 10;
    return clipText(node.name, budget, small ? 11 : 13);
  }
  if (node.kind === 'agent' && !node.grouped) {
    const budget = small ? w - 18 - livePad : w - 40 - 10 - livePad;
    return clipText(node.name, budget, small ? 12 : 13);
  }
  const fontSize = node.kind === 'timer' || node.grouped ? 11.5 : 13;
  const countBudget = !small && count > 0 ? textWidth(String(count), 11.5) + 12 : 0;
  const budget = small ? w - 18 - livePad : w - 24 - countBudget - livePad;
  return clipText(node.name, budget, fontSize);
}

function isSkipColumnEdge(
  edge: RawEdge,
  nodes: Map<string, RawNode>,
  activeIndex: Map<Column, number>,
): boolean {
  const idxA = activeIndex.get(nodes.get(edge.from)!.column)!;
  const idxB = activeIndex.get(nodes.get(edge.to)!.column)!;
  return Math.abs(idxA - idxB) === 2;
}

type CrossEdge = {
  edge: RawEdge;
  leftId: string;
  rightId: string;
  skip: boolean;
};

function staggerPorts(
  crossEdges: CrossEdge[],
  side: 'left' | 'right',
  centerY: (id: string) => number,
): Map<string, number> {
  const groups = new Map<string, CrossEdge[]>();
  for (const item of crossEdges) {
    const host = side === 'left' ? item.leftId : item.rightId;
    const list = groups.get(host) ?? [];
    list.push(item);
    groups.set(host, list);
  }
  const ports = new Map<string, number>();
  for (const [host, rows] of groups) {
    rows.sort((a, b) => {
      const otherA = side === 'left' ? a.rightId : a.leftId;
      const otherB = side === 'left' ? b.rightId : b.leftId;
      const diff = centerY(otherA) - centerY(otherB);
      if (Math.abs(diff) > 1e-6) return diff;
      return compareText(a.edge.id, b.edge.id);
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

function assignSkipLanes(
  crossEdges: CrossEdge[],
  centerY: (id: string) => number,
  topPad: number,
  bodyH: number,
): Map<string, number> {
  const midY = topPad + bodyH / 2;
  const topSkips = crossEdges
    .filter(item => item.skip && (centerY(item.leftId) + centerY(item.rightId)) / 2 < midY)
    .sort((a, b) => centerY(a.leftId) - centerY(b.leftId) || compareText(a.edge.id, b.edge.id));
  const bottomSkips = crossEdges
    .filter(item => item.skip && (centerY(item.leftId) + centerY(item.rightId)) / 2 >= midY)
    .sort((a, b) => centerY(b.leftId) - centerY(a.leftId) || compareText(a.edge.id, b.edge.id));

  const lanes = new Map<string, number>();
  topSkips.forEach((item, index) => {
    lanes.set(item.edge.id, topPad - 12 - index * 12);
  });
  bottomSkips.forEach((item, index) => {
    lanes.set(item.edge.id, topPad + bodyH + 12 + index * 12);
  });
  return lanes;
}

function crossEdgePath(
  item: CrossEdge,
  boxes: Map<string, Box>,
  y1: number,
  y2: number,
  laneY: number | undefined,
  col1X: number,
  col1Right: number,
): string {
  const leftBox = boxes.get(item.leftId)!;
  const rightBox = boxes.get(item.rightId)!;
  const x1 = leftBox.x + leftBox.w;
  const x2 = rightBox.x;
  if (!item.skip || laneY === undefined) {
    const bend = (x2 - x1) * 0.5;
    return `M${round1(x1)} ${round1(y1)}C${round1(x1 + bend)} ${round1(y1)} ${round1(x2 - bend)} ${round1(y2)} ${round1(x2)} ${round1(y2)}`;
  }
  const g1 = (x1 + col1X) / 2;
  const g2 = (col1Right + x2) / 2;
  const m1 = (x1 + g1) / 2;
  const m2 = (g2 + x2) / 2;
  return `M${round1(x1)} ${round1(y1)}C${round1(m1)} ${round1(y1)} ${round1(m1)} ${round1(laneY)} ${round1(g1)} ${round1(laneY)}L${round1(g2)} ${round1(laneY)}C${round1(m2)} ${round1(laneY)} ${round1(m2)} ${round1(y2)} ${round1(x2)} ${round1(y2)}`;
}

function sameColumnPath(
  edge: RawEdge,
  col: Column,
  boxes: Map<string, Box>,
  geom: ColumnGeom,
  centerY: (id: string) => number,
): string {
  const firstCol = geom.activeCols[0] ?? 0;
  const lastCol = geom.activeCols[geom.activeCols.length - 1] ?? 2;
  const boxA = boxes.get(edge.from)!;
  const boxB = boxes.get(edge.to)!;
  const topBox = centerY(edge.from) <= centerY(edge.to) ? boxA : boxB;
  const botBox = topBox === boxA ? boxB : boxA;

  let side = -1;
  let room = geom.leftArcRoom - 6;
  if (geom.activeCols.length === 1 || col === lastCol) {
    side = 1;
    room = geom.rightArcRoom - 6;
  } else if (col !== firstCol) {
    side = -1;
    room = geom.x[col] - (geom.x[firstCol] + geom.w[firstCol]) - 10;
  }

  const insetTop = Math.min(8, topBox.h / 4);
  const insetBot = Math.min(8, botBox.h / 4);
  const y1 = topBox.y + topBox.h / 2 + insetTop;
  const y2 = botBox.y + botBox.h / 2 - insetBot;
  const edgeX = side > 0 ? topBox.x + topBox.w : topBox.x;
  const maxBend = Math.max(4, room / 0.75);
  const bend = Math.min(maxBend, 24 + Math.abs(y2 - y1) * 0.34);
  const ctrlX = edgeX + side * bend;
  return `M${round1(edgeX)} ${round1(y1)}C${round1(ctrlX)} ${round1(y1)} ${round1(ctrlX)} ${round1(y2)} ${round1(edgeX)} ${round1(y2)}`;
}

function buildEdgePaths(
  edges: RawEdge[],
  nodes: Map<string, RawNode>,
  boxes: Map<string, Box>,
  geom: ColumnGeom,
  topPad: number,
  bodyH: number,
): Map<string, string> {
  const activeIndex = new Map<Column, number>();
  geom.activeCols.forEach((col, index) => activeIndex.set(col, index));
  const centerY = (id: string) => {
    const box = boxes.get(id)!;
    return box.y + box.h / 2;
  };

  const crossEdges: CrossEdge[] = [];
  const sameColEdges: RawEdge[] = [];
  for (const edge of edges) {
    const idxFrom = activeIndex.get(nodes.get(edge.from)!.column)!;
    const idxTo = activeIndex.get(nodes.get(edge.to)!.column)!;
    if (idxFrom === idxTo) {
      sameColEdges.push(edge);
      continue;
    }
    const leftId = idxFrom < idxTo ? edge.from : edge.to;
    const rightId = idxFrom < idxTo ? edge.to : edge.from;
    crossEdges.push({ edge, leftId, rightId, skip: Math.abs(idxFrom - idxTo) === 2 });
  }

  const y1Map = staggerPorts(crossEdges, 'left', centerY);
  const y2Map = staggerPorts(crossEdges, 'right', centerY);
  const lanes = assignSkipLanes(crossEdges, centerY, topPad, bodyH);
  const paths = new Map<string, string>();
  const col1X = geom.x[1];
  const col1Right = geom.x[1] + geom.w[1];

  for (const item of crossEdges) {
    const d = crossEdgePath(
      item,
      boxes,
      y1Map.get(item.edge.id)!,
      y2Map.get(item.edge.id)!,
      lanes.get(item.edge.id),
      col1X,
      col1Right,
    );
    paths.set(item.edge.id, d);
  }
  for (const edge of sameColEdges) {
    const col = nodes.get(edge.from)!.column;
    paths.set(edge.id, sameColumnPath(edge, col, boxes, geom, centerY));
  }
  return paths;
}

function placeNodeBoxes(
  columns: RawNode[][],
  edges: RawEdge[],
  nodes: Map<string, RawNode>,
  geom: ColumnGeom,
  small: boolean,
  compact: boolean,
): { boxes: Map<string, Box>; topPad: number; bodyH: number; totalHeight: number } {
  const activeIndex = new Map<Column, number>();
  geom.activeCols.forEach((col, index) => activeIndex.set(col, index));

  const leftStack = new Map<string, number>();
  const rightStack = new Map<string, number>();
  for (const edge of edges) {
    const idxFrom = activeIndex.get(nodes.get(edge.from)!.column)!;
    const idxTo = activeIndex.get(nodes.get(edge.to)!.column)!;
    if (idxFrom === idxTo) continue;
    const leftId = idxFrom < idxTo ? edge.from : edge.to;
    const rightId = idxFrom < idxTo ? edge.to : edge.from;
    rightStack.set(leftId, (rightStack.get(leftId) ?? 0) + edge.thick);
    leftStack.set(rightId, (leftStack.get(rightId) ?? 0) + edge.thick);
  }

  const pitch = compact ? 16 : 8;
  const nodeHeights = new Map<string, number>();
  const colHeights: Record<Column, number> = { 0: 0, 1: 0, 2: 0 };

  for (const col of geom.activeCols) {
    const list = columns[col]!;
    let sum = 0;
    for (const node of list) {
      const base = baseNodeHeight(node.kind, small, compact);
      const needed = Math.ceil(Math.max(leftStack.get(node.id) ?? 0, rightStack.get(node.id) ?? 0)) + 8;
      const h = Math.max(base, needed);
      nodeHeights.set(node.id, h);
      sum += h;
    }
    colHeights[col] = sum + Math.max(0, list.length - 1) * pitch;
  }

  const bodyH = Math.max(40, ...geom.activeCols.map(col => colHeights[col]));
  const preliminaryBoxes = new Map<string, Box>();
  for (const col of geom.activeCols) {
    let cursorY = (bodyH - colHeights[col]) / 2;
    for (const node of columns[col]!) {
      const h = nodeHeights.get(node.id)!;
      preliminaryBoxes.set(node.id, { x: geom.x[col], y: cursorY, w: geom.w[col], h });
      cursorY += h + pitch;
    }
  }

  let topSkipCount = 0;
  let bottomSkipCount = 0;
  for (const edge of edges) {
    if (!isSkipColumnEdge(edge, nodes, activeIndex)) continue;
    const boxA = preliminaryBoxes.get(edge.from)!;
    const boxB = preliminaryBoxes.get(edge.to)!;
    const mid = (boxA.y + boxA.h / 2 + boxB.y + boxB.h / 2) / 2;
    if (mid < bodyH / 2) topSkipCount += 1;
    else bottomSkipCount += 1;
  }

  const topCorridor = topSkipCount > 0 ? topSkipCount * 12 + 16 : 0;
  const bottomCorridor = bottomSkipCount > 0 ? bottomSkipCount * 12 + 16 : 0;
  const topPad = 6 + topCorridor;
  const totalHeight = Math.ceil(topPad + bodyH + bottomCorridor + 6);

  const boxes = new Map<string, Box>();
  for (const [id, box] of preliminaryBoxes) {
    boxes.set(id, { ...box, y: round1(box.y + topPad) });
  }
  return { boxes, topPad, bodyH, totalHeight };
}

export function layoutGraph(data: LinksReply, options: GraphOptions = {}): GraphLayout {
  const width = Math.max(280, Math.round(options.width ?? DEFAULT_WIDTH));
  const small = width < 520;
  const showAll = Boolean(options.showAll);
  const compact = Boolean(options.compact);

  const rawNodes = resolveRawNodes(data);
  const { nodes, columns, edges } = capColumns(rawNodes, data.starts, data.letters);

  if (edges.length === 0) {
    return {
      width,
      height: 0,
      small,
      nodes: [],
      edges: [],
      totalEdges: 0,
      faintCount: 0,
      faintableCount: 0,
      table: [],
    };
  }

  runBarycenterPasses(columns, edges);
  const { faintableCount, faintCount } = markFaintEdges(edges, showAll);
  assignThickness(edges, small);

  const geom = computeColumnGeometry(width, small, columns, edges, nodes);
  const { boxes, topPad, bodyH, totalHeight } = placeNodeBoxes(columns, edges, nodes, geom, small, compact);
  const { count, live } = computeDisplayCounts(nodes, edges);
  const paths = buildEdgePaths(edges, nodes, boxes, geom, topPad, bodyH);

  const layoutNodes: LayoutNode[] = [];
  for (const col of geom.activeCols) {
    for (const node of columns[col]!) {
      const box = boxes.get(node.id)!;
      const nodeCount = count.get(node.id) ?? 0;
      const nodeLive = live.get(node.id) ?? 0;
      layoutNodes.push({
        id: node.id,
        kind: node.kind,
        name: node.name,
        label: fitLabel(node, box.w, small, nodeCount, nodeLive),
        harness: node.harness,
        column: col,
        x: round1(box.x),
        y: round1(box.y),
        w: round1(box.w),
        h: round1(box.h),
        count: nodeCount,
        live: nodeLive,
        grouped: node.grouped,
        members: node.members,
      });
    }
  }

  const layoutEdges: LayoutEdge[] = edges.map(edge => ({
    id: edge.id,
    kind: edge.kind,
    from: edge.from,
    to: edge.to,
    count: edge.count,
    live: edge.live,
    thick: edge.thick,
    faint: edge.faint,
    path: paths.get(edge.id)!,
    starts: edge.starts,
    letters: edge.letters,
  }));

  const table: GraphTableRow[] = [...layoutEdges]
    .sort((a, b) => b.count - a.count || compareText(a.id, b.id))
    .map(edge => ({
      id: edge.id,
      kind: edge.kind,
      fromId: edge.from,
      fromName: nodes.get(edge.from)!.name,
      toId: edge.to,
      toName: nodes.get(edge.to)!.name,
      count: edge.count,
      live: edge.live,
    }));

  return {
    width,
    height: totalHeight,
    small,
    nodes: layoutNodes,
    edges: layoutEdges,
    totalEdges: layoutEdges.length,
    faintCount,
    faintableCount,
    table,
  };
}

export function litIds(layout: GraphLayout, pick: string | null): ReadonlySet<string> | null {
  if (!pick) return null;
  const nodeById = new Map(layout.nodes.map(node => [node.id, node]));
  const pickedNode = nodeById.get(pick);
  const owned = new Set<string>([pick]);

  if (pickedNode?.kind === 'person') {
    for (const edge of layout.edges) {
      if (edge.kind !== 'start' || edge.from !== pick) continue;
      const target = nodeById.get(edge.to);
      if (target?.kind === 'session' || target?.kind === 'timer') {
        owned.add(edge.to);
      }
    }
  }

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
