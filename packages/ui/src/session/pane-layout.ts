import type { Session } from '@polyforge/contract';
import { baseName, basePort, previewTarget } from '../kit/preview-link.ts';

export const maxPanes = 4;
export const dividerSize = 1;
export const minPaneHeight = 230;
export const collapsedPaneWidth = 36;

export type Axis = 'columns' | 'rows';
export type WebTab = { kind: 'web'; id: string; base: string; path: string; title: string; loads: number };
export type Tab = Session | WebTab;
export const isWebTab = (tab: Tab | undefined): tab is WebTab => (tab as WebTab | undefined)?.kind === 'web';
export const isSessionTab = (tab: Tab | undefined): tab is Session => Boolean(tab) && !isWebTab(tab);
function validWebPath(base: string, path: string): boolean {
  const target = previewTarget(`${base}${path}`);
  return target?.base === base && target.path === path;
}
export function webTab(address: string): WebTab | undefined {
  const target = previewTarget(address);
  return target && { kind: 'web', id: `web:${basePort(target.base) ?? target.base}`, ...target, title: baseName(target.base), loads: 0 };
}
export type Pane = { kind: 'pane'; id: number; tabs: Tab[]; active?: string; collapsed?: boolean };
export type Split = { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: PaneNode; second: PaneNode };
export type PaneNode = Pane | Split;
export type PaneLayout = { tree: PaneNode; selected: number; nextId: number; reveal: number };
export type TabPlace = { pane: number; index: number };
export type PaneAction =
  | { type: 'reset' }
  | { type: 'restore'; layout: PaneLayout }
  | { type: 'select'; pane: number }
  | { type: 'collapse'; pane: number }
  | { type: 'expand'; pane: number }
  | { type: 'open'; row: Tab; pane?: number; fallbackToSelected?: boolean; after?: string }
  | { type: 'web-page'; id: string; path: string; title?: string; reload?: boolean }
  | { type: 'replace'; id: string; row: Session; pane: number }
  | { type: 'close-tab'; pane: number; id: string }
  | { type: 'move'; id: string } & TabPlace
  | { type: 'split'; pane: number; axis: Axis }
  | { type: 'merge'; pane: number }
  | { type: 'resize'; split: number; ratio: number }
  | { type: 'refresh'; rows: Map<string, Session> };

const emptyPane = (id: number): Pane => ({ kind: 'pane', id, tabs: [] });
export const initialPaneLayout: PaneLayout = { tree: emptyPane(0), selected: 0, nextId: 1, reveal: 0 };

export function listPanes(node: PaneNode): Pane[] {
  return node.kind === 'pane' ? [node] : [...listPanes(node.first), ...listPanes(node.second)];
}

export function collapsiblePanes(tree: PaneNode): Set<number> {
  const ids = new Set<number>();
  function visit(node: PaneNode) {
    if (node.kind === 'pane') {
      ids.add(node.id);
      return;
    }
    if (node.axis !== 'columns') return;
    visit(node.first);
    visit(node.second);
  }
  visit(tree);
  return ids;
}

export function rightmostPaneId(tree: PaneNode): number | undefined {
  if (tree.kind === 'pane') return tree.id;
  if (tree.axis !== 'columns') return undefined;
  return rightmostPaneId(tree.second);
}

function uncollapsePane(pane: Pane): Pane {
  if (!pane.collapsed) return pane;
  const { collapsed: _, ...open } = pane;
  return open;
}

