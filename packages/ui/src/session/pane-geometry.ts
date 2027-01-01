import type { Axis, Pane, PaneNode, Split } from './pane-layout.ts';

export const dividerSize = 1;
export const minPaneHeight = 230;
export const collapsedPaneWidth = 36;

type Rect = { left: number; top: number; width: number; height: number };
export type DividerPlacement = {
  node: Split;
  rect: Rect;
  length: number;
  origin: number;
  resizable: boolean;
  hitSide: 'left' | 'right' | 'none';
  fixedFirst: number;
  flex: number;
  share: number;
};
export type Placement = { node: Pane; rect: Rect } | DividerPlacement;

type ColumnEntry = { node: PaneNode; weight: number };

function fixedColumnWidth(node: PaneNode): number {
  if (node.kind === 'pane') return node.collapsed ? collapsedPaneWidth : 0;
  if (node.axis !== 'columns') return 0;
  return fixedColumnWidth(node.first) + dividerSize + fixedColumnWidth(node.second);
}

function leftmostPane(node: PaneNode): Pane {
  return node.kind === 'pane' ? node : leftmostPane(node.first);
}

function rightmostPane(node: PaneNode): Pane {
  return node.kind === 'pane' ? node : rightmostPane(node.second);
}

const isCollapsed = (node: PaneNode) => node.kind === 'pane' && Boolean(node.collapsed);

function collectColumns(node: PaneNode, weight: number, cols: ColumnEntry[]) {
  if (node.kind === 'split' && node.axis === 'columns') {
    const share = node.ratio / 100;
    collectColumns(node.first, weight * share, cols);
    collectColumns(node.second, weight * (1 - share), cols);
    return;
  }
  cols.push({ node, weight });
}

function allocateOpen(open: ColumnEntry[], remaining: number, paneWidth: number, widths: Map<number, number>) {
  let pool = open;
  let room = remaining;
  while (pool.length) {
    const total = pool.reduce((sum, col) => sum + col.weight, 0);
    const locked = pool.filter(col => room * col.weight / total < minSize(col.node, 'columns', paneWidth));
    if (!locked.length) {
      for (const col of pool) widths.set(col.node.id, room * col.weight / total);
      break;
    }
    for (const col of locked) {
      const min = minSize(col.node, 'columns', paneWidth);
      widths.set(col.node.id, min);
      room -= min;
    }
    pool = pool.filter(col => !locked.includes(col));
  }
}

function distributeColumns(tree: PaneNode, width: number, paneWidth: number): Map<number, number> {
  const cols: ColumnEntry[] = [];
  collectColumns(tree, 1, cols);
  const widths = new Map<number, number>();
  let remaining = width - (cols.length - 1) * dividerSize;
  const open: ColumnEntry[] = [];
  for (const col of cols) {
    if (isCollapsed(col.node)) {
      widths.set(col.node.id, collapsedPaneWidth);
      remaining -= collapsedPaneWidth;
    } else {
      open.push(col);
    }
  }
  allocateOpen(open, remaining, paneWidth, widths);
  return widths;
}

function columnSpan(node: PaneNode, widths: Map<number, number>): number {
  if (node.kind === 'pane' || node.axis !== 'columns') return widths.get(node.id) ?? 0;
  return columnSpan(node.first, widths) + dividerSize + columnSpan(node.second, widths);
}

function findTopColumnSplit(node: PaneNode, id: number): Split | undefined {
  if (node.kind !== 'split' || node.axis !== 'columns') return undefined;
  if (node.id === id) return node;
  return findTopColumnSplit(node.first, id) ?? findTopColumnSplit(node.second, id);
}

function syncColumnRatios(tree: PaneNode, openWidths: Map<number, number>): PaneNode {
  const cols: ColumnEntry[] = [];
  collectColumns(tree, 1, cols);
  const openWeightSum = cols.reduce((sum, col) => sum + (isCollapsed(col.node) ? 0 : col.weight), 0);
  const openWidthSum = cols.reduce((sum, col) => sum + (isCollapsed(col.node) ? 0 : openWidths.get(col.node.id) ?? 0), 0);
  const scale = openWeightSum > 0 ? openWidthSum / openWeightSum : 0;
  const virtual = new Map<number, number>();
  for (const col of cols) {
    virtual.set(col.node.id, isCollapsed(col.node) ? col.weight * scale : openWidths.get(col.node.id) ?? 0);
  }
  function apply(node: PaneNode): { node: PaneNode; sum: number } {
    if (node.kind !== 'split' || node.axis !== 'columns') return { node, sum: virtual.get(node.id) ?? 0 };
    const left = apply(node.first);
    const right = apply(node.second);
    const sum = left.sum + right.sum;
    const ratio = sum > 0 ? 100 * left.sum / sum : node.ratio;
    const sameRatio = Math.abs(ratio - node.ratio) < 1e-9;
    const next = left.node === node.first && right.node === node.second && sameRatio
      ? node
      : { ...node, first: left.node, second: right.node, ratio, even: sameRatio ? node.even : false };
    return { node: next, sum };
  }
  return apply(tree).node;
}

