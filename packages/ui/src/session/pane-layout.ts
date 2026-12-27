import type { Session } from '@polyforge/contract';
import { baseName, basePort, previewTarget } from '../kit/preview-link.ts';

export const maxPanes = 4;
export const dividerSize = 1;
export const minPaneHeight = 230;

export type Axis = 'columns' | 'rows';
/**
 * A 网页 tab: a page of the host's preview origin in an iframe of the host page (WebTab.tsx). One per
 * `base` (preview-link.ts previewTarget): a dev server's port, `/preview/<port>`, or a static page's folder or file,
 * `/files/<workspace>/<name>`. Its id — `web:<port>`, `web:<base>` — never names a session (session ids are
 * [A-Za-z0-9_-]). `path` is the page's place under `base`, `title` its document's title or the base's name, `loads` how
 * often the owner opened an address in it again (each loads the page anew).
 */
export type WebTab = { kind: 'web'; id: string; base: string; path: string; title: string; loads: number };
export type Tab = Session | WebTab;
export const isWebTab = (tab: Tab | undefined): tab is WebTab => (tab as WebTab | undefined)?.kind === 'web';
export const isSessionTab = (tab: Tab | undefined): tab is Session => Boolean(tab) && !isWebTab(tab);
/** A path under `base` in its resolved form, so nothing leaves the port or the static page's folder. */
function validWebPath(base: string, path: string): boolean {
  const target = previewTarget(`${base}${path}`);
  return target?.base === base && target.path === path;
}
/** The tab a preview address opens in; undefined for one no tab shows. */
export function webTab(address: string): WebTab | undefined {
  const target = previewTarget(address);
  return target && { kind: 'web', id: `web:${basePort(target.base) ?? target.base}`, ...target, title: baseName(target.base), loads: 0 };
}
export type Pane = { kind: 'pane'; id: number; tabs: Tab[]; active?: string };
export type Split = { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: PaneNode; second: PaneNode };
export type PaneNode = Pane | Split;
export type PaneLayout = { tree: PaneNode; selected: number; nextId: number; reveal: number };
/** Before the tab now at `index` of `pane`; its number of tabs is the end. */
export type TabPlace = { pane: number; index: number };
export type PaneAction =
  | { type: 'reset' }
  | { type: 'restore'; layout: PaneLayout }
  | { type: 'select'; pane: number }
  /** `after`: a new tab goes right after that tab of the same pane (else last). */
  | { type: 'open'; row: Tab; pane?: number; fallbackToSelected?: boolean; after?: string }
  /**
   * A 网页 tab's page moved (its path) or named itself (its title, kept when absent); the tab stays where it is. A path
   * the page did not report itself (a reply's link to an open tab) moves the page there (WebTab.tsx); `reload` loads it
   * anew even where it is.
   */
  | { type: 'web-page'; id: string; path: string; title?: string; reload?: boolean }
  /** Puts `row` in the place of the tab `id` and makes it active; without that tab it opens `row` in `pane`. */
  | { type: 'replace'; id: string; row: Session; pane: number }
  | { type: 'close-tab'; pane: number; id: string }
  /** Takes the tab `id` out of its pane, as a close does, and puts it there, active. */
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

/**
 * Where a step back (-1) or on (1) takes the tab at `index` of `pane`: past the pane's end into the near end of the one
 * beside it in `panes`, undefined when there is none.
 */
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

