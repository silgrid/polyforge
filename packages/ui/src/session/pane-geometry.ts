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
  hitSide: 'left' | 'right';
  fixedFirst: number;
  flex: number;
  share: number;
};
export type Placement = { node: Pane; rect: Rect } | DividerPlacement;

export function openWeight(node: PaneNode): number {
  if (node.kind === 'pane') return node.collapsed ? 0 : 1;
  if (node.axis !== 'columns') return 1;
  const share = node.ratio / 100;
  return share * openWeight(node.first) + (1 - share) * openWeight(node.second);
}

export function ratioForShare(sharePercent: number, openFirst: number, openSecond: number): number {
  const share = Math.max(0, Math.min(100, sharePercent)) / 100;
  const numerator = share * openSecond;
  const denominator = numerator + (1 - share) * openFirst;
  return denominator > 0 ? 100 * numerator / denominator : sharePercent;
}

function fixedColumnWidth(node: PaneNode): number {
  if (node.kind === 'pane') return node.collapsed ? collapsedPaneWidth : 0;
  if (node.axis !== 'columns') return 0;
  return fixedColumnWidth(node.first) + dividerSize + fixedColumnWidth(node.second);
}

function leftmostPane(node: PaneNode): Pane {
  return node.kind === 'pane' ? node : leftmostPane(node.first);
}

function hasCollapsed(node: PaneNode): boolean {
  return node.kind === 'pane' ? Boolean(node.collapsed) : hasCollapsed(node.first) || hasCollapsed(node.second);
}

function topColumns(node: PaneNode): PaneNode[] {
  return node.kind === 'split' && node.axis === 'columns'
    ? [...topColumns(node.first), ...topColumns(node.second)]
    : [node];
}

function openMinWidth(node: PaneNode, paneWidth: number): number {
  if (node.kind === 'pane' || node.axis !== 'columns') return paneWidth;
  return openMinWidth(node.first, paneWidth) + dividerSize + openMinWidth(node.second, paneWidth);
}

function placeOpenColumns(node: PaneNode, length: number, paneWidth: number, out: Map<number, number>) {
  if (node.kind === 'pane' || node.axis !== 'columns') {
    out.set(node.id, length);
    return;
  }
  const available = length - dividerSize;
  const requested = node.even ? (length + dividerSize) * node.ratio / 100 - dividerSize : available * node.ratio / 100;
  const minFirst = openMinWidth(node.first, paneWidth);
  const minSecond = openMinWidth(node.second, paneWidth);
  const first = Math.max(minFirst, Math.min(requested, available - minSecond));
  placeOpenColumns(node.first, first, paneWidth, out);
  placeOpenColumns(node.second, available - first, paneWidth, out);
}

function distributeColumns(tree: PaneNode, width: number, paneWidth: number): Map<number, number> {
  const cols = topColumns(tree);
  const base = new Map<number, number>();
  placeOpenColumns(tree, Math.max(width, openMinWidth(tree, paneWidth)), paneWidth, base);
  const widths = new Map<number, number>();
  let remaining = width - (cols.length - 1) * dividerSize;
  let pool: PaneNode[] = [];
  for (const col of cols) {
    if (col.kind === 'pane' && col.collapsed) {
      widths.set(col.id, collapsedPaneWidth);
      remaining -= collapsedPaneWidth;
    } else {
      pool.push(col);
    }
  }
  while (pool.length) {
    const total = pool.reduce((sum, col) => sum + (base.get(col.id) ?? paneWidth), 0);
    const locked = pool.filter(col => remaining * (base.get(col.id) ?? paneWidth) / total < minSize(col, 'columns', paneWidth));
    if (!locked.length) {
      for (const col of pool) widths.set(col.id, remaining * (base.get(col.id) ?? paneWidth) / total);
      break;
    }
    for (const col of locked) {
      const min = minSize(col, 'columns', paneWidth);
      widths.set(col.id, min);
      remaining -= min;
    }
    pool = pool.filter(col => !locked.includes(col));
  }
  return widths;
}

function columnSpan(node: PaneNode, widths: Map<number, number>): number {
  if (node.kind === 'pane' || node.axis !== 'columns') return widths.get(node.id) ?? 0;
  return columnSpan(node.first, widths) + dividerSize + columnSpan(node.second, widths);
}

export function minSize(node: PaneNode, axis: Axis, paneWidth: number): number {
  if (node.kind === 'pane') return axis === 'columns' ? (node.collapsed ? collapsedPaneWidth : paneWidth) : minPaneHeight;
  const first = minSize(node.first, axis, paneWidth);
  const second = minSize(node.second, axis, paneWidth);
  return axis === node.axis ? first + dividerSize + second : Math.max(first, second);
}

export function placePanes(tree: PaneNode, width: number, height: number, paneWidth: number): Placement[] {
  const items: Placement[] = [];
  const columnWidths = hasCollapsed(tree) ? distributeColumns(tree, width, paneWidth) : undefined;
  function place(node: PaneNode, rect: Rect) {
    if (node.kind === 'pane') {
      items.push({ node, rect });
      return;
    }
    const columns = node.axis === 'columns';
    const [position, size] = columns ? ['left', 'width'] as const : ['top', 'height'] as const;
    const length = rect[size];
    const available = length - dividerSize;
    const fixedFirst = columns && columnWidths ? fixedColumnWidth(node.first) : 0;
    const fixedSecond = columns && columnWidths ? fixedColumnWidth(node.second) : 0;
    const flex = available - fixedFirst - fixedSecond;
    const minFirst = minSize(node.first, node.axis, paneWidth);
    const minSecond = minSize(node.second, node.axis, paneWidth);
    const requested = columns && columnWidths
      ? columnSpan(node.first, columnWidths)
      : node.even
        ? (length + dividerSize) * node.ratio / 100 - dividerSize
        : available * node.ratio / 100;
    const first = Math.max(minFirst, Math.min(requested, available - minSecond));
    const openFirst = first - fixedFirst;
    const openSecond = available - first - fixedSecond;
    const resizable = !columns || (openFirst > 0 && openSecond > 0);
    const share = flex > 0 ? 100 * openFirst / flex : node.ratio;
    const hitSide: 'left' | 'right' = columns && resizable && leftmostPane(node.second).collapsed ? 'left' : 'right';
    place(node.first, { ...rect, [size]: first });
    items.push({
      node,
      rect: { ...rect, [position]: rect[position] + first, [size]: dividerSize },
      length: available,
      origin: rect[position],
      resizable,
      hitSide,
      fixedFirst,
      flex,
      share,
    });
    place(node.second, { ...rect, [position]: rect[position] + first + dividerSize, [size]: available - first });
  }
  place(tree, { left: 0, top: 0, width, height });
  return items;
}
