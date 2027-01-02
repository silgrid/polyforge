import type { Session } from '@polyforge/contract';
import { validPathLength } from '../kit/open-in-files.ts';
import { baseName, basePort, previewTarget } from '../kit/preview-link.ts';
import {
  collapsedPaneWidth, dividerSize, minPaneHeight, minSize, placePanes, resizeColumns, syncShownColumns,
} from './pane-geometry.ts';
import type { DividerPlacement, Placement } from './pane-geometry.ts';

export const maxPanes = 4;
export { collapsedPaneWidth, dividerSize, minPaneHeight, minSize, placePanes };
export type { DividerPlacement, Placement };

export type Axis = 'columns' | 'rows';
export type WebTab = { kind: 'web'; id: string; base: string; path: string; title: string; loads: number };
export type FileTab = { kind: 'file'; id: string; path: string; title: string };
export type Tab = Session | WebTab | FileTab;
export const isWebTab = (tab: Tab | undefined): tab is WebTab => (tab as WebTab | undefined)?.kind === 'web';
export const isFileTab = (tab: Tab | undefined): tab is FileTab => (tab as FileTab | undefined)?.kind === 'file';
export const isSessionTab = (tab: Tab | undefined): tab is Session => Boolean(tab) && !isWebTab(tab) && !isFileTab(tab);
const withinPath = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
function validWebPath(base: string, path: string): boolean {
  const target = previewTarget(`${base}${path}`);
  return target?.base === base && target.path === path;
}
export function webTab(address: string): WebTab | undefined {
  const target = previewTarget(address);
  return target && { kind: 'web', id: `web:${basePort(target.base) ?? target.base}`, ...target, title: baseName(target.base), loads: 0 };
}
function validFilePath(path: string): boolean {
  if (!path.startsWith('/') || path.endsWith('/') || path.includes('\0') || !validPathLength(path)) return false;
  const parts = path.slice(1).split('/');
  return parts.length > 0 && parts.every(part => Boolean(part) && part !== '.' && part !== '..');
}
export function fileTab(path: string): FileTab | undefined {
  if (!validFilePath(path)) return undefined;
  return { kind: 'file', id: `file:${path}`, path, title: path.slice(path.lastIndexOf('/') + 1) };
}
function fileTabTitle(path: string, paths: readonly string[]): string {
  const parts = path.split('/');
  const name = parts.at(-1)!;
  const twins = paths.filter(other => other !== path).map(other => other.split('/')).filter(other => other.at(-1) === name);
  if (!twins.length) return name;
  const folders = parts.slice(1, -1);
  for (let depth = 1; depth <= folders.length; depth++) {
    const suffix = folders.slice(-depth).join('/');
    if (twins.every(twin => twin.slice(1, -1).slice(-depth).join('/') !== suffix)) {
      return `${name} · ${suffix}`;
    }
  }
  return `${name} · ${folders.length ? `/${folders.join('/')}` : '/'}`;
}
function syncFileTitles(tree: PaneNode): PaneNode {
  const paths = listPanes(tree).flatMap(pane => pane.tabs.filter(isFileTab).map(tab => tab.path));
  if (!paths.length) return tree;
  function visit(node: PaneNode): PaneNode {
    if (node.kind === 'split') {
      const first = visit(node.first);
      const second = visit(node.second);
      return first === node.first && second === node.second ? node : { ...node, first, second };
    }
    let changed = false;
    const tabs = node.tabs.map(tab => {
      if (!isFileTab(tab)) return tab;
      const title = fileTabTitle(tab.path, paths);
      if (title === tab.title) return tab;
      changed = true;
      return { ...tab, title };
    });
    return changed ? { ...node, tabs } : node;
  }
  return visit(tree);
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
  | { type: 'collapse'; pane: number; width?: number; minPaneWidth?: number }
  | { type: 'expand'; pane: number }
  | { type: 'open'; row: Tab; pane?: number; fallbackToSelected?: boolean; after?: string }
  | { type: 'web-page'; id: string; path: string; title?: string; reload?: boolean }
  | { type: 'rename-file'; from: string; to: string }
  | { type: 'close-files'; prefix: string }
  | { type: 'replace'; id: string; row: Session; pane: number }
  | { type: 'close-tab'; pane: number; id: string }
  | { type: 'move'; id: string } & TabPlace
  | { type: 'split'; pane: number; axis: Axis }
  | { type: 'merge'; pane: number }
  | { type: 'resize'; split: number; ratio: number; width?: number; minPaneWidth?: number }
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

function renameFileLayout(layout: PaneLayout, from: string, to: string): PaneLayout {
  if (from === to || !validFilePath(from) || !validFilePath(to)) return layout;
  const owners = new Map<string, number>();
  for (const pane of listPanes(layout.tree)) {
    for (const tab of pane.tabs) {
      if (isFileTab(tab) && !withinPath(tab.path, from)) owners.set(tab.id, pane.id);
    }
  }
  const activateIn = new Map<number, string>();
  let selected = layout.selected;
  let changed = false;
  function rewrite(node: PaneNode): PaneNode {
    if (node.kind === 'split') {
      const first = rewrite(node.first);
      const second = rewrite(node.second);
      return first === node.first && second === node.second ? node : { ...node, first, second };
    }
    const tabs: Tab[] = [];
    let paneChanged = false;
    let active = node.active;
    let droppedAt = -1;
    for (const tab of node.tabs) {
      if (!isFileTab(tab) || !withinPath(tab.path, from)) {
        tabs.push(tab);
        continue;
      }
      const next = fileTab(`${to}${tab.path.slice(from.length)}`);
      if (!next) {
        tabs.push(tab);
        continue;
      }
      paneChanged = true;
      changed = true;
      const owner = owners.get(next.id);
      if (owner === undefined) {
        if (active === tab.id) active = next.id;
        tabs.push(next);
        continue;
      }
      if (active !== tab.id) continue;
      if (owner === node.id) {
        active = next.id;
        continue;
      }
      droppedAt = tabs.length;
      activateIn.set(owner, next.id);
      if (layout.selected === node.id) selected = owner;
    }
    if (!paneChanged) return node;
    if (droppedAt >= 0) active = (tabs[droppedAt] ?? tabs[droppedAt - 1])?.id;
    return { ...node, tabs, active };
  }
  let tree = rewrite(layout.tree);
  if (!changed) return layout;
  for (const [paneId, tabId] of activateIn) {
    tree = updateNode(tree, paneId, node => node.kind === 'pane' ? { ...uncollapsePane(node), active: tabId } : node);
  }
  return { ...layout, tree: syncFileTitles(tree), selected, reveal: layout.reveal + Number(activateIn.size > 0) };
}

function closeFileTabs(node: PaneNode, prefix: string): PaneNode {
  if (node.kind === 'split') {
    const first = closeFileTabs(node.first, prefix);
    const second = closeFileTabs(node.second, prefix);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  const removed = (tab: Tab) => isFileTab(tab) && withinPath(tab.path, prefix);
  if (!node.tabs.some(removed)) return node;
  const tabs = node.tabs.filter(tab => !removed(tab));
  let active = node.active;
  if (active && !tabs.some(tab => tab.id === active)) {
    const at = node.tabs.findIndex(tab => tab.id === active);
    const next = node.tabs.slice(at + 1).find(tab => !removed(tab)) ?? node.tabs.slice(0, at).findLast(tab => !removed(tab));
    active = next?.id;
  }
  return { ...node, tabs, active };
}

function replaceSessionTab(layout: PaneLayout, action: Extract<PaneAction, { type: 'replace' }>): PaneLayout {
  const { tree, selected, reveal } = layout;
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

function collapsePane(layout: PaneLayout, panes: Pane[], pane: Pane, width?: number, minPaneWidth?: number): PaneLayout {
  if (pane.collapsed || panes.length <= 1 || !collapsiblePanes(layout.tree).has(pane.id)) return layout;
  if (panes.filter(item => !item.collapsed).length <= 1) return layout;
  const index = panes.indexOf(pane);
  const nextSelected = layout.selected === pane.id
    ? (panes.slice(index + 1).find(item => !item.collapsed) ?? panes.slice(0, index).findLast(item => !item.collapsed))!.id
    : layout.selected;
  const base = width !== undefined && minPaneWidth !== undefined ? syncShownColumns(layout.tree, width, minPaneWidth) : layout.tree;
  return { ...layout, tree: updateNode(base, pane.id, () => ({ ...pane, collapsed: true })), selected: nextSelected };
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
  return { ...layout, selected: neighbor.id, reveal: layout.reveal + 1, tree: syncFileTitles(dropPane(merged, pane.id)!) };
}

export function reducePanes(layout: PaneLayout, action: PaneAction): PaneLayout {
  const { tree, selected, nextId, reveal } = layout;
  if (action.type === 'reset') return initialPaneLayout;
  if (action.type === 'restore') return { ...action.layout, tree: syncFileTitles(action.layout.tree), reveal: reveal + 1 };
  if (action.type === 'refresh') {
    return listPanes(tree).some(pane => pane.tabs.length) ? { ...layout, tree: refreshTabs(tree, action.rows) } : layout;
  }
  if (action.type === 'web-page') {
    const updated = updateWebTab(tree, action);
    return updated === tree ? layout : { ...layout, tree: updated };
  }
  if (action.type === 'rename-file') return renameFileLayout(layout, action.from, action.to);
  if (action.type === 'close-files') {
    const closed = closeFileTabs(tree, action.prefix);
    return closed === tree ? layout : { ...layout, tree: syncFileTitles(closed) };
  }
  if (action.type === 'replace') return replaceSessionTab(layout, action);
  if (action.type === 'resize') {
    if (action.width !== undefined && action.minPaneWidth !== undefined) {
      const updated = resizeColumns(tree, action.split, action.ratio, action.width, action.minPaneWidth);
      if (updated) return updated === tree ? layout : { ...layout, tree: updated };
    }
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
      return collapsePane(layout, panes, pane, action.width, action.minPaneWidth);
    case 'open': {
      const existing = panes.find(item => item.tabs.some(row => row.id === action.row.id));
      const owner = existing ?? pane;
      const after = action.after === undefined ? -1 : owner.tabs.findIndex(row => row.id === action.after);
      const tabs = existing ? owner.tabs : after < 0 ? [...owner.tabs, action.row] : owner.tabs.toSpliced(after + 1, 0, action.row);
      const updated = updateNode(tree, owner.id, () => ({ ...uncollapsePane(owner), tabs, active: action.row.id }));
      return { ...layout, tree: syncFileTitles(updated), selected: owner.id, reveal: reveal + 1 };
    }
    case 'close-tab': {
      const index = pane.tabs.findIndex(row => row.id === action.id);
      if (index < 0) return layout;
      const active = pane.active === action.id ? (pane.tabs[index + 1] ?? pane.tabs[index - 1])?.id : pane.active;
      const tabs = pane.tabs.filter(row => row.id !== action.id);
      const updated = updateNode(tree, pane.id, () => ({ ...pane, tabs, active }));
      return {
        ...layout,
        selected: pane.collapsed ? selected : pane.id,
        tree: syncFileTitles(updated),
      };
    }
    case 'move': {
      const from = panes.find(item => item.tabs.some(row => row.id === action.id));
      if (!from) return layout;
      const at = from.tabs.findIndex(row => row.id === action.id);
      const index = from === pane && at < action.index ? action.index - 1 : action.index;
      const closed = reducePanes(layout, { type: 'close-tab', pane: from.id, id: action.id });
      const updated = updateNode(closed.tree, pane.id, node => node.kind === 'pane'
        ? { ...uncollapsePane(node), tabs: node.tabs.toSpliced(index, 0, from.tabs[at]), active: action.id }
        : node);
      return {
        ...closed,
        selected: pane.id,
        reveal: reveal + 1,
        tree: syncFileTitles(updated),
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

function savedFileTab(id: string): FileTab | undefined {
  return id.startsWith('file:') ? fileTab(id.slice('file:'.length)) : undefined;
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
        const row = typeof id === 'string' ? savedWebTab(id) ?? savedFileTab(id) ?? rows.get(id) : undefined;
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
        typeof node.ratio !== 'number' || !(node.ratio > 0 && node.ratio < 100)) return undefined;
    const first = restore(node.first, depth + 1);
    const second = first && restore(node.second, depth + 1);
    return second && { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first, second };
  }
  const root = restore(tree, 0);
  if (!root) return undefined;
  const normalized = syncFileTitles(normalizeCollapsed(root));
  const open = listPanes(normalized).filter(pane => !pane.collapsed);
  return {
    tree: normalized,
    selected: open.find(pane => pane.id === selected)?.id ?? open[0].id,
    nextId: Math.max(validId(nextId) ? nextId : 0, Math.max(...ids) + 1),
    reveal: 0,
  };
}