function clearCollapsed(node: PaneNode, ids: ReadonlySet<number>): PaneNode {
  if (node.kind === 'pane') return ids.has(node.id) ? uncollapsePane(node) : node;
  const first = clearCollapsed(node.first, ids);
  const second = clearCollapsed(node.second, ids);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function normalizeCollapsed(tree: PaneNode): PaneNode {
  const panes = listPanes(tree);
  const allowed = panes.length > 1 ? collapsiblePanes(tree) : new Set<number>();
  const invalid = new Set(panes.filter(pane => pane.collapsed && !allowed.has(pane.id)).map(pane => pane.id));
  const cleaned = invalid.size ? clearCollapsed(tree, invalid) : tree;
  const after = listPanes(cleaned);
  return after.some(pane => !pane.collapsed) ? cleaned : clearCollapsed(cleaned, new Set([after[0].id]));
}

export function tabStep(panes: Pane[], pane: number, index: number, step: -1 | 1): TabPlace | undefined {
  const at = panes.findIndex(item => item.id === pane);
  const to = step < 0 ? index - 1 : index + 2;
  if (to >= 0 && to <= panes[at].tabs.length) return { pane, index: to };
  const beside = panes[at + step];
  return beside && { pane: beside.id, index: step < 0 ? beside.tabs.length : 0 };
}

function updateNode(node: PaneNode, id: number, update: (node: PaneNode) => PaneNode): PaneNode {
  if (node.id === id) return update(node);
  if (node.kind === 'pane') return node;
  const first = updateNode(node.first, id, update);
  const second = updateNode(node.second, id, update);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function trackCount(node: PaneNode, axis: Axis): number {
  if (node.kind === 'pane' || node.axis !== axis) return 1;
  return trackCount(node.first, axis) + trackCount(node.second, axis);
}

function balance(node: PaneNode, axis: Axis): PaneNode {
  if (node.kind === 'pane' || node.axis !== axis) return node;
  const first = balance(node.first, axis);
  const second = balance(node.second, axis);
  return { ...node, first, second, even: true, ratio: 100 * trackCount(first, axis) / trackCount(node, axis) };
}

function splitGroup(node: PaneNode, pane: number, axis: Axis): PaneNode | undefined {
  if (node.kind === 'pane') return node.id === pane ? node : undefined;
  const child = listPanes(node.first).some(item => item.id === pane) ? node.first : node.second;
  const group = splitGroup(child, pane, axis);
  return group === child && node.axis === axis ? node : group;
}

function dropPane(node: PaneNode, id: number): PaneNode | undefined {
  if (node.kind === 'pane') return node.id === id ? undefined : node;
  const first = dropPane(node.first, id);
  const second = dropPane(node.second, id);
  if (!first || !second) return first ?? second;
  if (first === node.first && second === node.second) return node;
  const ratio = node.even ? 100 * trackCount(first, node.axis) / (trackCount(first, node.axis) + trackCount(second, node.axis)) : node.ratio;
  return { ...node, first, second, ratio };
}

function refreshTabs(node: PaneNode, rows: Map<string, Session>): PaneNode {
  if (node.kind === 'split') return { ...node, first: refreshTabs(node.first, rows), second: refreshTabs(node.second, rows) };
  return { ...node, tabs: node.tabs.map(row => isSessionTab(row) ? rows.get(row.id) ?? row : row) };
}

function updateWebTab(node: PaneNode, action: Extract<PaneAction, { type: 'web-page' }>): PaneNode {
  const { id, path, title, reload = false } = action;
  if (node.kind === 'split') {
    const first = updateWebTab(node.first, action);
    const second = updateWebTab(node.second, action);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  const index = node.tabs.findIndex(row => row.id === id);
  const tab = node.tabs[index];
  if (!isWebTab(tab) || (!reload && tab.path === path && (title ?? tab.title) === tab.title) || !validWebPath(tab.base, path)) return node;
  return { ...node, tabs: node.tabs.with(index, { ...tab, path, title: title ?? tab.title, loads: tab.loads + (reload ? 1 : 0) }) };
}

function collapsePane(layout: PaneLayout, panes: Pane[], pane: Pane): PaneLayout {
  if (pane.collapsed || panes.length <= 1 || !collapsiblePanes(layout.tree).has(pane.id)) return layout;
  if (panes.filter(item => !item.collapsed).length <= 1) return layout;
  const index = panes.indexOf(pane);
  const nextSelected = layout.selected === pane.id
    ? (panes.slice(index + 1).find(item => !item.collapsed) ?? panes.slice(0, index).findLast(item => !item.collapsed))!.id
    : layout.selected;
  return { ...layout, tree: updateNode(layout.tree, pane.id, () => ({ ...pane, collapsed: true })), selected: nextSelected };
}

function expandPane(layout: PaneLayout, pane: Pane): PaneLayout {
  if (!pane.collapsed) return layout.selected === pane.id ? layout : { ...layout, selected: pane.id };
  return { ...layout, tree: updateNode(layout.tree, pane.id, () => uncollapsePane(pane)), selected: pane.id, reveal: layout.reveal + 1 };
}

function mergePane(layout: PaneLayout, panes: Pane[], pane: Pane): PaneLayout {
  const index = panes.indexOf(pane);
  if (index === 0) return layout;
  const neighbor = panes[index + 1] ?? panes[index - 1];
  const merged = updateNode(layout.tree, neighbor.id, () => ({
    ...uncollapsePane(neighbor),
    tabs: [...neighbor.tabs, ...pane.tabs],
    active: neighbor.active ?? pane.active,
  }));
  const dropped = dropPane(merged, pane.id);
  if (!dropped) return layout;
  const normalized = normalizeCollapsed(dropped);
  const open = listPanes(normalized).filter(item => !item.collapsed);
  const selected = open.find(item => item.id === neighbor.id)?.id ?? open[0].id;
  return { ...layout, selected, reveal: layout.reveal + 1, tree: normalized };
}

export function reducePanes(layout: PaneLayout, action: PaneAction): PaneLayout {
  const { tree, selected, nextId, reveal } = layout;
  if (action.type === 'reset') return initialPaneLayout;
  if (action.type === 'restore') return { ...action.layout, reveal: reveal + 1 };
  if (action.type === 'refresh') {
    return listPanes(tree).some(pane => pane.tabs.length) ? { ...layout, tree: refreshTabs(tree, action.rows) } : layout;
  }
  if (action.type === 'web-page') {
    const updated = updateWebTab(tree, action);
    return updated === tree ? layout : { ...layout, tree: updated };
  }
  if (action.type === 'replace') {
    const owner = listPanes(tree).find(item => item.tabs.some(row => row.id === action.id));
    if (!owner) return reducePanes(layout, { type: 'open', row: action.row, pane: action.pane, fallbackToSelected: true });
    const shown = owner.active === action.id;
    const there = listPanes(tree).find(item => item.tabs.some(row => row.id === action.row.id));
    if (there) {
      const closed = reducePanes(layout, { type: 'close-tab', pane: owner.id, id: action.id });
      const next = shown && (owner === there || owner.id === selected) ? reducePanes(closed, { type: 'open', row: action.row }) : closed;
      return owner.id === selected ? next : { ...next, selected };
    }
    const tabs = owner.tabs.map(row => row.id === action.id ? action.row : row);
    const updated = updateNode(tree, owner.id, () => ({ ...owner, tabs, active: shown ? action.row.id : owner.active }));
    return { ...layout, tree: updated, reveal: reveal + Number(shown) };
  }
  if (action.type === 'resize') {
    const ratio = Math.max(20, Math.min(80, Math.round(action.ratio)));
    const resized = updateNode(tree, action.split, node => node.kind === 'split' && node.ratio !== ratio
      ? { ...node, ratio, even: false } : node);
    return resized === tree ? layout : { ...layout, tree: resized };
  }

  const panes = listPanes(tree);
  const pane = panes.find(item => item.id === (action.pane ?? selected)) ??
    (action.type === 'open' && action.fallbackToSelected ? panes.find(item => item.id === selected) : undefined);
  if (!pane) return layout;
  switch (action.type) {
    case 'select':
    case 'expand':
      return expandPane(layout, pane);
    case 'collapse':
      return collapsePane(layout, panes, pane);
    case 'open': {
      const existing = panes.find(item => item.tabs.some(row => row.id === action.row.id));
      const owner = existing ?? pane;
      const after = action.after === undefined ? -1 : owner.tabs.findIndex(row => row.id === action.after);
      const tabs = existing ? owner.tabs : after < 0 ? [...owner.tabs, action.row] : owner.tabs.toSpliced(after + 1, 0, action.row);
      const updated = updateNode(tree, owner.id, () => ({ ...uncollapsePane(owner), tabs, active: action.row.id }));
      return { ...layout, tree: updated, selected: owner.id, reveal: reveal + 1 };
    }
    case 'close-tab': {
      const index = pane.tabs.findIndex(row => row.id === action.id);
      if (index < 0) return layout;
      const active = pane.active === action.id ? (pane.tabs[index + 1] ?? pane.tabs[index - 1])?.id : pane.active;
      const tabs = pane.tabs.filter(row => row.id !== action.id);
      return { ...layout, selected: pane.collapsed ? selected : pane.id, tree: updateNode(tree, pane.id, () => ({ ...pane, tabs, active })) };
    }
    case 'move': {
      const from = panes.find(item => item.tabs.some(row => row.id === action.id));
      if (!from) return layout;
      const at = from.tabs.findIndex(row => row.id === action.id);
      const index = from === pane && at < action.index ? action.index - 1 : action.index;
      const closed = reducePanes(layout, { type: 'close-tab', pane: from.id, id: action.id });
      return {
        ...closed,
        selected: pane.id,
        reveal: reveal + 1,
        tree: updateNode(closed.tree, pane.id, node => node.kind === 'pane'
          ? { ...uncollapsePane(node), tabs: node.tabs.toSpliced(index, 0, from.tabs[at]), active: action.id }
          : node),
      };
    }
    case 'split': {
      if (panes.length >= maxPanes) return layout;
      const added = emptyPane(nextId);
      const updated = updateNode(tree, pane.id, () => ({ kind: 'split', id: nextId + 1, axis: action.axis,
        ratio: 50, even: true, first: pane, second: added }));
      const group = splitGroup(updated, added.id, action.axis);
      return { ...layout, selected: added.id, nextId: nextId + 2, reveal: reveal + 1,
        tree: group ? updateNode(updated, group.id, node => balance(node, action.axis)) : updated };
    }
    case 'merge':
      return mergePane(layout, panes, pane);
  }
}

type Rect = { left: number; top: number; width: number; height: number };
export type DividerPlacement = {
  node: Split;
  rect: Rect;
  length: number;
  origin: number;
  resizable: boolean;
  fixedFirst: number;
  flex: number;
  openFirst: number;
  openSecond: number;
};
export type Placement = { node: Pane; rect: Rect } | DividerPlacement;

function openWeight(node: PaneNode): number {
  if (node.kind === 'pane') return node.collapsed ? 0 : 1;
  if (node.axis !== 'columns') return 1;
  const share = node.ratio / 100;
  return share * openWeight(node.first) + (1 - share) * openWeight(node.second);
}

function fixedColumnWidth(node: PaneNode): number {
  if (node.kind === 'pane') return node.collapsed ? collapsedPaneWidth : 0;
  if (node.axis !== 'columns') return 0;
  return fixedColumnWidth(node.first) + dividerSize + fixedColumnWidth(node.second);
}

export function dividerShare(item: DividerPlacement): number {
  const first = item.node.ratio * item.openFirst;
  const second = (100 - item.node.ratio) * item.openSecond;
  return first + second > 0 ? 100 * first / (first + second) : item.node.ratio;
}

export function ratioForShare(sharePercent: number, openFirst: number, openSecond: number): number {
  const share = Math.max(0, Math.min(100, sharePercent)) / 100;
  const numerator = share * openSecond;
  const denominator = numerator + (1 - share) * openFirst;
  return denominator > 0 ? 100 * numerator / denominator : sharePercent;
}

export function minSize(node: PaneNode, axis: Axis, paneWidth: number): number {
  if (node.kind === 'pane') return axis === 'columns' ? (node.collapsed ? collapsedPaneWidth : paneWidth) : minPaneHeight;
  const first = minSize(node.first, axis, paneWidth);
  const second = minSize(node.second, axis, paneWidth);
  return axis === node.axis ? first + dividerSize + second : Math.max(first, second);
}

export function placePanes(tree: PaneNode, width: number, height: number, paneWidth: number): Placement[] {
  const items: Placement[] = [];
  function place(node: PaneNode, rect: Rect) {
    if (node.kind === 'pane') {
      items.push({ node, rect });
      return;
    }
    const columns = node.axis === 'columns';
    const [position, size] = columns ? ['left', 'width'] as const : ['top', 'height'] as const;
    const length = rect[size];
    const available = length - dividerSize;
    const fixedFirst = columns ? fixedColumnWidth(node.first) : 0;
    const fixedSecond = columns ? fixedColumnWidth(node.second) : 0;
    const openFirst = columns ? openWeight(node.first) : 1;
    const openSecond = columns ? openWeight(node.second) : 1;
    const flex = columns ? available - fixedFirst - fixedSecond : available;
    const firstWeight = (node.ratio / 100) * openFirst;
    const secondWeight = (1 - node.ratio / 100) * openSecond;
    const totalWeight = firstWeight + secondWeight;
    const requested = columns
      ? fixedFirst + (totalWeight > 0 ? flex * firstWeight / totalWeight : 0)
      : node.even
        ? (length + dividerSize) * node.ratio / 100 - dividerSize
        : available * node.ratio / 100;
    const minFirst = minSize(node.first, node.axis, paneWidth);
    const minSecond = minSize(node.second, node.axis, paneWidth);
    const first = Math.max(minFirst, Math.min(requested, available - minSecond));
    place(node.first, { ...rect, [size]: first });
    items.push({
      node,
      rect: { ...rect, [position]: rect[position] + first, [size]: dividerSize },
      length: available,
      origin: rect[position],
      resizable: openFirst > 0 && openSecond > 0,
      fixedFirst,
      flex,
      openFirst,
      openSecond,
    });
    place(node.second, { ...rect, [position]: rect[position] + first + dividerSize, [size]: available - first });
  }
  place(tree, { left: 0, top: 0, width, height });
  return items;
}

export type SavedPaneNode =
  | { kind: 'pane'; id: number; tabs: string[]; active?: string; collapsed?: boolean }
  | { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: SavedPaneNode; second: SavedPaneNode };
export type SavedPaneLayout = { tree: SavedPaneNode; selected: number; nextId: number };

function saveNode(node: PaneNode): SavedPaneNode {
  if (node.kind === 'pane') {
    return {
      kind: 'pane',
      id: node.id,
      tabs: node.tabs.map(row => isWebTab(row) ? `${row.id}${row.path}` : row.id),
      ...(node.active ? { active: node.active } : {}),
      ...(node.collapsed ? { collapsed: true } : {}),
    };
  }
  return { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first: saveNode(node.first), second: saveNode(node.second) };
}

export function savePaneLayout({ tree, selected, nextId }: PaneLayout): SavedPaneLayout {
  return { tree: saveNode(tree), selected, nextId };
}

function savedWebTab(id: string): WebTab | undefined {
  const [, port, files] = /^web:(?:([1-9][0-9]{0,4}\/.*)|(\/files\/.*))$/s.exec(id) ?? [];
  const address = port ? `/preview/${port}` : files;
  const tab = address ? webTab(address) : undefined;
  return tab && `${tab.base}${tab.path}` === address ? tab : undefined;
}

const validId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function restorePaneLayout(saved: unknown, rows: Map<string, Session>): PaneLayout | undefined {
  if (!saved || typeof saved !== 'object') return undefined;
  const { tree, selected, nextId } = saved as Record<string, unknown>;
  const ids = new Set<number>();
  const placed = new Set<string>();
  let panes = 0;
  function restore(value: unknown, depth: number): PaneNode | undefined {
    if (!value || typeof value !== 'object' || depth > maxPanes) return undefined;
    const node = value as Record<string, unknown>;
    if (!validId(node.id) || ids.has(node.id)) return undefined;
    ids.add(node.id);
    if (node.kind === 'pane') {
      if (++panes > maxPanes || !Array.isArray(node.tabs)) return undefined;
      const tabs: Tab[] = [];
      for (const id of node.tabs) {
        const row = typeof id === 'string' ? savedWebTab(id) ?? rows.get(id) : undefined;
        if (!row || placed.has(row.id)) continue;
        placed.add(row.id);
        tabs.push(row);
      }
      const shown = rows.get(node.active as string)?.id ?? node.active;
      const active = tabs.find(row => row.id === shown)?.id ?? tabs[0]?.id;
      return {
        kind: 'pane',
        id: node.id,
        tabs,
        ...(active ? { active } : {}),
        ...(node.collapsed === true ? { collapsed: true } : {}),
      };
    }
    if (node.kind !== 'split' || (node.axis !== 'columns' && node.axis !== 'rows') || typeof node.even !== 'boolean' ||
        typeof node.ratio !== 'number' || !(node.ratio >= 20 && node.ratio <= 80)) return undefined;
    const first = restore(node.first, depth + 1);
    const second = first && restore(node.second, depth + 1);
    return second && { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first, second };
  }
  const root = restore(tree, 0);
  if (!root) return undefined;
  const normalized = normalizeCollapsed(root);
  const open = listPanes(normalized).filter(pane => !pane.collapsed);
  return {
    tree: normalized,
    selected: open.find(pane => pane.id === selected)?.id ?? open[0].id,
    nextId: Math.max(validId(nextId) ? nextId : 0, Math.max(...ids) + 1),
    reveal: 0,
  };
}