export function syncShownColumns(tree: PaneNode, width: number, paneWidth: number): PaneNode {
  if (tree.kind !== 'split' || tree.axis !== 'columns') return tree;
  return syncColumnRatios(tree, distributeColumns(tree, width, paneWidth));
}

export function resizeColumns(
  tree: PaneNode, splitId: number, sharePercent: number, width: number, paneWidth: number,
): PaneNode | undefined {
  const target = findTopColumnSplit(tree, splitId);
  if (!target) return undefined;
  const leftCols: ColumnEntry[] = [];
  const rightCols: ColumnEntry[] = [];
  collectColumns(target.first, 1, leftCols);
  collectColumns(target.second, 1, rightCols);
  const leftOpen = leftCols.filter(col => !isCollapsed(col.node));
  const rightOpen = rightCols.filter(col => !isCollapsed(col.node));
  if (!leftOpen.length || !rightOpen.length) return tree;
  const current = distributeColumns(tree, width, paneWidth);
  const curLeft = leftOpen.reduce((sum, col) => sum + (current.get(col.node.id) ?? 0), 0);
  const curRight = rightOpen.reduce((sum, col) => sum + (current.get(col.node.id) ?? 0), 0);
  const flex = curLeft + curRight;
  const clamped = Math.max(20, Math.min(80, Math.round(sharePercent)));
  const minLeft = leftOpen.reduce((sum, col) => sum + minSize(col.node, 'columns', paneWidth), 0);
  const minRight = rightOpen.reduce((sum, col) => sum + minSize(col.node, 'columns', paneWidth), 0);
  const nextLeft = Math.max(minLeft, Math.min(flex * clamped / 100, flex - minRight));
  const nextRight = flex - nextLeft;
  const nextWidths = new Map(current);
  allocateOpen(leftOpen, nextLeft, paneWidth, nextWidths);
  allocateOpen(rightOpen, nextRight, paneWidth, nextWidths);
  return syncColumnRatios(tree, nextWidths);
}

function dividerHitSide(node: Split, resizable: boolean): 'left' | 'right' | 'none' {
  if (node.axis !== 'columns' || !resizable) return 'right';
  const leftCollapsed = Boolean(rightmostPane(node.first).collapsed);
  const rightCollapsed = Boolean(leftmostPane(node.second).collapsed);
  if (!rightCollapsed) return 'right';
  return leftCollapsed ? 'none' : 'left';
}

export function minSize(node: PaneNode, axis: Axis, paneWidth: number): number {
  if (node.kind === 'pane') return axis === 'columns' ? (node.collapsed ? collapsedPaneWidth : paneWidth) : minPaneHeight;
  const first = minSize(node.first, axis, paneWidth);
  const second = minSize(node.second, axis, paneWidth);
  return axis === node.axis ? first + dividerSize + second : Math.max(first, second);
}

export function placePanes(tree: PaneNode, width: number, height: number, paneWidth: number): Placement[] {
  const items: Placement[] = [];
  const topWidths = tree.kind === 'split' && tree.axis === 'columns' ? distributeColumns(tree, width, paneWidth) : undefined;
  function place(node: PaneNode, rect: Rect, columnWidths?: Map<number, number>) {
    if (node.kind === 'pane') {
      items.push({ node, rect });
      return;
    }
    const columns = node.axis === 'columns';
    const [position, size] = columns ? ['left', 'width'] as const : ['top', 'height'] as const;
    const length = rect[size];
    const available = length - dividerSize;
    const activeWidths = columns ? columnWidths : undefined;
    const fixedFirst = activeWidths ? fixedColumnWidth(node.first) : 0;
    const fixedSecond = activeWidths ? fixedColumnWidth(node.second) : 0;
    const flex = available - fixedFirst - fixedSecond;
    const minFirst = minSize(node.first, node.axis, paneWidth);
    const minSecond = minSize(node.second, node.axis, paneWidth);
    const requested = activeWidths
      ? columnSpan(node.first, activeWidths)
      : node.even
        ? (length + dividerSize) * node.ratio / 100 - dividerSize
        : available * node.ratio / 100;
    const first = Math.max(minFirst, Math.min(requested, available - minSecond));
    const openFirst = first - fixedFirst;
    const openSecond = available - first - fixedSecond;
    const resizable = !columns || (openFirst > 0 && openSecond > 0);
    const share = flex > 0 ? 100 * openFirst / flex : node.ratio;
    place(node.first, { ...rect, [size]: first }, activeWidths);
    items.push({
      node,
      rect: { ...rect, [position]: rect[position] + first, [size]: dividerSize },
      length: available,
      origin: rect[position],
      resizable,
      hitSide: dividerHitSide(node, resizable),
      fixedFirst,
      flex,
      share,
    });
    place(node.second, { ...rect, [position]: rect[position] + first + dividerSize, [size]: available - first }, activeWidths);
  }
  place(tree, { left: 0, top: 0, width, height }, topWidths);
  return items;
}