export function reducePanes(layout: PaneLayout, action: PaneAction): PaneLayout {
  const { tree, selected, nextId, reveal } = layout;
  if (action.type === 'reset') return initialPaneLayout;
  if (action.type === 'restore') return { ...action.layout, reveal: reveal + 1 };
  if (action.type === 'refresh') return { ...layout, tree: refreshTabs(tree, action.rows) };
  if (action.type === 'web-page') {
    const updated = updateWebTab(tree, action);
    return updated === tree ? layout : { ...layout, tree: updated };
  }
  if (action.type === 'replace') {
    const owner = listPanes(tree).find(item => item.tabs.some(row => row.id === action.id));
    if (!owner) return reducePanes(layout, { type: 'open', row: action.row, pane: action.pane, fallbackToSelected: true });
    const tabs = owner.tabs.map(row => row.id === action.id ? action.row : row);
    const updated = updateNode(tree, owner.id, () => ({ ...owner, tabs, active: action.row.id }));
    return { ...layout, tree: updated, selected: owner.id, reveal: reveal + 1 };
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
    case 'select': return selected === pane.id ? layout : { ...layout, selected: pane.id };
    case 'open': {
      // A tab is in one pane at a time, in the background too: open, it stays in the one it is in.
      const existing = panes.find(item => item.tabs.some(row => row.id === action.row.id));
      const owner = existing ?? pane;
      const after = action.after === undefined ? -1 : owner.tabs.findIndex(row => row.id === action.after);
      const tabs = existing ? owner.tabs : after < 0 ? [...owner.tabs, action.row] : owner.tabs.toSpliced(after + 1, 0, action.row);
      const updated = updateNode(tree, owner.id, () => ({ ...owner, tabs, active: action.row.id }));
      return { ...layout, tree: updated, selected: owner.id, reveal: reveal + 1 };
    }
    case 'close-tab': {
      const index = pane.tabs.findIndex(row => row.id === action.id);
      if (index < 0) return layout;
      const active = pane.active === action.id ? (pane.tabs[index + 1] ?? pane.tabs[index - 1])?.id : pane.active;
      const tabs = pane.tabs.filter(row => row.id !== action.id);
      return { ...layout, selected: pane.id, tree: updateNode(tree, pane.id, () => ({ ...pane, tabs, active })) };
    }
    case 'move': {
      const from = panes.find(item => item.tabs.some(row => row.id === action.id));
      if (!from) return layout;
      const at = from.tabs.findIndex(row => row.id === action.id);
      const index = from === pane && at < action.index ? action.index - 1 : action.index;
      const closed = reducePanes(layout, { type: 'close-tab', pane: from.id, id: action.id });
      return { ...closed, selected: pane.id, reveal: reveal + 1, tree: updateNode(closed.tree, pane.id, node => node.kind === 'pane'
        ? { ...node, tabs: node.tabs.toSpliced(index, 0, from.tabs[at]), active: action.id } : node) };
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
    case 'merge': {
      const index = panes.indexOf(pane);
      if (index === 0) return layout;
      const neighbor = panes[index + 1] ?? panes[index - 1];
      const merged = updateNode(tree, neighbor.id, () => ({ ...neighbor, tabs: [...neighbor.tabs, ...pane.tabs], active: neighbor.active ?? pane.active }));
      return { ...layout, selected: neighbor.id, reveal: reveal + 1, tree: dropPane(merged, pane.id) ?? tree };
    }
  }
}

type Rect = { left: number; top: number; width: number; height: number };
type Placement = { node: Pane; rect: Rect } | { node: Split; rect: Rect; length: number; origin: number };

export function minSize(node: PaneNode, axis: Axis, paneWidth: number): number {
  if (node.kind === 'pane') return axis === 'columns' ? paneWidth : minPaneHeight;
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
    const [position, size] = node.axis === 'columns' ? ['left', 'width'] as const : ['top', 'height'] as const;
    const length = rect[size];
    const available = length - dividerSize;
    // With equal tracks, include the dividers already nested inside each branch.
    const requested = node.even ? (length + dividerSize) * node.ratio / 100 - dividerSize : available * node.ratio / 100;
    const first = Math.max(minSize(node.first, node.axis, paneWidth), Math.min(requested, available - minSize(node.second, node.axis, paneWidth)));
    place(node.first, { ...rect, [size]: first });
    items.push({ node, rect: { ...rect, [position]: rect[position] + first, [size]: dividerSize }, length: available, origin: rect[position] });
    place(node.second, { ...rect, [position]: rect[position] + first + dividerSize, [size]: available - first });
  }
  place(tree, { left: 0, top: 0, width, height });
  return items;
}

// A saved layout keeps session ids, each 网页 tab as its id and path — `web:<port><path>`, a static page's
// `web:/files/<workspace>/…` — and each page tab as its id (an older page finds no session by those and skips them);
// restoring maps the ids back to the current session list.
export type SavedPaneNode =
  | { kind: 'pane'; id: number; tabs: string[]; active?: string }
  | { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: SavedPaneNode; second: SavedPaneNode };
export type SavedPaneLayout = { tree: SavedPaneNode; selected: number; nextId: number };

function saveNode(node: PaneNode): SavedPaneNode {
  if (node.kind === 'pane') return { kind: 'pane', id: node.id, tabs: node.tabs.map(row => isWebTab(row) ? `${row.id}${row.path}` : row.id),
    ...(node.active ? { active: node.active } : {}) };
  return { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first: saveNode(node.first), second: saveNode(node.second) };
}

export function savePaneLayout({ tree, selected, nextId }: PaneLayout): SavedPaneLayout {
  return { tree: saveNode(tree), selected, nextId };
}

/** The 网页 tab a saved layout names; undefined for a session's id and for an address not in its resolved form. */
function savedWebTab(id: string): WebTab | undefined {
  const [, port, files] = /^web:(?:([1-9][0-9]{0,4}\/.*)|(\/files\/.*))$/s.exec(id) ?? [];
  const address = port ? `/preview/${port}` : files;
  const tab = address ? webTab(address) : undefined;
  return tab && `${tab.base}${tab.path}` === address ? tab : undefined;
}

const validId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Rebuilds a stored layout. Sessions missing from `rows` are skipped; malformed input yields undefined. */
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
      const active = tabs.find(row => row.id === node.active)?.id ?? tabs[0]?.id;
      return { kind: 'pane', id: node.id, tabs, ...(active ? { active } : {}) };
    }
    if (node.kind !== 'split' || (node.axis !== 'columns' && node.axis !== 'rows') || typeof node.even !== 'boolean' ||
        typeof node.ratio !== 'number' || !(node.ratio >= 20 && node.ratio <= 80)) return undefined;
    const first = restore(node.first, depth + 1);
    const second = first && restore(node.second, depth + 1);
    return second && { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first, second };
  }
  const root = restore(tree, 0);
  if (!root) return undefined;
  const all = listPanes(root);
  return { tree: root, selected: all.find(pane => pane.id === selected)?.id ?? all[0].id,
    nextId: Math.max(validId(nextId) ? nextId : 0, Math.max(...ids) + 1), reveal: 0 };
}
